import {
  latestExactGitHubRun,
  reconcileGitHubOpenCandidate,
  reconcileLinkedGitHubPull,
} from "./github-terminal-review.mjs";

const held = (reason) => new Error(`GitHub delivery hold: ${reason}`);
const oid = (value) =>
  typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
const identity = (value) => typeof value === "string" && value.length > 0;

function completeConnection(connection) {
  const { nodes, pageInfo, totalCount } = connection ?? {};
  if (
    !Array.isArray(nodes) ||
    nodes.length !== totalCount ||
    pageInfo?.hasNextPage !== false ||
    pageInfo?.hasPreviousPage !== false ||
    nodes.some((entry) => !identity(entry?.id)) ||
    new Set(nodes.map(({ id }) => id)).size !== nodes.length
  )
    throw held("incomplete or ambiguous GitHub review observations");
  return nodes;
}

function mergeRequest(rest, graphql) {
  if (rest === null && graphql === null) return false;
  if (rest?.merge_method === "squash" && graphql?.mergeMethod === "SQUASH")
    return true;
  throw held("auto-merge state is inconsistent or not squash");
}

function requireSamePull({ pull, checkpoint, origin, baseRef }, repository) {
  const live = repository?.pullRequest;
  if (
    repository?.nameWithOwner?.toLowerCase() !== origin.toLowerCase() ||
    !identity(live?.id) ||
    live.id !== pull.node_id ||
    live.number !== pull.number ||
    live.state !== "OPEN" ||
    live.isDraft !== pull.draft ||
    live.isCrossRepository !== false ||
    live.baseRefName !== baseRef ||
    live.headRefName !== pull.head.ref ||
    live.headRefOid !== checkpoint.candidate_oid ||
    !oid(live.baseRefOid) ||
    live.baseRefOid !== pull.base.sha
  )
    throw held("GitHub pull request changed during delivery readback");
  return live;
}

function requireNoMergeQueue(live) {
  if (live.isInMergeQueue !== false || live.isMergeQueueEnabled !== false)
    throw held("merge queue is enabled, active, or unverified");
}

function requireRepairApproval(protection) {
  const review = protection?.required_pull_request_reviews;
  const bypass = review?.bypass_pull_request_allowances;
  if (
    protection?.enforce_admins?.enabled !== true ||
    review?.dismiss_stale_reviews !== true ||
    review?.require_last_push_approval !== true ||
    !Number.isSafeInteger(review?.required_approving_review_count) ||
    review.required_approving_review_count < 1 ||
    bypass == null ||
    Object.keys(bypass).some(
      (key) => !["users", "teams", "apps"].includes(key),
    ) ||
    ![bypass.users, bypass.teams, bypass.apps].every(
      (items) => Array.isArray(items) && items.length === 0,
    )
  )
    throw held("enforced latest-push approval without bypass is unverified");
}

function requiredRepairChecks(protection) {
  const statuses = protection?.required_status_checks;
  const checks = statuses?.checks;
  if (
    statuses?.strict !== true ||
    !Array.isArray(checks) ||
    checks.length === 0 ||
    checks.some(
      (check) =>
        !identity(check?.context) ||
        !Number.isSafeInteger(check?.app_id) ||
        check.app_id < 1,
    ) ||
    !Array.isArray(statuses.contexts) ||
    checks.length !== statuses.contexts.length ||
    new Set(checks.map((check) => check.context)).size !== checks.length ||
    !checks.every(({ context }) => statuses.contexts.includes(context))
  )
    throw held(
      "strict required status checks from specific GitHub Apps are unverified",
    );
  return checks
    .map(({ context, app_id }) => ({ context, appId: app_id }))
    .sort((left, right) => left.context.localeCompare(right.context));
}

