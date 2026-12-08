import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  checkoutEnvironment,
  requireCurrentCheckpoint,
} from "./terminal-review-preflight.mjs";

const exec = promisify(execFile);
const scopeHasher = fileURLToPath(
  new URL(
    "../components/development-discipline/scripts/final-review-scope-hash.sh",
    import.meta.url,
  ),
);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const maxInventory = 2 * 1024 * 1024;
const maxPatch = 192 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function held(reason) {
  throw new Error(`terminal review scope hold: ${reason}`);
}

function inventory(bytes) {
  let paths;
  try {
    paths = utf8.decode(bytes).split("\0");
  } catch {
    held("coordinator cannot represent non-UTF-8 paths");
  }
  if (
    paths.pop() !== "" ||
    paths.length === 0 ||
    paths.length > 20_000 ||
    paths.some((path) => path === "") ||
    new Set(paths).size !== paths.length
  )
    held("invalid or empty exact changed path inventory");
  return paths;
}

// Open an immutable base-to-candidate patch for the restricted reviewer.
// The canonical coordinator hash still comes from the shared stage-aware
// helper, not from hashing this patch. Bracket it with checkout probes; the
// caller must still reconcile again before any externally visible effect.
export async function materializeTerminalReviewScope(
  checkpoint,
  { probeCheckout, signal },
) {
  const {
    checkout,
    candidate_oid: candidate,
    baseline_oid: baseline,
    record_sha256: digest,
  } = checkpoint;
  if (
    typeof checkout !== "string" ||
    !isAbsolute(checkout) ||
    !oid.test(candidate ?? "") ||
    !oid.test(baseline ?? "") ||
    candidate.length !== baseline.length ||
    !/^[a-f0-9]{64}$/u.test(digest ?? "")
  )
    held("missing exact candidate, baseline or checkpoint identity");
  await requireCurrentCheckpoint(checkpoint, probeCheckout);
  const env = await checkoutEnvironment(checkout, signal);
  const read = async (program, args, maxBuffer) => {
    try {
      return (
        await exec(program, args, {
          cwd: checkout,
          env,
          signal,
          timeout: 30_000,
          maxBuffer,
          encoding: "buffer",
        })
      ).stdout;
    } catch {
      held("Git evidence failed or exceeded the configured capture bound");
    }
  };
  const git = (args, limit) =>
    read("git", ["-c", "core.fsmonitor=false", ...args], limit);
  const diff = (args, limit) =>
    git(
      [
        "--no-optional-locks",
        "diff",
        ...args,
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=none",
        "--end-of-options",
        baseline,
        candidate,
        "--",
      ],
      limit,
    );
  // Disable rename coalescing to retain both path identities in the inventory.
  const names = await diff(["--name-only", "-z"], maxInventory);
  const changedFiles = inventory(names);
  const patch = await diff(
    [
      "--binary",
      "--full-index",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--submodule=short",
    ],
    maxPatch,
  );
  let candidatePatch;
  try {
    candidatePatch = utf8.decode(patch);
  } catch {
    held("coordinator cannot represent non-UTF-8 patch bytes");
  }
  if (!candidatePatch) held("empty exact candidate patch");

  const dir = await mkdtemp(join(tmpdir(), "development-review-scope-"));
  try {
    const file = join(dir, "changed-paths");
    await writeFile(file, names, { flag: "wx", mode: 0o600 });
    const hash = await read(
      "bash",
      [
        scopeHasher,
        "--project-root",
        checkout,
        "--scope",
        "base",
        "--baseline-commit",
        baseline,
        "--changed-files-from",
        file,
      ],
      128,
    );
    const diffHash = hash.toString("ascii").replace(/\n$/u, "");
    if (!oid.test(diffHash) || diffHash.length !== candidate.length)
      held("shared scope hasher did not return a canonical object ID");
    await requireCurrentCheckpoint(checkpoint, probeCheckout);
    return {
      checkpoint: {
        checkout,
        candidate_oid: candidate,
        baseline_oid: baseline,
        record_sha256: digest,
      },
      changedFiles,
      diffHash,
      candidatePatch,
    };
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}
