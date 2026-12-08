import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { requestGitHubApi } from "./github-api.mjs";
import { readCreatedReadyPull } from "./github-review-readback.mjs";
import {
  claimReadyPullCreation,
  readReadyPullCreation,
} from "./review-assignment-journal.mjs";

const held = (reason) => new Error(`GitHub ready creation held: ${reason}`);
const oid = /^[0-9a-f]{40}$/u;

function targetFor({ input, expected, title, body }) {
  const { origin, expectedRef, baseRef, id } = input;
  const { candidate, generation } = expected;
  if (
    !/^[\w.-]+\/[\w.-]+$/u.test(origin ?? "") ||
    !/^refs\/heads\/.+$/u.test(expectedRef ?? "") ||
    !/^\d{8}-[a-z0-9]{4}$/u.test(id ?? "") ||
    !oid.test(candidate ?? "") ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  )
    throw held("invalid exact creation target");
  const branch = expectedRef.slice("refs/heads/".length);
  if (
    typeof baseRef !== "string" ||
    !baseRef ||
    baseRef === branch ||
    typeof title !== "string" ||
    !title.trim() ||
    title.length > 256 ||
    typeof body !== "string" ||
    body.length > 16384
  )
    throw held("invalid ready pull request input");
  return {
    origin: origin.toLowerCase(),
    baseRef,
    branch,
    candidate,
    generation,
    id,
    title,
    body,
  };
}

async function createReadyPull(
  input,
  { origin, branch, baseRef, title, body },
) {
  await requestGitHubApi(
    input,
    "POST",
    [
      "-f",
      `head=${branch}`,
      "-f",
      `base=${baseRef}`,
      "-f",
      `title=${title}`,
      "-f",
      `body=${body}`,
      "-F",
      "draft=false",
      "--",
      `repos/${origin}/pulls`,
    ],
    256 * 1024,
  );
}

function requireSameIntent(recorded, target) {
  if (!isDeepStrictEqual(recorded, target))
    throw held("conflicting creation intent");
}

// The review port must freshly collect the native coordinator's complete
// independent evidence from the exact unlinked preflight. The checkpoint port
// rechecks the local candidate and task, including on a read-only restart.
// This operation never links the task, writes review credit, or arms merging.
export async function requestGitHubReadyPull(
  request,
  {
    authorize,
    checkLocal,
    read = readCreatedReadyPull,
    write = createReadyPull,
  },
) {
  const { input, journal } = request;
  const target = targetFor(request);
  const key = createHash("sha256")
    .update(JSON.stringify([target.origin, target.branch]))
    .digest("hex");
  const reconcile = async (binding) => {
    const pull = await read(input, target);
    await checkLocal(target, binding);
    if (!pull) throw held("ready creation unconfirmed; do not retry the write");
    return pull;
  };
  const previous = await readReadyPullCreation(journal, key);
  if (previous) {
    requireSameIntent(previous.target, target);
    return reconcile(previous.binding);
  }
  if (await read(input, target))
    throw held("an existing pull request has no matching creation intent");
  const proof = await authorize(target);
  if (!proof) throw held("complete independent pre-open review is required");
  if (
    !isDeepStrictEqual(await authorize(target), proof) ||
    input.signal?.aborted
  )
    throw held("review evidence changed before creation");
  const binding = proof.binding ?? null;
  if (!(await claimReadyPullCreation(journal, key, { target, binding })))
    return reconcile(binding);
  if (input.signal?.aborted) throw held("ready creation cancelled");
  try {
    await write(input, target);
  } catch {
    // A failed command may have created the PR. Only independent readback
    // can confirm it, and a later process will not submit another POST.
  }
  return reconcile(binding);
}
