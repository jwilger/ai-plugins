const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

function requireReadback(condition, reason) {
  if (!condition) throw new Error(`terminal review hold: ${reason}`);
}

function requireRepositoryCandidate(origin, baseRef, candidate) {
  requireReadback(
    typeof origin === "string" &&
      /^[\w.-]+\/[\w.-]+$/u.test(origin) &&
      typeof baseRef === "string" &&
      baseRef.length > 0 &&
      typeof candidate === "string" &&
      /^[0-9a-f]{40}$/u.test(candidate),
    "invalid repository or candidate identity",
  );
}

export function reconcileLinkedGitHubPull(
  { pull, task, origin, baseRef, checkpoint },
  stage,
) {
  const { candidate_oid: candidate, ref } = checkpoint;
  requireRepositoryCandidate(origin, baseRef, candidate);
  requireReadback(
    positiveInteger(pull?.number),
    "invalid pull request identity",
  );
  const sameRepo = (name) =>
    typeof name === "string" && name.toLowerCase() === origin.toLowerCase();
  const url = `https://github.com/${origin}/pull/${pull.number}`.toLowerCase();
  requireReadback(
    [task.pr_mr_url, pull.html_url].every(
      (value) => value?.toLowerCase() === url,
    ) &&
      pull.state === "open" &&
      typeof pull.draft === "boolean" &&
      (pull.auto_merge === null || (stage === "delivery" && !pull.draft)),
    stage === "delivery"
      ? "pull request is not the task's open delivery pull request"
      : "pull request is not the task's open pull request with auto-merge off",
  );
  requireReadback(
    sameRepo(pull.head?.repo?.full_name) &&
      sameRepo(pull.base?.repo?.full_name) &&
      pull.base?.ref === baseRef &&
      typeof pull.head?.ref === "string" &&
      ref === `refs/heads/${pull.head.ref}` &&
      pull.head.sha === candidate,
    "pull request does not match the branch, base, and exact candidate",
  );
  return { sameRepo, candidate, branch: pull.head.ref, number: pull.number };
}

export function reconcileCreatedReadyPull(pull, target, number) {
  const { origin, baseRef, branch, candidate, title, body } = target;
  const url = `https://github.com/${origin}/pull/${number}`;
  requireReadback(
    pull?.number === number &&
      pull.draft === false &&
      pull.title === title &&
      (pull.body ?? "") === body,
    "created pull request is not the expected ready pull request",
  );
  reconcileLinkedGitHubPull(
    {
      pull,
      task: { pr_mr_url: url },
      origin,
      baseRef,
      checkpoint: { candidate_oid: candidate, ref: `refs/heads/${branch}` },
    },
    "terminal",
  );
  return { pullNumber: number, url };
}

function requireCiPolicy(requiredRuns, workflowRuns) {
  const keys = requiredRuns?.map(
    ({ workflowId, event }) => `${workflowId}:${event}`,
  );
  requireReadback(
    keys?.length > 0 &&
      new Set(keys).size === keys.length &&
      Array.isArray(workflowRuns) &&
      requiredRuns.every(
        ({ workflowId, event }) =>
          positiveInteger(workflowId) &&
          ["push", "pull_request"].includes(event),
      ),
    "missing or unsupported CI policy or readback",
  );
}

export function latestExactGitHubRun(
  workflowRuns,
  { workflowId, event },
  { candidate, branch, sameRepo, allowMissing = false },
) {
  const matches = workflowRuns
    .filter(
      (run) =>
        run.workflow_id === workflowId &&
        run.event === event &&
        run.head_sha === candidate &&
        run.head_branch === branch &&
        sameRepo(run.repository?.full_name) &&
        sameRepo(run.head_repository?.full_name),
    )
    .map((run) => ({ run, started: Date.parse(run.created_at) }));
  const label = `${workflowId}:${event}`;
  if (allowMissing && matches.length === 0) return null;
  requireReadback(
    matches.length > 0 &&
      matches.every(({ started }) => Number.isFinite(started)),
    `missing or malformed CI observations for ${label}`,
  );
  matches.sort((a, b) => b.started - a.started);
  const { run, started } = matches[0];
  requireReadback(
    started !== matches[1]?.started,
    `ambiguous latest CI run for ${label}`,
  );
  return run;
}

// Preserve legacy decimal IDs for initial attempts. Subsequent attempts
// require their own append-only checkpoint observations, never legacy credit.
export function githubActionsCheckpointRunId(id, attempt) {
  requireReadback(
    positiveInteger(id) && positiveInteger(attempt),
    "invalid GitHub Actions run identity",
  );
  return attempt === 1 ? String(id) : `${id}/attempts/${attempt}`;
}

