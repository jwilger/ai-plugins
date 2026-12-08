import { isDeepStrictEqual } from "node:util";
import { requestGitHubApi } from "./github-api.mjs";
import { canonicalMainWorkflows } from "./github-delivery-policy.mjs";
import {
  observeReviewedLandedDelivery,
  observeReviewedOpenDelivery,
} from "./delivery-open-review.mjs";
import {
  claimDeliveryArm,
  claimDirectSquash,
  readCleanAutoMergeRejection,
  readDeliveryArm,
  recordCleanAutoMergeRejection,
} from "./review-assignment-journal.mjs";

const held = (reason) => new Error(`GitHub auto-merge held: ${reason}`);
const armQuery = `mutation ArmReviewedCandidate($id: ID!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $head, mergeMethod: SQUASH}) {
    pullRequest { id }
  }
}`;

const squashQuery = `mutation SquashReviewedCandidate($id: ID!, $head: GitObjectID!) {
  mergePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head, mergeMethod: SQUASH}) {
    pullRequest { id }
  }
}`;

export function cleanAutoMergeRejection(stdout) {
  try {
    const result = JSON.parse(stdout);
    const error = result?.errors?.[0];
    return (
      result?.data?.enablePullRequestAutoMerge === null &&
      Array.isArray(result.errors) &&
      result.errors.length === 1 &&
      error?.type === "UNPROCESSABLE" &&
      error.message === "Pull request is in clean status" &&
      isDeepStrictEqual(error.path, ["enablePullRequestAutoMerge"])
    );
  } catch {
    return false;
  }
}

async function mutate(input, arm, query) {
  return requestGitHubApi(
    input,
    "POST",
    [
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `id=${arm.pullId}`,
      "-f",
      `head=${arm.candidate}`,
    ],
    64 * 1024,
  );
}

async function enable({ input, arm }) {
  try {
    const { stdout } = await mutate(input, arm, armQuery);
    if (cleanAutoMergeRejection(stdout)) return "clean-rejection";
  } catch (error) {
    if (
      error.code === 1 &&
      !error.killed &&
      !error.signal &&
      !input.signal?.aborted &&
      cleanAutoMergeRejection(error.stdout)
    )
      return "clean-rejection";
    throw error;
  }
}

function identity(
  input,
  { checkpoint, pullId, pullNumber, candidate, baseOid, approval },
) {
  return {
    origin: input.origin,
    baseRef: input.baseRef,
    headRef: checkpoint.ref.slice("refs/heads/".length),
    pullId,
    pullNumber,
    candidate,
    baseOid,
    approval,
    mainWorkflows: canonicalMainWorkflows(input.requiredMainWorkflows),
  };
}

// Claim before sending the exact-head mutation. An uncertain result is never
// a reason to send the same mutation again or to fall back to a direct merge.
export async function armGitHubSquashAutoMerge(
  request,
  {
    observe = observeReviewedOpenDelivery,
    claim = claimDeliveryArm,
    readArm = readDeliveryArm,
    readRejection = readCleanAutoMergeRejection,
    recordRejection = recordCleanAutoMergeRejection,
    write = enable,
  } = {},
) {
  const { input, journal } = request;
  const before = await observe(request);
  if (!["enable-auto-merge", "monitor"].includes(before.next))
    throw held("not eligible to arm");
  const arm = identity(input, before);
  const operation = before.checkpoint.completion.operation_id;
  if (before.next === "monitor") {
    if (!isDeepStrictEqual(await readArm(journal, operation), arm))
      throw held("observed auto-merge does not match a recorded intent");
    return { outcome: "already-armed", arm };
  }
  if (input.signal?.aborted) throw held("cancelled before write");
  if (!(await claim(journal, operation, arm))) {
    if (
      before.immediatelyMergeable === true &&
      isDeepStrictEqual(await readRejection(journal, operation), arm)
    )
      return { outcome: "offer-direct-squash", arm };
    throw held("prior arm attempt must be reconciled without another write");
  }
  const current = await observe(request);
  if (input.signal?.aborted) throw held("cancelled before write");
  if (
    current.next !== "enable-auto-merge" ||
    !isDeepStrictEqual(current, before)
  )
    throw held("delivery evidence changed before arming");
  let result;
  try {
    result = await write({ input, arm });
  } catch {
    // A transport error may follow successful arming or a completed merge.
  }
  const after = await observe(request);
  if (
    result === "clean-rejection" &&
    before.immediatelyMergeable === true &&
    isDeepStrictEqual(after, before)
  ) {
    await recordRejection(journal, operation, arm);
    return { outcome: "offer-direct-squash", arm };
  }
  if (
    after.next !== "monitor" ||
    !isDeepStrictEqual(identity(input, after), arm)
  )
    throw held("arming unconfirmed; reconcile before delivery");
  return { outcome: "armed", arm };
}

// Separate, operator-confirmed action only. A previously ambiguous arm or a
// different gate failure can never provide the required rejection evidence.
export async function requestGitHubDirectSquash(
  request,
  {
    observe = observeReviewedOpenDelivery,
    verifyLanded = observeReviewedLandedDelivery,
    readRejection = readCleanAutoMergeRejection,
    claim = claimDirectSquash,
    write = ({ input, arm }) => mutate(input, arm, squashQuery),
  } = {},
) {
  const { input, journal } = request;
  const before = await observe(request);
  if (
    before.next !== "enable-auto-merge" ||
    before.immediatelyMergeable !== true
  )
    throw held("not eligible for direct squash");
  const arm = identity(input, before);
  const operation = before.checkpoint.completion.operation_id;
  if (!isDeepStrictEqual(await readRejection(journal, operation), arm))
    throw held("direct squash requires a matching clean auto-merge rejection");
  if (input.signal?.aborted) throw held("cancelled before write");
  if (!(await claim(journal, operation, arm)))
    throw held(
      "prior direct squash attempt must be reconciled without another write",
    );
  const current = await observe(request);
  if (input.signal?.aborted) throw held("cancelled before write");
  if (!isDeepStrictEqual(current, before))
    throw held("delivery evidence changed before direct squash");
  try {
    await write({ input, arm });
  } catch {
    // The request may have landed despite the apparent failure.
  }
  const landed = await verifyLanded(request);
  if (landed.pending) return { outcome: "pending", pending: landed.pending };
  return { outcome: "landed", landed: landed.landed };
}
