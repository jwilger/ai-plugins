import { isDeepStrictEqual } from "node:util";
import { requestGitHubApi } from "./github-api.mjs";
import { observeReviewedOpenDelivery } from "./delivery-open-review.mjs";

const mutation = `mutation MarkLegacyReady($id: ID!) {
  markPullRequestReadyForReview(input: {pullRequestId: $id}) {
    pullRequest { id isDraft }
  }
}`;
const held = (reason) => new Error(`GitHub readiness held: ${reason}`);

async function markReady({ input, pullId }) {
  const { stdout } = await requestGitHubApi(
    input,
    "POST",
    ["graphql", "-f", `query=${mutation}`, "-f", `id=${pullId}`],
    64 * 1024,
  );
  const result = JSON.parse(stdout);
  const pull = result.data?.markPullRequestReadyForReview?.pullRequest;
  if (
    result.errors !== undefined ||
    pull?.id !== pullId ||
    pull.isDraft !== false
  )
    throw held("mutation result unavailable");
}

function reviewedIdentity(observation) {
  const {
    checkpoint,
    candidate,
    pullId,
    pullNumber,
    taskStem,
    taskPrUrl,
    originUrl,
    runs,
  } = observation;
  return {
    checkpoint,
    candidate,
    pullId,
    pullNumber,
    taskStem,
    taskPrUrl,
    originUrl,
    runs,
  };
}

const readyWithoutAutoMerge = ({ next }) =>
  ["await-review", "await-mergeability", "enable-auto-merge"].includes(next);

// One explicitly requested readiness toggle, never an arm or a merge. The
// mutator has no head condition: an independent post-read catches head races.
export async function restoreGitHubLegacyReadiness(
  request,
  { observe = observeReviewedOpenDelivery, write = markReady } = {},
) {
  const before = await observe(request);
  if (before.next !== "mark-legacy-ready") {
    if (readyWithoutAutoMerge(before)) return { outcome: "already-ready" };
    throw held("not an unarmed legacy draft or ready pull request");
  }
  if (!before.pullId || request.input.signal?.aborted)
    throw held("no active readiness target");
  try {
    await write({ input: request.input, pullId: before.pullId });
  } catch {
    // A failed transport can follow a successful write. Never replay blindly.
  }
  const after = await observe(request);
  if (!isDeepStrictEqual(reviewedIdentity(after), reviewedIdentity(before)))
    throw held(
      "reviewed pull request or candidate changed; reconcile before delivery",
    );
  if (!readyWithoutAutoMerge(after))
    throw held("readiness not confirmed; reconcile before delivery");
  return { outcome: "ready" };
}