// Actions workflow IDs and branch-protection contexts are different namespaces.
// Require a trusted mapping, including the source app, instead of guessing from
// context names or inferring protection from a previously successful run.
function requireRepairCheckCoverage(requiredRuns, bindings, checks) {
  const key = ({ event, workflowId }) => `${event}:${workflowId}`;
  const expected = new Set(requiredRuns?.map(key));
  const observed = new Map(
    checks.map(({ context, appId }) => [context, appId]),
  );
  if (!expected.size || !Array.isArray(bindings) || !bindings.length)
    throw held("missing trusted repair workflow to check bindings");
  const covered = new Set();
  const contexts = new Set();
  for (const binding of bindings) {
    const run = key(binding);
    if (!expected.has(run) || observed.get(binding.context) !== binding.appId)
      throw held(
        "required workflow is not enforced by the specified check and app",
      );
    if (contexts.has(binding.context))
      throw held("repair workflow bindings reuse a check context");
    contexts.add(binding.context);
    covered.add(run);
  }
  if (covered.size !== expected.size)
    throw held("not all required workflows have enforced repair checks");
}

// Classic GitHub protection only. An absent field is not proof of a policy.
export function reconcileGitHubRepairProtection(
  input,
  { repository, protection },
) {
  const target = reconcileLinkedGitHubPull(input, "repair");
  const live = requireSamePull(input, repository);
  requireNoMergeQueue(live);
  if (
    input.pull.draft !== false ||
    mergeRequest(input.pull.auto_merge, live.autoMergeRequest)
  )
    throw held("repair requires an existing ready PR with auto-merge off");
  requireRepairApproval(protection);
  const checks = requiredRepairChecks(protection);
  requireRepairCheckCoverage(input.requiredRuns, input.repairChecks, checks);
  return {
    branch: target.branch,
    pullNumber: target.number,
    remoteHead: target.candidate,
    baseOid: live.baseRefOid,
    checks,
  };
}

function requireSquashRoute(repository, live) {
  requireNoMergeQueue(live);
  if (
    repository.autoMergeAllowed !== true ||
    repository.squashMergeAllowed !== true
  )
    throw held(
      "repository does not support the requested squash auto-merge route",
    );
}

function exactApproval(live, eligibleReviewerIds) {
  const reviews = completeConnection(live.latestOpinionatedReviews);
  if (!(eligibleReviewerIds instanceof Set) || !identity(live.author?.id))
    throw held("reviewer eligibility or pull request author is unknown");
  if (
    live.reviewDecision !== "APPROVED" ||
    reviews.some(({ state }) => state === "CHANGES_REQUESTED")
  )
    return undefined;
  return reviews.find(
    (review) =>
      review.state === "APPROVED" &&
      review.commit?.oid === live.headRefOid &&
      review.author?.id !== live.author.id &&
      eligibleReviewerIds.has(review.author?.id),
  )?.id;
}

// A readback decision only: callers must independently confirm the canonical
// completed review and current Tiber receipts before using it. No forge writes
// or caller authority can be inferred from this return value.
export function reconcileGitHubOpenDelivery(
  input,
  { repository, eligibleReviewerIds },
) {
  const { checkpoint, pull } = input;
  if (
    !/^pi-terminal-[a-f0-9]{64}$/u.test(
      checkpoint?.completion?.operation_id ?? "",
    )
  )
    throw held("canonical completed Pi terminal review is missing");
  const candidate = reconcileGitHubOpenCandidate(input, "delivery");
  const live = requireSamePull(input, repository);
  requireSquashRoute(repository, live);
  const armed = mergeRequest(pull.auto_merge, live.autoMergeRequest);
  const confirmed = { ...candidate, pullId: live.id, baseOid: live.baseRefOid };
  if (live.isDraft) {
    if (armed) throw held("legacy draft has auto-merge enabled");
    return { ...confirmed, next: "mark-legacy-ready" };
  }

  const threads = completeConnection(live.reviewThreads);
  const approval = exactApproval(live, eligibleReviewerIds);
  const hasUnresolvedReview = threads.some(
    ({ isResolved }) => isResolved !== true,
  );
  if (hasUnresolvedReview || !approval) {
    if (armed)
      throw held(
        "armed pull request lost its exact approval or thread clearance",
      );
    return { ...confirmed, next: "await-review" };
  }
  const head = live.commits?.nodes?.[0]?.commit;
  if (live.commits?.nodes?.length !== 1 || head?.oid !== confirmed.candidate)
    throw held("check rollup is not bound to the exact candidate");
  if (armed) {
    if (["ERROR", "FAILURE"].includes(head.statusCheckRollup?.state))
      throw held("armed pull request has a failing check rollup");
    return { ...confirmed, approval, next: "monitor" };
  }
  const rollup = head.statusCheckRollup?.state;
  const immediatelyMergeable =
    live.mergeStateStatus === "CLEAN" && rollup === "SUCCESS";
  // The configured exact-SHA CI already passed. Allow GitHub to wait on
  // additional checks, but never treat a blocked PR as directly mergeable.
  const pendingForgeChecks =
    live.mergeStateStatus === "BLOCKED" &&
    ["PENDING", "EXPECTED"].includes(rollup);
  if (
    live.mergeable !== "MERGEABLE" ||
    !(immediatelyMergeable || pendingForgeChecks)
  )
    return { ...confirmed, approval, next: "await-mergeability" };
  return {
    ...confirmed,
    approval,
    immediatelyMergeable,
    next: "enable-auto-merge",
  };
}

