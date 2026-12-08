import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import {
  checkoutEnvironment,
  requireCurrentCheckpoint,
} from "./terminal-review-preflight.mjs";

const exec = promisify(execFile);
const maxBytes = 128 * 1024;
const maxPaths = 128;
const commitOid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const treeEntry = /^(100644|100755) blob ([0-9a-f]+)\t/u;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const held = (value) => new Error(`Review source evidence held: ${value}`);

function isRepositoryPath(path) {
  return (
    typeof path === "string" &&
    Buffer.byteLength(path) <= 4096 &&
    !/[\u0000-\u001f\u007f]/u.test(path) &&
    path
      .split("/")
      .every(
        (part) =>
          part &&
          part !== "." &&
          part !== ".." &&
          part.toLowerCase() !== ".git",
      )
  );
}

function validateRequest(checkpoint, paths) {
  if (
    !isAbsolute(checkpoint.checkout) ||
    !commitOid.test(checkpoint.baseline_oid) ||
    !commitOid.test(checkpoint.candidate_oid)
  )
    throw held("invalid immutable checkout identity");
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.length > maxPaths ||
    new Set(paths).size !== paths.length ||
    !paths.every(isRepositoryPath)
  )
    throw held("unsupported repository path inventory");
}

async function readEntry(git, revision, path, budget) {
  const record = utf8.decode(
    await git(
      ["ls-tree", "--full-tree", "-z", revision, "--", `:(literal)${path}`],
      8192,
    ),
  );
  if (record === "") return { identity: "absent" };
  const match = treeEntry.exec(record);
  if (
    !match ||
    !commitOid.test(match[2]) ||
    record.slice(match[0].length) !== `${path}\0`
  )
    throw held("requested path is not an exact regular Git blob");
  const [, mode, oid] = match;
  const size = Number(
    (await git(["cat-file", "-s", oid], 128)).toString("ascii").trim(),
  );
  if (!Number.isSafeInteger(size) || size < 0 || size > budget.remaining)
    throw held("complete source exceeds the bounded evidence packet");
  const bytes = await git(["cat-file", "blob", oid], Math.max(1, size));
  if (bytes.length !== size || bytes.includes(0))
    throw held("unsupported binary blob evidence");
  budget.remaining -= bytes.length;
  try {
    return { identity: `${mode}:${oid}`, text: utf8.decode(bytes) };
  } catch {
    throw held("unsupported non-UTF-8 blob evidence");
  }
}

// Return exact blobs, not a checkout read or a license to claim full review.
// Consumers must account for relevant dependencies outside their initial path
// set; an uninspected or unsupported dependency is a hold, never clean credit.
export async function readReviewSourceEvidence(
  checkpoint,
  paths,
  { probeCheckout, signal },
) {
  validateRequest(checkpoint, paths);
  const {
    checkout,
    candidate_oid: candidate,
    baseline_oid: baseline,
  } = checkpoint;
  await requireCurrentCheckpoint(checkpoint, probeCheckout);
  const env = await checkoutEnvironment(checkout, signal);
  const git = async (args, maxBuffer) => {
    try {
      return (
        await exec("git", ["--no-optional-locks", ...args], {
          cwd: checkout,
          env,
          signal,
          maxBuffer,
          timeout: 5000,
          encoding: "buffer",
        })
      ).stdout;
    } catch {
      throw held("immutable Git evidence unavailable");
    }
  };
  const budget = { remaining: maxBytes };
  const evidence = [];
  for (const path of paths) {
    const before = await readEntry(git, baseline, path, budget);
    const after = await readEntry(git, candidate, path, budget);
    if (before.identity === "absent" && after.identity === "absent")
      throw held("path absent from both immutable revisions");
    evidence.push({ path, before, after });
  }
  await requireCurrentCheckpoint(checkpoint, probeCheckout);
  return {
    checkpoint: structuredClone(checkpoint),
    files: evidence,
  };
}
