import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const hash = /^[a-f0-9]{64}$/u;
const completedTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;
const held = (reason) => new Error(`Terminal review receipt held: ${reason}`);

function literalPaths(paths) {
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.some(
      (path) =>
        typeof path !== "string" ||
        /[\x00-\x1f\x7f]/u.test(path) ||
        path.split("/").some((part) => !part || part === "." || part === ".."),
    )
  )
    throw held("missing bounded repository-relative scope");
  return [...new Set(paths)].sort().map((path) => `:(literal)${path}`);
}

// Construct typed intent from collected evidence, never directly from model
// prose. The caller still needs an exact fresh publication fence, and must
// read back the authoritative Tiber receipt before granting any credit.
export function prepareTerminalReceipts({ prepared, collected }) {
  const { checkpoint, scope, session } = prepared;
  const candidate = checkpoint.candidate_oid;
  const baseline = checkpoint.baseline_oid;
  const sessionId = session.session_id;
  const testEvidenceId = scope.shared_test_evidence.id;
  if (
    !oid.test(candidate) ||
    !oid.test(baseline) ||
    baseline.length !== candidate.length ||
    !hash.test(checkpoint.record_sha256) ||
    collected.stateRef?.session_id !== sessionId ||
    collected.stateRef?.project_root !== session.project_root ||
    collected.stateRef?.work_item_id !== session.work_item_id ||
    !/^github-[a-f0-9]{64}$/u.test(testEvidenceId) ||
    !Array.isArray(collected.reviews) ||
    !collected.reviews.length
  )
    throw held("unbound candidate, verification, or completed session");
  const sourceScope = literalPaths(scope.changed_files);
  const verificationScope = literalPaths(prepared.verificationPaths);
  const keys = new Set();
  const reviewers = new Set();
  return collected.reviews.map(
    ({ assignmentKey, lens, exchangeDigest, exchange }) => {
      if (
        typeof assignmentKey !== "string" ||
        !assignmentKey.startsWith(`${sessionId}:`) ||
        typeof lens !== "string" ||
        !lens ||
        !hash.test(exchangeDigest) ||
        ![
          exchange?.sessionId,
          exchange?.provider,
          exchange?.model,
          exchange?.api,
        ].every((value) => typeof value === "string" && value.length > 0) ||
        digest(exchange) !== exchangeDigest ||
        !completedTime.test(exchange.completedAt) ||
        !Number.isFinite(Date.parse(exchange.completedAt)) ||
        keys.has(assignmentKey) ||
        reviewers.has(exchange.sessionId)
      )
        throw held(
          "missing, changed, or repeated independent reviewer evidence",
        );
      keys.add(assignmentKey);
      reviewers.add(exchange.sessionId);
      return {
        review_id: `pi-${digest([sessionId, assignmentKey])}`,
        reviewer_identity: `pi-session-${digest(exchange.sessionId)}`,
        requested_scope: sourceScope,
        requested_verification_scope: verificationScope,
        commit_range: `${baseline}..${candidate}`,
        outcome: "clean",
        evidence: JSON.stringify({
          version: 1,
          checkpoint: checkpoint.record_sha256,
          assignment: assignmentKey,
          lens,
          verification: testEvidenceId,
          exchange: exchangeDigest,
          route: [exchange.provider, exchange.model, exchange.api],
        }),
        timestamp: exchange.completedAt,
      };
    },
  );
}

// An existing receipt must be exactly this intent and still part of the
// authoritative clean streak. Readback does not grant checkpoint authority.
export function requireTerminalReceiptReadback(intent, snapshot) {
  const saved = snapshot?.receipt;
  if (saved === null && snapshot.in_current_clean_streak === false)
    return false;
  const { requested_scope, requested_verification_scope } = intent;
  // A completion bundle carries the full typed receipt, including nested
  // provenance. Compare intent fields here; the handoff separately deep-compares
  // the complete authoritative receipt after this policy check.
  const intentFields = [
    "review_id",
    "reviewer_identity",
    "commit_range",
    "outcome",
    "evidence",
    "timestamp",
  ];
  const matchesPaths = (actual, expected) =>
    Array.isArray(actual) &&
    isDeepStrictEqual([...actual].sort(), [...expected].sort());
  const fingerprint = /^sha256:v5:[a-f0-9]{64}$/u;
  if (
    snapshot?.in_current_clean_streak !== true ||
    intentFields.some((key) => saved?.[key] !== intent[key]) ||
    saved?.reviewer_type !== "independent-final-review" ||
    !matchesPaths(saved.requested_scope, requested_scope) ||
    !matchesPaths(
      saved.requested_verification_scope,
      requested_verification_scope,
    ) ||
    !fingerprint.test(saved.source_fingerprint ?? "") ||
    !fingerprint.test(saved.verification_fingerprint ?? "")
  )
    throw held("authoritative receipt is conflicting or no longer clean");
  return true;
}