const matches = (...pairs) =>
  pairs.every(([actual, expected]) => actual === expected);

export function reconcileGitHubPendingMerge(arm, pull, repository) {
  const live = requireSamePull(
    {
      pull,
      checkpoint: { candidate_oid: arm.candidate },
      origin: arm.origin,
      baseRef: arm.baseRef,
    },
    repository,
  );
  requireNoMergeQueue(live);
  if (
    pull.state !== "open" ||
    pull.draft !== false ||
    pull.number !== arm.pullNumber ||
    live.id !== arm.pullId ||
    pull.head.sha !== arm.candidate ||
    pull.head.ref !== arm.headRef ||
    pull.base.ref !== arm.baseRef ||
    pull.base.sha !== arm.baseOid ||
    !mergeRequest(pull.auto_merge, live.autoMergeRequest)
  )
    throw held("open pull request no longer matches the armed delivery");
  return {
    candidate: arm.candidate,
    pullNumber: arm.pullNumber,
    pending: "merge",
  };
}

function observedMerge(arm, pull, repository) {
  const { origin, pullId, pullNumber, candidate, baseOid, baseRef, headRef } =
    arm;
  if (
    typeof origin !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/u.test(origin) ||
    ![candidate, baseOid].every(oid) ||
    ![baseRef, headRef, pullId].every(identity) ||
    !Number.isSafeInteger(pullNumber) ||
    pullNumber < 1
  )
    throw held("invalid armed delivery identity");
  const repo = origin.toLowerCase();
  const merged = repository?.pullRequest;
  const landed = pull?.merge_commit_sha;
  if (
    !oid(landed) ||
    landed === candidate ||
    !matches(
      [repository?.nameWithOwner?.toLowerCase(), repo],
      [pull?.base?.repo?.full_name?.toLowerCase(), repo],
      [
        pull?.html_url?.toLowerCase(),
        `https://github.com/${repo}/pull/${pullNumber}`,
      ],
      [pull?.node_id, pullId],
      [merged?.id, pullId],
      [pull?.number, pullNumber],
      [merged?.number, pullNumber],
      [pull?.state, "closed"],
      [merged?.state, "MERGED"],
      [pull?.merged, true],
      [merged?.merged, true],
      [merged?.mergeCommit?.oid, landed],
      [pull?.head?.sha, candidate],
      [merged?.headRefOid, candidate],
      [pull?.head?.ref, headRef],
      [merged?.headRefName, headRef],
      [pull?.base?.ref, baseRef],
      [merged?.baseRefName, baseRef],
    )
  )
    throw held("landed pull request does not match the armed delivery");
  return landed;
}

