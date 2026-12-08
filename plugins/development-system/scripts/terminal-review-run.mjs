import { isDeepStrictEqual } from "node:util";
import { withTerminalReviewCoordinator } from "./review-coordinator-client.mjs";
import { readReviewSourceEvidence } from "./review-source-evidence.mjs";
import { collectTerminalCleanEvidence } from "./terminal-clean-evidence.mjs";
import {
  finalizeTerminalReview,
  readTerminalReviewHandoff,
} from "./terminal-review-finalize.mjs";
import { prepareTerminalReviewInput } from "./terminal-review-input.mjs";
import {
  observeTerminalReviewReceipt,
  preflightPreOpenReview,
  preflightTerminalReview,
  verifyTerminalCheckout,
} from "./terminal-review-preflight.mjs";
import { materializeTerminalReviewScope } from "./terminal-review-scope.mjs";
import { stepTerminalReview } from "./terminal-review-step.mjs";

const held = (reason) => new Error(`Terminal review held: ${reason}`);

function requireRequestedCandidate(checkpoint, expected) {
  if (
    !Number.isSafeInteger(expected?.generation) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(expected?.candidate ?? "") ||
    checkpoint.generation !==
      expected.generation + (checkpoint.completion ? 1 : 0) ||
    checkpoint.candidate_oid !== expected.candidate
  )
    throw held(
      "checkpoint does not match the operator's selected generation and candidate",
    );
}

function assignedPaths(prepared, assignment) {
  return [
    ...new Set([
      ...(assignment.coverage_requirement?.scope_paths ??
        prepared.scope.changed_files),
      ...(prepared.verificationPaths ?? []),
    ]),
  ];
}

// The host chooses one explicit operation. Finalization never starts a
// reviewer, and a review step never writes Tiber or the checkpoint.
export async function runTerminalReview(
  { input, expected, intent, journal, action },
  {
    dispatch = /** @type {typeof import("../pi/terminal-review-assignment.mjs").runTerminalReviewAssignment | undefined} */ (
      undefined
    ),
    preflight = action === "pre-open-review" || action === "pre-open-evidence"
      ? preflightPreOpenReview
      : preflightTerminalReview,
    verifyCheckout = verifyTerminalCheckout,
    materializeScope = materializeTerminalReviewScope,
    materializeSource = readReviewSourceEvidence,
    connect = withTerminalReviewCoordinator,
    advance = stepTerminalReview,
    collect = collectTerminalCleanEvidence,
    finalize = finalizeTerminalReview,
    readReceipt = observeTerminalReviewReceipt,
  } = {},
) {
  const preOpen =
    action === "pre-open-review" || action === "pre-open-evidence";
  const review = action === "review" || action === "pre-open-review";
  if (!review && !preOpen && action !== "finalize")
    throw held("unknown operator action");
  const { signal, native } = input;
  const observedInput = { ...input, allowCompleted: action === "finalize" };
  const observe = async () => {
    if (signal?.aborted) throw held("operation cancelled");
    const observation = await preflight(observedInput);
    if (review && observation.checkpoint.completion)
      throw held("terminal checkpoint is already complete");
    requireRequestedCandidate(observation.checkpoint, expected);
    return observation;
  };
  const readReview = (reviewId) => readReceipt({ ...input, reviewId });
  const initial = await observe();
  const { checkpoint } = initial;
  if (checkpoint.completion)
    return readTerminalReviewHandoff(
      { observation: initial, journal },
      { reconcile: observe, readReview },
    );
  const probeCheckout = async (checkout, id, ref) => {
    if (
      checkpoint.checkout !== checkout ||
      checkpoint.checkpoint_id !== id ||
      checkpoint.ref !== ref
    )
      throw held("mismatched checkout identity");
    await verifyCheckout(input, checkpoint);
    return checkpoint;
  };
  const scope = await materializeScope(checkpoint, { probeCheckout, signal });
  const prepare = (observation) =>
    prepareTerminalReviewInput({
      observation,
      scope,
      intent,
      purpose: preOpen ? "pre-open" : "linked",
    });
  const prepared = prepare(initial);
  const reconcile = async () => {
    const current = await observe();
    if (!isDeepStrictEqual(checkpoint, current.checkpoint))
      throw held("checkpoint changed during the operator action");
    return prepare(current);
  };
  if (review) {
    if (typeof dispatch !== "function")
      throw held("independent review adapter unavailable");
    return advance(
      { prepared, native, signal },
      {
        reconcile,
        connect,
        dispatch: async (assignment) => {
          const source = await materializeSource(
            checkpoint,
            assignedPaths(prepared, assignment),
            { probeCheckout, signal },
          );
          return dispatch({ prepared, assignment, source, journal, signal });
        },
      },
    );
  }
  const collected = await connect(
    {
      checkout: checkpoint.checkout,
      native,
      session: prepared.session,
      signal,
    },
    ({ call }) => collect({ prepared, journal }, call),
  );
  if (preOpen) {
    const current = await reconcile();
    if (!isDeepStrictEqual(current, prepared))
      throw held("pre-open evidence changed before readback");
    return {
      checkpoint,
      taskRevision: initial.taskRevision,
      taskStem: initial.taskStem,
      originUrl: initial.originUrl,
      collected,
    };
  }
  return finalize(
    { prepared, collected, journal, native, signal },
    { reconcile, readReview },
  );
}
