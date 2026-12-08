import { isDeepStrictEqual } from "node:util";
import { requestGitHubApi } from "./github-api.mjs";
import {
  reconcileGitHubLandedDelivery,
  reconcileGitHubOpenDelivery,
  reconcileGitHubPendingMerge,
  reconcileGitHubRepairProtection,
} from "./github-delivery-policy.mjs";
import {
  reconcileCreatedReadyPull,
  reconcileGitHubTerminalReview,
  reconcileGitHubUnlinkedCandidate,
} from "./github-terminal-review.mjs";

const OPEN_DELIVERY_QUERY = `query OpenDelivery($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner autoMergeAllowed squashMergeAllowed
    pullRequest(number: $number) {
      id number state isDraft isCrossRepository baseRefName baseRefOid headRefName headRefOid
      isInMergeQueue isMergeQueueEnabled mergeable mergeStateStatus reviewDecision
      author { ... on Node { id } }
      autoMergeRequest { mergeMethod }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
      latestOpinionatedReviews(first: 100) {
        totalCount pageInfo { hasNextPage hasPreviousPage }
        nodes { id state commit { oid } author { ... on Node { id } } }
      }
      reviewThreads(first: 100) {
        totalCount pageInfo { hasNextPage hasPreviousPage }
        nodes { id isResolved }
      }
    }
  }
}`;

const LANDED_DELIVERY_QUERY = `query LandedDelivery($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      id number state merged baseRefName headRefName headRefOid mergeCommit { oid }
    }
  }
}`;