function requireSignedSquash(arm, landed, candidateCommit, landedCommit) {
  const tree = candidateCommit?.tree?.sha;
  if (
    !oid(tree) ||
    !matches(
      [candidateCommit?.sha, arm.candidate],
      [landedCommit?.sha, landed],
      [landedCommit?.tree?.sha, tree],
      [landedCommit?.parents?.length, 1],
      [landedCommit?.parents?.[0]?.sha, arm.baseOid],
      [landedCommit?.verification?.verified, true],
      [landedCommit?.verification?.reason, "valid"],
    )
  )
    throw held(
      "landed revision is not the signed squash of the reviewed tree on the armed base",
    );
}

function observedTrunk(baseRef, landed, trunkRef, ancestry) {
  const tip = trunkRef?.object?.sha;
  if (
    !oid(tip) ||
    !matches(
      [trunkRef?.ref, `refs/heads/${baseRef}`],
      [trunkRef?.object?.type, "commit"],
    )
  )
    throw held("observed trunk ref is invalid");
  // The transport must query the immutable landed...tip comparison, not names.
  if (
    tip !== landed &&
    !matches(
      [ancestry?.tip, tip],
      [ancestry?.comparison?.status, "ahead"],
      [ancestry?.comparison?.base_commit?.sha, landed],
      [ancestry?.comparison?.merge_base_commit?.sha, landed],
    )
  )
    throw held("landed revision is not proven on the observed trunk");
  return tip;
}

export function canonicalMainWorkflows(workflows) {
  if (
    !Array.isArray(workflows) ||
    !workflows.length ||
    new Set(workflows).size !== workflows.length ||
    workflows.some((id) => !Number.isSafeInteger(id) || id < 1)
  )
    throw held("missing or unsupported trunk CI policy");
  return [...workflows].sort((left, right) => left - right);
}

const pendingRunStates = new Set([
  "requested",
  "queued",
  "pending",
  "in_progress",
  "waiting",
]);

function observedTrunkCi(arm, landed, requiredMainWorkflows, workflowRuns) {
  if (!Array.isArray(workflowRuns)) throw held("missing trunk CI readback");
  return canonicalMainWorkflows(requiredMainWorkflows).map((workflowId) => {
    const run = latestExactGitHubRun(
      workflowRuns,
      { workflowId, event: "push" },
      {
        candidate: landed,
        branch: arm.baseRef,
        allowMissing: true,
        sameRepo: (value) => value?.toLowerCase() === arm.origin.toLowerCase(),
      },
    );
    if (run === null) return { workflowId, pending: true };
    if (
      !Number.isSafeInteger(run.id) ||
      run.id < 1 ||
      !Number.isSafeInteger(run.run_attempt) ||
      run.run_attempt < 1
    )
      throw held(`invalid trunk CI run identity for ${workflowId}`);
    if (pendingRunStates.has(run.status) && run.conclusion === null)
      return {
        workflowId,
        pending: true,
        id: run.id,
        attempt: run.run_attempt,
      };
    if (run.status !== "completed" || run.conclusion !== "success")
      throw held(`required trunk CI has not succeeded for ${workflowId}`);
    return { workflowId, id: run.id, attempt: run.run_attempt };
  });
}

// Read-only post-merge proof for a squash whose reviewed tree is unchanged.
// A moved base that cannot be proved using this route is a hold, not permission
// to skip the tree/signature check or to close the task against the PR head.
export function reconcileGitHubLandedDelivery({
  arm,
  pull,
  repository,
  candidateCommit,
  landedCommit,
  trunkRef,
  ancestry,
  requiredMainWorkflows,
  workflowRuns,
}) {
  const landed = observedMerge(arm, pull, repository);
  requireSignedSquash(arm, landed, candidateCommit, landedCommit);
  const trunk = observedTrunk(arm.baseRef, landed, trunkRef, ancestry);
  const runs = observedTrunkCi(
    arm,
    landed,
    requiredMainWorkflows,
    workflowRuns,
  );
  return {
    pullNumber: arm.pullNumber,
    candidate: arm.candidate,
    landed,
    landedTree: landedCommit.tree.sha,
    trunk,
    runs,
    ...(runs.some(({ pending }) => pending) ? { pending: "trunk-ci" } : {}),
  };
}
