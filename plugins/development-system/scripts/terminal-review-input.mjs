import { createHash } from "node:crypto";

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
const taskId = /^\d{8}-[a-z0-9]{4}$/u;
const repository = /^[\w.-]+\/[\w.-]+$/u;
const sha256 = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function requireEvidence(condition, reason) {
  if (!condition) throw new Error(`terminal review input hold: ${reason}`);
}

function canonicalRuns(runs) {
  requireEvidence(
    Array.isArray(runs) && runs.length > 0 && runs.length <= 32,
    "missing bounded verified CI set",
  );
  const normalized = runs.map(({ event, workflowId, id, attempt }) => {
    requireEvidence(
      ["pull_request", "push"].includes(event) &&
        [workflowId, id].every(
          (value) => Number.isSafeInteger(value) && value > 0,
        ) &&
        Number.isSafeInteger(attempt) &&
        attempt > 0,
      "unrecognized verified CI identity",
    );
    return [event, workflowId, id, attempt];
  });
  requireEvidence(
    new Set(normalized.map(([event, workflow]) => `${event}:${workflow}`))
      .size === normalized.length &&
      new Set(normalized.map(([, , id]) => id)).size === normalized.length,
    "duplicate verified CI identity",
  );
  return normalized.sort(([eventA, workflowA], [eventB, workflowB]) =>
    eventA === eventB ? workflowA - workflowB : eventA < eventB ? -1 : 1,
  );
}

function validateObservation(
  {
    checkpoint,
    taskStem,
    taskRevision,
    pullNumber,
    taskPrUrl,
    candidate,
    origin,
  },
  purpose,
) {
  const checkpointBound =
    Number.isSafeInteger(checkpoint.generation) &&
    checkpoint.generation > 0 &&
    sha256Pattern.test(checkpoint.record_sha256);
  const candidateBound =
    oid.test(candidate) &&
    candidate === checkpoint.candidate_oid &&
    oid.test(checkpoint.baseline_oid) &&
    candidate.length === checkpoint.baseline_oid.length;
  const taskBound =
    taskId.test(checkpoint.checkpoint_id) &&
    typeof taskStem === "string" &&
    taskStem.startsWith(`${checkpoint.checkpoint_id}-`) &&
    oid.test(taskRevision);
  const pullBound =
    repository.test(origin) &&
    (purpose === "pre-open"
      ? pullNumber === null && taskPrUrl === null
      : Number.isSafeInteger(pullNumber) && pullNumber > 0);
  requireEvidence(
    [checkpointBound, candidateBound, taskBound, pullBound].every(Boolean),
    "missing checkpoint, task, candidate or PR binding",
  );
}

function validateScope({ checkpoint, candidate }, scope) {
  const { changedFiles, diffHash, candidatePatch } = scope;
  requireEvidence(
    ["checkout", "candidate_oid", "baseline_oid", "record_sha256"].every(
      (key) =>
        checkpoint[key] !== undefined &&
        scope.checkpoint?.[key] === checkpoint[key],
    ),
    "materialized scope belongs to a different checkpoint observation",
  );
  requireEvidence(
    Array.isArray(changedFiles) &&
      changedFiles.length > 0 &&
      oid.test(diffHash ?? "") &&
      diffHash.length === candidate.length &&
      typeof candidatePatch === "string" &&
      candidatePatch.length > 0,
    "missing materialized scope",
  );
}

function validateIntent({
  userRequest,
  acceptanceCriteria,
  verificationPaths,
}) {
  requireEvidence(
    typeof userRequest === "string" &&
      userRequest.trim().length > 0 &&
      Array.isArray(acceptanceCriteria) &&
      acceptanceCriteria.length > 0 &&
      acceptanceCriteria.every(
        (item) => typeof item === "string" && item.trim().length > 0,
      ),
    "missing task request or acceptance criteria",
  );
  requireEvidence(
    verificationPaths === undefined ||
      (Array.isArray(verificationPaths) &&
        verificationPaths.length > 0 &&
        verificationPaths.every((path) => typeof path === "string")),
    "invalid trusted verification paths",
  );
}

// Build internal arguments from joined preflight, materialized source and
// trusted operator intent. Do not accept any of these as model output. This
// function names a fresh candidate-scoped advisory session, not a receipt.
export function prepareTerminalReviewInput({
  observation,
  scope,
  intent,
  purpose = "linked",
}) {
  requireEvidence(
    ["linked", "pre-open"].includes(purpose),
    "invalid review purpose",
  );
  validateObservation(observation, purpose);
  validateScope(observation, scope);
  validateIntent(intent);
  const {
    checkpoint,
    taskStem,
    taskRevision,
    taskPrUrl,
    originUrl,
    minimumCleanReceipts,
    pullNumber,
    candidate,
    runs,
    origin,
  } = observation;
  const { changedFiles, diffHash, candidatePatch } = scope;
  const { userRequest, acceptanceCriteria } = intent;
  const verificationPaths =
    intent.verificationPaths === undefined
      ? null
      : [...new Set(intent.verificationPaths)].sort();
  const verifiedRuns = canonicalRuns(runs);
  const preOpen = purpose === "pre-open";
  requireEvidence(
    !preOpen || verifiedRuns.every(([event]) => event === "push"),
    "pre-open review requires push-only CI",
  );
  const normalizedOrigin = origin.toLowerCase();
  const verificationDigest = sha256([
    normalizedOrigin,
    pullNumber,
    candidate,
    diffHash,
    verifiedRuns,
  ]);
  // The board's tip is the readback fence, not a candidate identity: writing a
  // review receipt or changing an unrelated task advances the same board ref.
  const sessionDigest = sha256([
    checkpoint.record_sha256,
    checkpoint.generation,
    taskStem,
    candidate,
    checkpoint.baseline_oid,
    verificationDigest,
    changedFiles,
    sha256(candidatePatch),
    userRequest,
    acceptanceCriteria,
    verificationPaths,
  ]);
  const address = {
    project_root: checkpoint.checkout,
    session_id: `terminal-${checkpoint.checkpoint_id}-${sessionDigest}`,
  };
  return {
    checkpoint: structuredClone(checkpoint),
    taskRevision,
    taskStem,
    taskPrUrl,
    originUrl,
    minimumCleanReceipts,
    verificationPaths,
    session: { ...address, work_item_id: checkpoint.checkpoint_id },
    scope: {
      ...address,
      scope: "base",
      base: checkpoint.baseline_oid,
      review_lifecycle: "unlanded",
      baseline_commit: checkpoint.baseline_oid,
      changed_files: [...changedFiles],
      diff_hash: diffHash,
      user_request: userRequest,
      acceptance_criteria: [...acceptanceCriteria],
      shared_test_evidence: {
        id: `github-${verificationDigest}`,
        diff_hash: diffHash,
        status: "passed",
        summary: preOpen
          ? `Verified recorded push runs for candidate ${candidate} on ${normalizedOrigin}; PR CI has not run.`
          : `Verified recorded GitHub Actions runs for candidate ${candidate} on ${normalizedOrigin} PR #${pullNumber}.`,
        commands: verifiedRuns.map(
          ([event, workflow, run, attempt]) =>
            `GitHub Actions ${event} workflow ${workflow}, run ${run}, attempt ${attempt}`,
        ),
        artifact_reference: preOpen
          ? `https://github.com/${normalizedOrigin}/actions/runs/${verifiedRuns[0][2]}`
          : `https://github.com/${normalizedOrigin}/pull/${pullNumber}/checks`,
      },
    },
  };
}
