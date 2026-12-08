import { isDeepStrictEqual } from "node:util";
import { readJournaledAssignment } from "./review-assignment-journal.mjs";

const hold = (reason) => new Error(`Terminal review held: ${reason}`);

function requireScope(detail, prepared) {
  const scope = detail?.round_evidence?.scope;
  const { checkpoint, session } = prepared;
  if (
    scope?.project_root !== session.project_root ||
    scope.baseline_commit !== checkpoint.baseline_oid ||
    detail.verified_candidate !== checkpoint.candidate_oid ||
    scope.diff_hash !== prepared.scope.diff_hash ||
    !isDeepStrictEqual(scope.changed_files, prepared.scope.changed_files)
  )
    throw hold("persisted review scope does not match this candidate");
}

async function requireCleanAttempt(attempt, prepared, journal, prior) {
  const { session } = prepared;
  const key = attempt?.subagent_key;
  const attestation = attempt?.caller_attestation;
  if (
    typeof key !== "string" ||
    !key.startsWith(`${session.session_id}:`) ||
    attempt.assigned_subagent_key !== key ||
    attempt.scope_bound !== true ||
    attempt.disposition !== "accepted" ||
    attempt.submitted_status !== "clean" ||
    attestation?.fresh_context !== true ||
    attestation.closed_after_result !== true ||
    typeof attestation.model_role !== "string" ||
    !attestation.model_role ||
    prior.keys.has(key)
  )
    throw hold("missing fresh, accepted, candidate-bound reviewer attempt");
  const exchange = await readJournaledAssignment(journal, {
    sessionId: session.session_id,
    assignmentKey: key,
    exchangeDigest: attestation.exchange_sha256,
  });
  let result;
  try {
    result = JSON.parse(exchange.text);
  } catch {
    throw hold("invalid journaled review result");
  }
  if (
    result?.subagent_key !== key ||
    result.lens !== attempt.lens ||
    result.status !== "clean" ||
    result.shared_test_evidence_id !== prepared.scope.shared_test_evidence.id ||
    prior.sessions.has(exchange.sessionId)
  )
    throw hold("journaled reviewer result is stale or reused");
  prior.keys.add(key);
  prior.sessions.add(exchange.sessionId);
  return {
    assignmentKey: key,
    lens: attempt.lens,
    exchangeDigest: attestation.exchange_sha256,
    exchange,
  };
}

// Only the all-clean branch is handled here. No reviewed candidate is passed
// on the basis of partial history, a reported finding, or advisory state alone.
export async function collectTerminalCleanEvidence(
  { prepared, journal },
  call,
) {
  const current = await call("final_review.resume_latest", prepared.session);
  if (
    current?.complete !== true ||
    current.terminal !== true ||
    current.next_tool !== null
  )
    throw hold("coordinator has not completed this review");
  const state_ref = current.state_ref;
  const report = await call("final_review.yield_report", { state_ref });
  if (
    report.counts_available_for_full_history !== true ||
    report.review_counts_available_for_full_history !== true ||
    !Array.isArray(report.rounds) ||
    report.rounds.length === 0 ||
    report.rounds.some((round) => round.clean !== true || !round.evidence_ref)
  )
    throw hold("unsupported finding, partial review, or incomplete history");
  const prior = { keys: new Set(), sessions: new Set() };
  const reviews = [];
  for (const { evidence_ref } of report.rounds) {
    const detail = await call("final_review.evidence", {
      state_ref,
      evidence_ref,
      expected_candidate: prepared.checkpoint.candidate_oid,
    });
    requireScope(detail, prepared);
    const round = detail.round_evidence;
    if (
      round.completed_lens_round !== true ||
      !Array.isArray(round.raw_findings) ||
      round.raw_findings.length !== 0 ||
      !Array.isArray(round.review_attempts) ||
      round.review_attempts.length === 0
    )
      throw hold("missing exact clean round evidence");
    for (const attempt of round.review_attempts)
      reviews.push(
        await requireCleanAttempt(attempt, prepared, journal, prior),
      );
  }
  const latest = await call("final_review.resume_latest", prepared.session);
  if (!isDeepStrictEqual(latest?.state_ref, state_ref))
    throw hold("coordinator changed while reading review evidence");
  return { stateRef: state_ref, reviews };
}
