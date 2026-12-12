import {
  getPackageDir,
  VERSION,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { closeReviewedDelivery } from "../scripts/delivery-closure.mjs";
import { observeReviewedLandedDelivery } from "../scripts/delivery-open-review.mjs";
import { openReviewedReadyPull } from "../scripts/delivery-ready-pull.mjs";
import {
  pushCiRecoveryRepair,
  pushReviewedRepair,
} from "../scripts/delivery-repair-push.mjs";
import {
  armGitHubSquashAutoMerge,
  requestGitHubDirectSquash,
} from "../scripts/github-auto-merge.mjs";
import { restoreGitHubLegacyReadiness } from "../scripts/github-legacy-readiness.mjs";
import { runTerminalReview } from "../scripts/terminal-review-run.mjs";
import { runTerminalReviewAssignment } from "./terminal-review-assignment.mjs";
import {
  readTerminalReviewRequest,
  terminalReviewCredentials,
} from "./terminal-review-request.mjs";
import { native } from "./status.ts";

export type ReviewAction = keyof typeof confirmations;

export function isReviewAction(
  value: string | undefined,
): value is ReviewAction {
  return typeof value === "string" && Object.hasOwn(confirmations, value);
}

const confirmations = {
  review: "Run independent terminal review?",
  "pre-open-review": "Run independent pre-open review?",
  open: "Open a ready PR and link the task?",
  "repair-push": "Push the signed replacement to the linked PR?",
  "ci-recovery-push": "Push the signed causal CI repair as incident owner?",
  finalize: "Finalize terminal review?",
  ready: "Mark the linked legacy draft ready?",
  arm: "Arm squash auto-merge for the linked PR?",
  verify: "Verify the linked PR landed and passed trunk CI?",
  close: "Close the task for the verified landing?",
  squash: "Merge the reviewed PR now using squash?",
};
export const reviewActions = Object.keys(confirmations);

function describePhase(
  result: { phase?: string; generation?: number },
  preOpen: boolean,
) {
  const repeat = preOpen ? "pre-open-review" : "review";
  switch (result.phase) {
    case "planned":
      return `Risk scout recorded and assignments planned. Run ${repeat} again for the next independent round.`;
    case "round-submitted":
      return `Independent round submitted. Run ${repeat} again to read the coordinator's next action.`;
    case "advisory-complete":
      return preOpen
        ? "Independent pre-open review complete. Run open to reconcile and request a ready PR; linked PR CI and terminal review are still required."
        : "Coordinator review complete. Run finalize to reconcile and record the terminal checkpoint; no gate changed yet.";
    default:
      return `Terminal review recorded at generation ${result.generation}. The PR and task were not delivered.`;
  }
}

function detail(
  action: ReviewAction,
  request: Awaited<ReturnType<typeof readTerminalReviewRequest>>,
) {
  const { input, expected, routes } = request;
  const repository = `${input.origin} · ${input.id} generation ${expected.generation}\nCandidate ${expected.candidate}`;
  if (action === "open")
    return `${repository}\nOpen a ready PR from ${input.expectedRef} titled ${JSON.stringify(request.title)}, then link it to the active task. This does not arm auto-merge or clear terminal review.`;
  if (action === "repair-push" || action === "ci-recovery-push") {
    const owner =
      action === "ci-recovery-push"
        ? `\nRequire current ownership of incident ${request.recovery?.incidentId}, epoch ${request.recovery?.epoch}. Do not release the hold.`
        : "";
    return `${repository}\nFast-forward ${input.expectedRef} from ${request.oldHead}, only if the linked PR is ready, auto-merge is off, and GitHub proves protection against stale CI and approval. The push uses an exact old-head lease and does not request or enable merge.${owner}`;
  }
  if (action === "squash")
    return `${repository}\nRequest an immediate squash merge of this exact head only if GitHub refused to arm because it was already mergeable, and all delivery gates still pass. This writes to GitHub; it does not close the task.`;
  if (action === "close")
    return `${repository}\nRecheck the signed landing and exact trunk CI, then record closure for the linked Tiber task. No GitHub writes.`;
  if (action === "verify")
    return `${repository}\nRead the signed landed revision, exact trunk CI and current review receipts. No PR or task writes.`;
  if (action === "arm")
    return `${repository}\nAfter rechecking review, CI and eligible approval, request squash auto-merge for this exact head. The forge may merge once its rules are met. This will not request a direct merge or close the task.`;
  if (action === "ready")
    return `${repository}\nCheck the reviewed head before and after marking the existing draft ready. This will not arm auto-merge, merge, or close the task.`;
  if (action === "finalize")
    return `${repository}\nPublish exact clean Tiber receipts and advance the bound checkpoint only after fresh readback. This will not change the PR or close the task.`;
  const providers = [
    ...new Set([...routes.values()].map((route) => route.provider)),
  ];
  return `${repository}\nSend bounded immutable candidate and baseline source, verification evidence and review intent to the selected ${providers.join(", ")} reviewer route(s). No PR or task writes.`;
}

function canOperate(ctx: ExtensionContext, fromTool: boolean) {
  return ctx.hasUI && ctx.isProjectTrusted() && (fromTool || ctx.isIdle());
}

async function reportReadiness(
  ctx: ExtensionContext,
  request: Awaited<ReturnType<typeof readTerminalReviewRequest>>,
  signal: AbortSignal,
) {
  ctx.ui.setStatus("development-system-review", "Reconciling PR readiness…");
  const result = await restoreGitHubLegacyReadiness({
    ...request,
    input: { ...request.input, native, signal },
  });
  return result.outcome === "already-ready"
    ? "The reviewed PR is already ready. No changes made."
    : "The reviewed PR is ready. No merge was requested.";
}

async function reportAutoMerge(
  ctx: ExtensionContext,
  request: Awaited<ReturnType<typeof readTerminalReviewRequest>>,
  signal: AbortSignal,
) {
  ctx.ui.setStatus(
    "development-system-review",
    "Reconciling squash auto-merge…",
  );
  const result = await armGitHubSquashAutoMerge({
    ...request,
    input: { ...request.input, native, signal },
  });
  if (result.outcome === "offer-direct-squash")
    return {
      outcome: "confirmation-required",
      ok: true,
      message:
        "GitHub refused auto-merge because the PR is already mergeable. No merge requested. Use the separate squash action to review and confirm a direct squash merge.",
    };
  return result.outcome === "already-armed"
    ? "Squash auto-merge was already armed for the reviewed PR. No new request was sent."
    : "Squash auto-merge armed for the reviewed PR. Landing and task closure are not confirmed.";
}

async function reportLanded(
  ctx: ExtensionContext,
  request: Awaited<ReturnType<typeof readTerminalReviewRequest>>,
  signal: AbortSignal,
) {
  ctx.ui.setStatus(
    "development-system-review",
    "Verifying landing and trunk CI…",
  );
  const result = await observeReviewedLandedDelivery({
    ...request,
    input: { ...request.input, native, signal },
  });
  return {
    message: describeLanding(result),
    ok: true,
    outcome: result.pending ? "waiting" : "completed",
  };
}

function describeLanding(result: { pending?: string; landed?: string }) {
  if (result.pending === "merge")
    return "WAITING_FOR_MERGE: The exact reviewed PR is still armed. Use verify again later; do not arm again or close the task.";
  if (result.pending === "trunk-ci")
    return "WAITING_FOR_TRUNK_CI: The signed landing is verified; required exact-SHA trunk CI is pending. Use verify again later; do not close the task yet.";
  return `Verified signed landing ${result.landed} and required trunk CI. Task closure was not requested.`;
}

async function reportDirectSquash(
  ctx: ExtensionContext,
  request: Awaited<ReturnType<typeof readTerminalReviewRequest>>,
  signal: AbortSignal,
) {
  ctx.ui.setStatus(
    "development-system-review",
    "Reconciling direct squash merge…",
  );
  const result = await requestGitHubDirectSquash({
    ...request,
    input: { ...request.input, native, signal },
  });
  return {
    message: describeLanding(result),
    ok: true,
    outcome: result.pending ? "waiting" : "completed",
  };
}

async function reportClosure(
  ctx: ExtensionContext,
  request: Awaited<ReturnType<typeof readTerminalReviewRequest>>,
  signal: AbortSignal,
) {
  ctx.ui.setStatus("development-system-review", "Reconciling task closure…");
  const result = await closeReviewedDelivery({
    ...request,
    input: { ...request.input, native, signal },
  });
  return result.outcome === "already-closed"
    ? `Task already closed for ${result.landed}. No new write.`
    : `Task closure confirmed for ${result.landed}.`;
}

async function reportReadyCreation(
  ctx: ExtensionContext,
  request: Awaited<ReturnType<typeof readTerminalReviewRequest>>,
  signal: AbortSignal,
) {
  if (
    !request.input.expectedRef ||
    !request.title ||
    request.body === undefined
  )
    throw new Error(
      "Pi terminal review held: missing ready pull request metadata",
    );
  ctx.ui.setStatus(
    "development-system-review",
    "Reconciling ready PR creation and task link…",
  );
  const result = await openReviewedReadyPull({
    ...request,
    input: { ...request.input, native, signal },
  });
  return `Ready PR ${result.url} is linked. Linked PR CI and terminal review are still required.`;
}

async function reportRepairPush(
  ctx: ExtensionContext,
  request: Awaited<ReturnType<typeof readTerminalReviewRequest>>,
  signal: AbortSignal,
  recovery = false,
) {
  if (!request.oldHead)
    throw new Error("Delivery repair hold: missing linked repair metadata");
  ctx.ui.setStatus(
    "development-system-review",
    "Reconciling linked repair push…",
  );
  const push = recovery ? pushCiRecoveryRepair : pushReviewedRepair;
  const result = await push({
    ...request,
    input: { ...request.input, native, signal },
  });
  return `Signed replacement ${result.candidate} verified on ${result.ref}. Record canonical push readback, register exact replacement CI, and obtain fresh terminal review. No merge requested.`;
}

const deliveryReporters = {
  "repair-push": reportRepairPush,
  "ci-recovery-push": (
    ctx: ExtensionContext,
    request: Awaited<ReturnType<typeof readTerminalReviewRequest>>,
    signal: AbortSignal,
  ) => reportRepairPush(ctx, request, signal, true),
  open: reportReadyCreation,
  close: reportClosure,
  squash: reportDirectSquash,
  ready: reportReadiness,
  arm: reportAutoMerge,
  verify: reportLanded,
};

export async function terminalReviewCommand(
  ctx: ExtensionContext,
  {
    action,
    file,
    id,
    signal,
    stillBound,
    fromTool = false,
  }: {
    action: ReviewAction;
    file: string;
    id: string;
    signal: AbortSignal;
    stillBound: () => boolean;
    fromTool?: boolean;
  },
) {
  const report = (
    message: string,
    ok: boolean,
    outcome = ok ? "completed" : "held",
  ) => ({ message, ok, outcome });
  if (!canOperate(ctx, fromTool))
    return report(
      "Terminal review requires a trusted interactive Pi session with operator confirmation.",
      false,
    );
  try {
    const request = await readTerminalReviewRequest({
      file,
      checkout: ctx.cwd,
      id,
    });
    if (
      !(await ctx.ui.confirm(confirmations[action], detail(action, request), {
        signal,
      }))
    )
      return report(
        "Operator did not confirm; no operation started.",
        false,
        "confirmation-required",
      );
    if (signal.aborted || !canOperate(ctx, fromTool) || !stillBound())
      return report(
        "Session or checkpoint binding changed; operation stopped.",
        false,
      );
    const review = action === "review" || action === "pre-open-review";
    if (!review && action !== "finalize") {
      const response = await deliveryReporters[action](ctx, request, signal);
      return typeof response === "string" ? report(response, true) : response;
    }
    const routes = review
      ? terminalReviewCredentials(request.routes, process.env)
      : request.routes;
    const cli = review
      ? join(
          getPackageDir(),
          "dist",
          ...(VERSION.startsWith("1.10.") ? ["bundle"] : []),
          "cli.js",
        )
      : undefined;
    ctx.ui.setStatus(
      "development-system-review",
      review ? "Independent terminal review…" : "Finalizing terminal review…",
    );
    const result = await runTerminalReview(
      { ...request, action, input: { ...request.input, native, signal } },
      {
        dispatch: (assignment) =>
          runTerminalReviewAssignment({ ...assignment, routes, cli }),
      },
    );
    return report(
      describePhase(result, action === "pre-open-review"),
      true,
      ["planned", "round-submitted"].includes(result.phase ?? "")
        ? "waiting"
        : "completed",
    );
  } catch (error) {
    const text = error instanceof Error ? error.message : "";
    const safe =
      text.length < 256 &&
      /^(?:Pi terminal review held|Terminal review held|terminal review hold|Terminal review handoff held|Independent review held|Delivery held|Delivery repair hold|GitHub repair hold|GitHub readiness held|GitHub delivery hold|GitHub auto-merge held|GitHub ready creation held|Ready pull delivery held): [a-zA-Z0-9 ,.;:'()/-]+$/u.test(
        text,
      );
    return report(
      safe
        ? text
        : "Terminal review held. Check request, installed runtime and checkpoint state before retrying; an ambiguous write may require readback.",
      false,
    );
  } finally {
    ctx.ui.setStatus("development-system-review", undefined);
  }
}