async function readGitHubDelivery({ checkout, signal, origin, number }, query) {
  const [owner, name] = origin.split("/");
  try {
    const { stdout } = await requestGitHubApi({ checkout, signal }, "POST", [
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${number}`,
    ]);
    const result = JSON.parse(stdout);
    if (result.errors !== undefined || !result.data?.repository)
      throw new Error("incomplete GraphQL response");
    return result.data.repository;
  } catch {
    throw new Error("GitHub delivery hold: GitHub delivery state unavailable");
  }
}

const readGitHubOpenDelivery = (target) =>
  readGitHubDelivery(target, OPEN_DELIVERY_QUERY);
const readGitHubLandedDelivery = (target) =>
  readGitHubDelivery(target, LANDED_DELIVERY_QUERY);
const isOid = (value) =>
  typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
const encodeRef = (ref) => ref.split("/").map(encodeURIComponent).join("/");

async function getGitHubJson(endpoint, { checkout, signal, paginate = false }) {
  const args = paginate ? ["--paginate", "--slurp"] : [];
  args.push("--", endpoint);
  try {
    const { stdout } = await requestGitHubApi(
      { checkout, signal },
      "GET",
      args,
    );
    return JSON.parse(stdout);
  } catch {
    // CLI diagnostics can include credentials/URLs. Do not surface them in a
    // model-facing message or use a transport failure as negative evidence.
    throw new Error("terminal review hold: GitHub readback unavailable");
  }
}

function taskPullNumber(task, id, origin, ciRecoveryHold, allowClosed = false) {
  if (
    task?.id !== id ||
    (task.status !== "in-progress" &&
      !(allowClosed && task.status === "done")) ||
    ciRecoveryHold !== false
  )
    throw new Error(
      "terminal review hold: task is inactive, mismatched or held",
    );
  const match =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/iu.exec(
      task.pr_mr_url ?? "",
    );
  const number = Number(match?.[2]);
  if (
    match?.[1].toLowerCase() !== origin?.toLowerCase() ||
    !Number.isSafeInteger(number)
  )
    throw new Error(
      "terminal review hold: task has no existing pull request on the selected GitHub origin",
    );
  return number;
}

function completeRunList(pages) {
  if (
    !Array.isArray(pages) ||
    !pages.length ||
    pages.some((page) => !Array.isArray(page?.workflow_runs))
  )
    throw new Error("terminal review hold: invalid GitHub Actions readback");
  const runs = pages.flatMap(({ workflow_runs }) => workflow_runs);
  // Filtered GitHub Actions searches are capped at 1,000 results. Reject
  // capped, incomplete, or overlapping pages rather than asserting freshness.
  if (
    runs.length >= 1000 ||
    pages.some(({ total_count }) => total_count !== runs.length) ||
    new Set(runs.map(({ id }) => id)).size !== runs.length
  )
    throw new Error("terminal review hold: incomplete GitHub Actions readback");
  return runs;
}

function checkpointCandidate(checkpoint, id, ref) {
  const candidate = checkpoint?.candidate_oid;
  const digest = /^[0-9a-f]{64}$/u;
  if (
    checkpoint?.checkpoint_id !== id ||
    checkpoint.ref !== ref ||
    !/^[0-9a-f]{40}$/u.test(candidate ?? "") ||
    !digest.test(checkpoint.record_sha256 ?? "") ||
    !digest.test(checkpoint.source_sha256 ?? "")
  )
    throw new Error("terminal review hold: invalid local checkpoint readback");
  return candidate;
}

// The caller owns trusted project configuration and Tiber reconciliation. GitHub
// does not select the required workflows, origin, base, or active task. It only
// reports what happened at that exact target. This operation has no writes.
export async function observeGitHubTerminalReview(input, ports) {
  return observeOpenCandidate(input, ports, reconcileGitHubTerminalReview);
}

export async function observeGitHubOpenDelivery(
  input,
  { getDelivery = readGitHubOpenDelivery, ...ports },
) {
  return observeOpenCandidate(input, ports, async (candidateInput, target) => {
    const repository = await getDelivery(target);
    // Bracket the GraphQL observation with independent REST identity reads.
    const current = await target.readPull();
    const decision = reconcileGitHubOpenDelivery(candidateInput, {
      repository,
      eligibleReviewerIds: input.eligibleReviewerIds,
    });
    const confirmed = reconcileGitHubOpenDelivery(
      { ...candidateInput, pull: current },
      {
        repository,
        eligibleReviewerIds: input.eligibleReviewerIds,
      },
    );
    if (decision.next !== confirmed.next)
      throw new Error(
        "GitHub delivery hold: pull request changed during delivery readback",
      );
    return confirmed;
  });
}

function requireRemoteBranch(observed, ref, candidate) {
  if (
    observed?.ref !== ref ||
    observed.object?.type !== "commit" ||
    observed.object.sha !== candidate
  )
    throw new Error("terminal review hold: GitHub branch moved or disappeared");
}

async function confirmCandidate(read, refPath, candidate, probe, checkpoint) {
  requireRemoteBranch(await read(refPath), checkpoint.ref, candidate);
  if (!isDeepStrictEqual(await probe(), checkpoint))
    throw new Error(
      "terminal review hold: checkpoint or source changed during GitHub readback",
    );
}

export async function observeGitHubRepairProtection(
  input,
  { get = getGitHubJson, getOpen = readGitHubOpenDelivery } = {},
) {
  const { origin, checkout, signal, baseRef, task, checkpoint } = input;
  const match =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/iu.exec(
      task?.pr_mr_url ?? "",
    );
  const number = Number(match?.[2]);
  if (
    match?.[1]?.toLowerCase() !== origin ||
    !Number.isSafeInteger(number) ||
    !checkpoint?.ref?.startsWith("refs/heads/") ||
    typeof baseRef !== "string" ||
    !baseRef
  )
    throw new Error("GitHub repair hold: invalid linked PR or branch identity");
  const read = (endpoint) =>
    get(`repos/${origin}/${endpoint}`, { checkout, signal });
  const branchPath = `git/ref/heads/${encodeRef(checkpoint.ref.slice("refs/heads/".length))}`;
  const pullPath = `pulls/${number}`;
  const protectionPath = `branches/${encodeURIComponent(baseRef)}/protection`;
  const readGuard = async () =>
    reconcileGitHubRepairProtection(
      { ...input, pull: await read(pullPath) },
      {
        repository: await getOpen({ ...input, number }),
        protection: await read(protectionPath),
      },
    );
  requireRemoteBranch(
    await read(branchPath),
    checkpoint.ref,
    checkpoint.candidate_oid,
  );
  const first = await readGuard();
  const last = await readGuard();
  requireRemoteBranch(
    await read(branchPath),
    checkpoint.ref,
    checkpoint.candidate_oid,
  );
  if (!isDeepStrictEqual(first, last))
    throw new Error(
      "GitHub repair hold: enforced protection or pull request changed during readback",
    );
  return last;
}

function readBranchPulls(read, origin, branch) {
  const head = `${origin.split("/")[0]}:${branch}`;
  return read(
    `repos/${origin}/pulls?state=open&head=${encodeURIComponent(head)}&per_page=100`,
    true,
  );
}

export async function readCreatedReadyPull(
  { checkout, signal },
  target,
  get = getGitHubJson,
) {
  const { origin, branch, candidate } = target;
  const repo = `repos/${origin}`;
  const read = (endpoint, paginate = false) =>
    get(endpoint, { checkout, signal, paginate });
  const pages = await readBranchPulls(read, origin, branch);
  if (!Array.isArray(pages) || pages.length !== 1 || !Array.isArray(pages[0]))
    throw new Error(
      "GitHub ready creation held: incomplete pull request readback",
    );
  const [pull, ...others] = pages[0];
  if (!pages[0].length) return null;
  if (others.length || !Number.isSafeInteger(pull?.number) || pull.number < 1)
    throw new Error(
      "GitHub ready creation held: ambiguous pull request for reviewed branch",
    );
  const current = await read(`${repo}/pulls/${pull.number}`);
  const ref = `refs/heads/${branch}`;
  requireRemoteBranch(
    await read(`${repo}/git/ref/heads/${encodeRef(branch)}`),
    ref,
    candidate,
  );
  return reconcileCreatedReadyPull(current, target, pull.number);
}

// The expected ref is explicit for an unlinked candidate: there is no PR
// whose head can supply it. A complete, empty search is required before review.
export async function observeGitHubUnlinkedCandidate(
  input,
  { probeCheckout, get = getGitHubJson },
) {
  const { checkout, id, origin, expectedRef: ref, signal } = input;
  if (
    !/^[\w.-]+\/[\w.-]+$/u.test(origin ?? "") ||
    typeof ref !== "string" ||
    !ref.startsWith("refs/heads/") ||
    ref === "refs/heads/"
  )
    throw new Error("terminal review hold: invalid unlinked GitHub target");
  const probe = () => probeCheckout(checkout, id, ref);
  const checkpoint = await probe();
  const candidate = checkpointCandidate(checkpoint, id, ref);
  const branch = ref.slice("refs/heads/".length);
  const repo = `repos/${origin}`;
  const refPath = `${repo}/git/ref/heads/${encodeRef(branch)}`;
  const read = (endpoint, paginate = false) =>
    get(endpoint, { checkout, signal, paginate });
  const pulls = () => readBranchPulls(read, origin, branch);
  requireRemoteBranch(await read(refPath), ref, candidate);
  const [commit, pages, first] = await Promise.all([
    read(`${repo}/git/commits/${candidate}`),
    read(`${repo}/actions/runs?head_sha=${candidate}&per_page=100`, true),
    pulls(),
  ]);
  requireNoOpenPull(first);
  const result = reconcileGitHubUnlinkedCandidate({
    ...input,
    checkpoint,
    commit,
    workflowRuns: completeRunList(pages),
    openPulls: [],
  });
  requireNoOpenPull(await pulls());
  await confirmCandidate(read, refPath, candidate, probe, checkpoint);
  return { checkpoint, ...result };
}

function requireNoOpenPull(pages) {
  if (
    !Array.isArray(pages) ||
    pages.length !== 1 ||
    !Array.isArray(pages[0]) ||
    pages[0].length !== 0
  )
    throw new Error(
      "terminal review hold: absence of an open pull request is unproven",
    );
}

async function observeOpenCandidate(
  input,
  { probeCheckout, get = getGitHubJson },
  decide,
) {
  const { checkout, id, origin, task, ciRecoveryHold, signal } = input;
  const pullNumber = taskPullNumber(task, id, origin, ciRecoveryHold);
  const repo = `repos/${origin}`;
  const read = (endpoint, paginate = false) =>
    get(endpoint, { checkout, paginate, signal });
  const pullPath = `${repo}/pulls/${pullNumber}`;
  const firstPull = await read(pullPath);
  if (typeof firstPull?.head?.ref !== "string")
    throw new Error(
      "terminal review hold: GitHub did not report a PR head branch",
    );
  const ref = `refs/heads/${firstPull.head.ref}`;
  const checkpoint = await probeCheckout(checkout, id, ref);
  const candidate = checkpointCandidate(checkpoint, id, ref);
  const refPath = `${repo}/git/ref/heads/${encodeRef(firstPull.head.ref)}`;
  const [commit, pages, pull, remoteRef] = await Promise.all([
    read(`${repo}/git/commits/${candidate}`),
    read(`${repo}/actions/runs?head_sha=${candidate}&per_page=100`, true),
    read(pullPath),
    read(refPath),
  ]);
  requireRemoteBranch(remoteRef, ref, candidate);
  const result = await decide(
    {
      ...input,
      checkpoint,
      pull,
      commit,
      workflowRuns: completeRunList(pages),
    },
    {
      checkout,
      signal,
      origin,
      number: pullNumber,
      readPull: () => read(pullPath),
    },
  );
  // A PR view can temporarily keep reporting the earlier head after its
  // branch moves. Bracket the forge decisions with direct branch readback.
  await confirmCandidate(
    read,
    refPath,
    candidate,
    () => probeCheckout(checkout, id, ref),
    checkpoint,
  );
  return { checkpoint, ...result };
}

async function readTrunkAncestry(read, landed, trunkRef) {
  const tip = trunkRef?.object?.sha;
  if (isOid(tip) && tip !== landed)
    return { tip, comparison: await read(`compare/${landed}...${tip}`) };
}

// Expects a previously reconciled durable arming intent. Readback does not
// create this intent, attest current Tiber receipts, or authorize task closure.
export async function observeGitHubLandedDelivery(
  { checkout, id, arm, task, ciRecoveryHold, requiredMainWorkflows, signal },
  {
    probeCheckout,
    get = getGitHubJson,
    getLanded = readGitHubLandedDelivery,
    getOpen = readGitHubOpenDelivery,
  },
) {
  const { origin, pullNumber, baseRef, headRef, candidate } = arm;
  const number = taskPullNumber(task, id, origin, ciRecoveryHold, true);
  if (
    number !== pullNumber ||
    !isOid(candidate) ||
    typeof headRef !== "string" ||
    typeof baseRef !== "string"
  )
    throw new Error("GitHub delivery hold: invalid landed delivery target");
  const read = (path, paginate = false) =>
    get(`repos/${origin}/${path}`, { checkout, paginate, signal });
  const ref = `refs/heads/${headRef}`;
  const checkpoint = await probeCheckout(checkout, id, ref);
  if (
    checkpointCandidate(checkpoint, id, ref) !== candidate ||
    !/^pi-terminal-[a-f0-9]{64}$/u.test(arm.operationId ?? "") ||
    checkpoint.completion?.operation_id !== arm.operationId
  )
    throw new Error("GitHub delivery hold: local review handoff changed");
  const pullPath = `pulls/${pullNumber}`;
  const trunkPath = `git/ref/heads/${encodeRef(baseRef)}`;
  const pull = await read(pullPath);
  const landed = pull?.merge_commit_sha;
  if (pull?.state === "open" && pull.merged === false) {
    const repository = await getOpen({ checkout, signal, origin, number });
    const pending = reconcileGitHubPendingMerge(arm, pull, repository);
    if (!isDeepStrictEqual(pull, await read(pullPath)))
      throw new Error(
        "GitHub delivery hold: pull request changed during observation",
      );
    await confirmCandidate(
      read,
      `git/ref/heads/${encodeRef(headRef)}`,
      candidate,
      () => probeCheckout(checkout, id, ref),
      checkpoint,
    );
    return { checkpoint, ...pending };
  }
  if (pull?.merged !== true || !isOid(landed))
    throw new Error("GitHub delivery hold: pull request state is unconfirmed");
  const [repository, candidateCommit, landedCommit, trunkRef, pages] =
    await Promise.all([
      getLanded({ checkout, signal, origin, number }),
      read(`git/commits/${candidate}`),
      read(`git/commits/${landed}`),
      read(trunkPath),
      read(`actions/runs?head_sha=${landed}&per_page=100`, true),
    ]);
  const ancestry = await readTrunkAncestry(read, landed, trunkRef);
  const evidence = {
    arm,
    repository,
    candidateCommit,
    landedCommit,
    ancestry,
    requiredMainWorkflows,
    workflowRuns: completeRunList(pages),
  };
  const previous = reconcileGitHubLandedDelivery({
    ...evidence,
    pull,
    trunkRef,
  });
  const [afterPull, afterTrunk] = await Promise.all([
    read(pullPath),
    read(trunkPath),
  ]);
  const after = reconcileGitHubLandedDelivery({
    ...evidence,
    pull: afterPull,
    trunkRef: afterTrunk,
  });
  const current = await probeCheckout(checkout, id, ref);
  if (
    !isDeepStrictEqual(previous, after) ||
    !isDeepStrictEqual(checkpoint, current)
  )
    throw new Error(
      "GitHub delivery hold: landed evidence changed during readback",
    );
  return { checkpoint, ...after };
}