function requireCurrentSuccess(run, ci, draft) {
  const label = `${run.workflow_id}:${run.event}`;
  requireReadback(
    positiveInteger(run.id) &&
      positiveInteger(run.run_attempt) &&
      run.status === "completed" &&
      run.conclusion === "success" &&
      (run.event !== "pull_request" ||
        run.pull_requests?.some(({ number }) => number === draft.number)),
    `latest exact CI run did not succeed for ${label}`,
  );
  const runId = githubActionsCheckpointRunId(run.id, run.run_attempt);
  requireReadback(
    ci?.runs?.some(
      (recorded) =>
        recorded.provider === "github" &&
        recorded.run_id === runId &&
        recorded.commit_oid === draft.candidate &&
        recorded.status === "success",
    ),
    `latest exact CI success is not recorded for ${label}`,
  );
}

// Read-only policy. The caller must supply direct readbacks from the task
// projection, local checkpoint probe, and GitHub REST, including all pages of
// exact-head workflow observations and the trusted CI policy. This observation
// neither grants review credit nor authorizes writes.
export function reconcileGitHubTerminalReview(input) {
  return reconcileGitHubOpenCandidate(input, "review");
}

export function reconcileGitHubOpenCandidate(
  {
    checkpoint,
    task,
    ciRecoveryHold,
    origin,
    baseRef,
    requiredRuns,
    pull,
    commit,
    workflowRuns,
  },
  stage,
) {
  requireReadback(
    stage === "review" || stage === "delivery",
    "invalid candidate stage",
  );
  requireReadback(
    task?.id === checkpoint.checkpoint_id && task.status === "in-progress",
    "task is not the checkpoint's active task",
  );
  requireReadback(
    ciRecoveryHold === false,
    "task CI recovery is held or unknown",
  );
  const target = reconcileLinkedGitHubPull(
    { pull, task, origin, baseRef, checkpoint },
    stage,
  );
  return reconcileSignedCandidate(
    checkpoint,
    target,
    requiredRuns,
    commit,
    workflowRuns,
  );
}

// Before a PR exists we can observe push CI only. Do not mark PR CI as
// satisfied here: delivery still requires its own exact-head observations.
export function reconcileGitHubUnlinkedCandidate({
  checkpoint,
  task,
  ciRecoveryHold,
  origin,
  baseRef,
  requiredRuns,
  commit,
  workflowRuns,
  openPulls,
}) {
  const candidate = checkpoint.candidate_oid;
  const branch = checkpoint.ref?.startsWith("refs/heads/")
    ? checkpoint.ref.slice("refs/heads/".length)
    : null;
  requireReadback(
    task?.id === checkpoint.checkpoint_id &&
      task.status === "in-progress" &&
      task.pr_mr_url === null &&
      ciRecoveryHold === false,
    "task is not the checkpoint's active unlinked task",
  );
  requireRepositoryCandidate(origin, baseRef, candidate);
  requireReadback(
    branch &&
      branch !== baseRef &&
      Array.isArray(openPulls) &&
      openPulls.length === 0,
    "unlinked candidate identity or absence of open pull requests is unproven",
  );
  requireReadback(
    Array.isArray(requiredRuns) &&
      requiredRuns.every(({ event }) => event === "push"),
    "unlinked review requires push-only CI policy",
  );
  const sameRepo = (name) =>
    typeof name === "string" && name.toLowerCase() === origin.toLowerCase();
  return reconcileSignedCandidate(
    checkpoint,
    { sameRepo, candidate, branch, number: null },
    requiredRuns,
    commit,
    workflowRuns,
  );
}

function reconcileSignedCandidate(
  checkpoint,
  target,
  requiredRuns,
  commit,
  workflowRuns,
) {
  requireReadback(
    commit?.sha === target.candidate &&
      commit.verification?.verified === true &&
      commit.verification.reason === "valid",
    "candidate signature is not verified by GitHub",
  );
  requireCiPolicy(requiredRuns, workflowRuns);
  const runs = requiredRuns.map((requirement) => {
    const run = latestExactGitHubRun(workflowRuns, requirement, target);
    requireCurrentSuccess(run, checkpoint.ci, target);
    return { ...requirement, id: run.id, attempt: run.run_attempt };
  });
  const confirmed = new Set(
    runs.map(({ id, attempt }) => githubActionsCheckpointRunId(id, attempt)),
  );
  requireReadback(
    confirmed.has(checkpoint.ci.terminal_success_run_id),
    "checkpoint terminal CI run does not match live required CI",
  );
  requireReadback(
    checkpoint.ci.runs.every(
      (recorded) =>
        recorded.commit_oid !== target.candidate ||
        recorded.status !== "success" ||
        (recorded.provider === "github" && confirmed.has(recorded.run_id)),
    ),
    "required CI policy omits a recorded exact-candidate success",
  );
  return { pullNumber: target.number, candidate: target.candidate, runs };
}
