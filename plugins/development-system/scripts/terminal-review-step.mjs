import { isDeepStrictEqual } from "node:util";
import { withTerminalReviewCoordinator } from "./review-coordinator-client.mjs";

const hold = (reason) => new Error(`Terminal review held: ${reason}`);

function bound(latest, expected) {
  if (!isDeepStrictEqual(latest?.state_ref ?? null, expected))
    throw hold(
      "review state changed while the assignment was running; resume again",
    );
}

function currentLens(response) {
  return (
    response.assignments_current !== false &&
    response.pending_phase === "lens-review"
  );
}

async function recoverAssignments(call, ref) {
  const summary = await call("final_review.pending_assignments", {
    state_ref: ref,
  });
  if (
    !currentLens(summary) ||
    !Array.isArray(summary.assignments) ||
    summary.assignments.length === 0
  )
    throw hold("coordinator has no current review assignments");
  const keys = new Set();
  const assignments = [];
  for (const item of summary.assignments) {
    const key = item.subagent_key;
    if (typeof key !== "string" || !key || keys.has(key))
      throw hold("invalid assignment inventory");
    keys.add(key);
    const recovered = await call("final_review.pending_assignments", {
      state_ref: ref,
      subagent_key: key,
    });
    const { assignment } = recovered;
    if (
      !currentLens(recovered) ||
      assignment?.subagent_key !== key ||
      assignment.lens !== item.lens ||
      assignment.model_role !== item.model_role
    )
      throw hold("assignment no longer matches pending inventory");
    assignments.push(assignment);
  }
  return assignments;
}

function independentProvenance(exchanges) {
  const provenance = exchanges.map(({ provenance }) => provenance);
  if (
    provenance.some(
      (item) => typeof item?.sessionId !== "string" || !item.sessionId,
    ) ||
    new Set(provenance.map(({ sessionId }) => sessionId)).size !==
      provenance.length
  )
    throw hold("assigned reviews did not use distinct fresh sessions");
  return provenance;
}

// Run at most one shared coordinator step. This is advisory evidence only:
// neither an accepted round nor a terminal result advances the checkpoint.
// The caller owns observation, fresh reviewer dispatch, and the authoritative
// Tiber/checkpoint handoff. Reconciliation must freshly verify the same intent.
export async function stepTerminalReview(
  { prepared, native, signal },
  { reconcile, dispatch, connect = withTerminalReviewCoordinator },
) {
  const { session, scope } = prepared;
  const observe = async () => {
    if (signal?.aborted) throw hold("review was cancelled");
    const live = await reconcile();
    if (!isDeepStrictEqual(live, prepared))
      throw hold("checkpoint, task, source or CI evidence changed");
  };
  const run = (use) =>
    connect({ checkout: session.project_root, native, session, signal }, use);
  const latest = (call) => call("final_review.resume_latest", session);
  const dispatchCurrent = async (assignment) => {
    await observe();
    return dispatch(assignment);
  };

  await observe();
  const pending = await run(async ({ call }) => {
    const current = await latest(call);
    if (current === null) {
      const assessment = await call("final_review.assess_risk", scope);
      if (
        assessment.assignments?.length !== 1 ||
        assessment.assignments[0]?.role !== "risk-scout"
      )
        throw hold("coordinator did not issue one fresh risk scout");
      return { phase: "scout", assignments: assessment.assignments, ref: null };
    }
    if (
      current.complete === true &&
      current.terminal === true &&
      current.next_tool === null
    )
      return { phase: "advisory-complete", stateRef: current.state_ref };
    if (
      current.pending_phase !== "lens-review" ||
      current.next_tool !== "final_review.advance"
    )
      throw hold(
        "coordinator requires a different action; no assignment was dispatched",
      );
    const ref = current.state_ref;
    return {
      phase: "lens",
      assignments: await recoverAssignments(call, ref),
      ref,
    };
  });
  if (pending.phase === "advisory-complete") return pending;

  const exchanges = [];
  for (const assignment of pending.assignments)
    exchanges.push(await dispatchCurrent(assignment));
  await observe();
  const provenance = independentProvenance(exchanges);

  return run(async ({ call }) => {
    bound(await latest(call), pending.ref);
    await observe();
    const response =
      pending.phase === "scout"
        ? await call("final_review.plan", {
            ...scope,
            work_item_id: session.work_item_id,
            unrelated_finding_policy: { default: "report" },
            risk_assessment: exchanges[0].result,
          })
        : await call("final_review.advance", {
            state_ref: pending.ref,
            current_diff_hash: scope.diff_hash,
            lens_results: exchanges.map(({ result }) => result),
          });
    return {
      phase: pending.phase === "scout" ? "planned" : "round-submitted",
      stateRef: response.state_ref,
      provenance,
    };
  });
}
