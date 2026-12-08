import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { canonicalMainWorkflows } from "./github-delivery-policy.mjs";
import {
  observeGitHubLandedDelivery,
  observeGitHubOpenDelivery,
  observeGitHubRepairProtection,
  observeGitHubTerminalReview,
  observeGitHubUnlinkedCandidate,
} from "./github-review-readback.mjs";

const exec = promisify(execFile);
const checkpointOperations = fileURLToPath(
  new URL("./checkpoint-operations.mjs", import.meta.url),
);

function held(reason) {
  throw new Error(`terminal review hold: ${reason}`);
}

function repositoryFromOrigin(url) {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/iu.exec(
      url,
    );
  return match?.[1].toLowerCase();
}

export async function checkoutEnvironment(cwd, signal) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  let stdout;
  try {
    ({ stdout } = await exec("git", ["rev-parse", "--local-env-vars"], {
      cwd,
      signal,
      timeout: 2_000,
      maxBuffer: 8192,
    }));
  } catch {
    held("cannot establish checkout Git context");
  }
  for (const name of stdout.trim().split("\n")) delete env[name];
  for (const name of [
    "GIT_CEILING_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
  ])
    delete env[name];
  return env;
}

async function localReadback({
  checkout,
  native,
  signal,
  allowCompleted = false,
  repair = false,
}) {
  if (typeof native !== "string" || !isAbsolute(native))
    held("invalid installed native executable");
  const env = await checkoutEnvironment(checkout, signal);
  async function read(binary, args, timeout) {
    try {
      const { stdout } = await exec(binary, args, {
        cwd: checkout,
        env,
        signal,
        timeout,
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
      });
      return stdout;
    } catch {
      held("Git or Tiber readback unavailable");
    }
  }
  async function readJson(binary, args, timeout) {
    const result = await read(binary, args, timeout);
    try {
      return JSON.parse(result);
    } catch {
      held("malformed Git or Tiber readback");
    }
  }
  return {
    async readOrigin() {
      // Strip just the output LF; whitespace, multiple URLs, credentials and
      // unsupported schemes must not normalize into a different repository.
      return (await read("git", ["remote", "get-url", "origin"], 2000)).replace(
        /\n$/u,
        "",
      );
    },
    async readBranch() {
      const ref = await read("git", ["symbolic-ref", "HEAD"], 2000);
      return ref.replace(/\n$/u, "");
    },
    async readTask(id, origin) {
      return readJson(native, ["--delivery-task-snapshot", id, origin], 35_000);
    },
    async assertRecoveryRepair(
      { originUrl, taskRevision, checkpoint },
      { incidentId, epoch },
      oldHead,
    ) {
      return readJson(
        native,
        [
          "--assert-delivery-ci-repair",
          originUrl,
          taskRevision,
          incidentId,
          String(epoch),
          oldHead,
          checkpoint.ref,
        ],
        35_000,
      );
    },
    async readReview(id, origin, reviewId) {
      return readJson(
        native,
        ["--delivery-task-snapshot", id, origin, reviewId],
        35_000,
      );
    },
    async probeCheckout(requestedCheckout, id, fullRef) {
      if (requestedCheckout !== checkout) held("ambiguous checkpoint checkout");
      return readJson(
        process.execPath,
        [
          checkpointOperations,
          repair
            ? "inspect-repair-push"
            : allowCompleted
              ? "inspect-terminal-review-resume"
              : "inspect-terminal-review",
          checkout,
          id,
          fullRef,
        ],
        30_000,
      );
    },
  };
}

function checkedTask(
  snapshot,
  id,
  { allowClosed = false, unlinked = false, recovery = false } = {},
) {
  if (
    typeof snapshot?.stem !== "string" ||
    !snapshot.stem.startsWith(`${id}-`) ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(snapshot.revision ?? "") ||
    (snapshot.status !== "in-progress" &&
      !(allowClosed && snapshot.status === "done")) ||
    !Number.isSafeInteger(snapshot.minimum_clean_reviews) ||
    snapshot.minimum_clean_reviews < 0 ||
    snapshot.ci_recovery_hold !== recovery ||
    (unlinked ? snapshot.pr_url !== null : typeof snapshot.pr_url !== "string")
  )
    held("inactive, mismatched or held Tiber task");
  return { id, status: snapshot.status, pr_mr_url: snapshot.pr_url };
}

// At effect time bind the diagnosed failed run to the same canonical checkpoint
// and its authorized Tiber board revision. A different epoch is never reusable.
export async function requireRecoveryRepair(
  request,
  current,
  openLocal = localReadback,
) {
  const local = await openLocal(request.input);
  const runId = await local.assertRecoveryRepair(
    current,
    request.recovery,
    request.oldHead,
  );
  const matchesFailure = (entry) =>
    entry.provider === "github" &&
    entry.run_id === runId &&
    entry.commit_oid === request.oldHead;
  if (
    !current.checkpoint.ci?.runs?.some(
      (entry) => matchesFailure(entry) && entry.status === "failure",
    ) ||
    !current.checkpoint.ci?.recoveries?.some(
      (entry) => matchesFailure(entry) && entry.classification === "caused",
    )
  )
    held("checkpoint lacks the exact diagnosed causal failure");
}

// Repair is checked against the old forge head and the exact new local commit.
// No observation grants permission to push or replaces canonical push readback.
export async function preflightRepairPush(
  { input, expected, oldHead, recovery },
  { openLocal = localReadback, observe = observeGitHubRepairProtection } = {},
) {
  const { checkout, origin, id, expectedRef } = input;
  if (
    !/^[a-f0-9]{40}$/u.test(oldHead ?? "") ||
    oldHead === expected.candidate ||
    !expectedRef?.startsWith("refs/heads/")
  )
    held("missing distinct repair heads or expected branch");
  const local = await openLocal({ ...input, repair: true });
  const originUrl = await local.readOrigin();
  if (repositoryFromOrigin(originUrl) !== origin)
    held("GitHub repair origin mismatch");
  const before = await local.readTask(id, originUrl);
  const task = checkedTask(before, id, { recovery: recovery !== undefined });
  const probe = () => local.probeCheckout(checkout, id, expectedRef);
  const checkpoint = await probe();
  if (
    checkpoint.checkout !== checkout ||
    checkpoint.checkpoint_id !== id ||
    checkpoint.ref !== expectedRef ||
    checkpoint.candidate_oid !== expected.candidate ||
    checkpoint.generation !== expected.generation
  )
    held("repair candidate or checkpoint generation mismatch");
  const protection = await observe({
    ...input,
    task,
    checkpoint: { ...checkpoint, candidate_oid: oldHead },
  });
  const after = await local.readTask(id, originUrl);
  if (
    !isDeepStrictEqual(before, after) ||
    (await local.readOrigin()) !== originUrl
  )
    held("Tiber state or origin changed during repair preflight");
  await requireCurrentCheckpoint(checkpoint, probe);
  return {
    checkpoint,
    protection,
    originUrl,
    taskStem: after.stem,
    taskRevision: after.revision,
    taskPrUrl: after.pr_url,
  };
}

// Read-only join. The caller must supply trusted policy, including the actual
// required CI event/workflow set. This is not a lease or permission to advance.
export function preflightTerminalReview(
  input,
  { openLocal = localReadback, observe = observeGitHubTerminalReview } = {},
) {
  return preflightCandidate(input, openLocal, observe);
}

// An unlinked review is advisory only. It cannot be used to advance the
// terminal checkpoint or grant delivery credit before linked PR CI runs.
export function preflightPreOpenReview(
  input,
  { openLocal = localReadback, observe = observeGitHubUnlinkedCandidate } = {},
) {
  return preflightCandidate(
    { ...input, allowClosed: false, allowCompleted: false },
    openLocal,
    (forgeInput, ports) =>
      observe({ ...forgeInput, expectedRef: input.expectedRef }, ports),
    true,
  );
}

// Observe an existing delivery PR against the same Git/Tiber fences. The
// caller must still confirm the shared checkpoint handoff and its receipts.
export function preflightOpenDelivery(
  input,
  { openLocal = localReadback, observe = observeGitHubOpenDelivery } = {},
) {
  const { eligibleReviewerIds } = input;
  if (
    !(eligibleReviewerIds instanceof Set) ||
    !eligibleReviewerIds.size ||
    [...eligibleReviewerIds].some((id) => typeof id !== "string" || !id.trim())
  )
    held("missing trusted eligible reviewer policy");
  const reviewerIds = new Set(eligibleReviewerIds);
  return preflightCandidate(
    { ...input, allowCompleted: true },
    openLocal,
    async (forgeInput, ports) => {
      const observation = await observe(
        { ...forgeInput, eligibleReviewerIds: reviewerIds },
        ports,
      );
      if (
        !/^pi-terminal-[a-f0-9]{64}$/u.test(
          observation.checkpoint?.completion?.operation_id ?? "",
        )
      )
        held("missing completed terminal review for delivery");
      return observation;
    },
  );
}

export function preflightLandedDelivery(
  input,
  readArm,
  { openLocal = localReadback, observe = observeGitHubLandedDelivery } = {},
) {
  return preflightCandidate(
    { ...input, allowCompleted: true, allowClosed: true },
    openLocal,
    async (forgeInput, ports, local) => {
      const ref = await local.readBranch();
      const checkpoint = await ports.probeCheckout(
        input.checkout,
        input.id,
        ref,
      );
      const operationId = checkpoint?.completion?.operation_id;
      if (!/^pi-terminal-[a-f0-9]{64}$/u.test(operationId ?? ""))
        held("missing completed terminal review for landed delivery");
      const arm = await readArm(operationId);
      if (
        !arm ||
        arm.origin?.toLowerCase() !== input.origin.toLowerCase() ||
        arm.baseRef !== input.baseRef ||
        `refs/heads/${arm.headRef}` !== ref ||
        arm.candidate !== checkpoint.candidate_oid
      )
        held("no matching recorded delivery intent");
      const requiredMainWorkflows = canonicalMainWorkflows(
        input.requiredMainWorkflows,
      );
      if (!isDeepStrictEqual(arm.mainWorkflows, requiredMainWorkflows))
        held("trunk CI policy differs from recorded delivery intent");
      const result = await observe(
        {
          ...forgeInput,
          arm: { ...arm, operationId },
          requiredMainWorkflows,
        },
        ports,
      );
      if (!isDeepStrictEqual(checkpoint, result.checkpoint))
        held("checkpoint changed during landed delivery readback");
      return result;
    },
  );
}

async function preflightCandidate(input, openLocal, observe, unlinked = false) {
  const { checkout, id, origin, baseRef, requiredRuns, signal } = input;
  if (
    !/^\d{8}-[a-z0-9]{4}$/u.test(id ?? "") ||
    !/^[\w.-]+\/[\w.-]+$/u.test(origin ?? "") ||
    typeof checkout !== "string" ||
    !isAbsolute(checkout)
  )
    held("invalid checkout, checkpoint, or trusted forge policy");
  const read = await openLocal(input);
  const originUrl = await read.readOrigin();
  if (repositoryFromOrigin(originUrl) !== origin.toLowerCase())
    held("Git origin does not match trusted GitHub policy");
  const before = await read.readTask(id, originUrl);
  const taskOptions = { allowClosed: input.allowClosed, unlinked };
  const task = checkedTask(before, id, taskOptions);
  const review = await observe(
    {
      checkout,
      id,
      origin,
      task,
      ciRecoveryHold: false,
      baseRef,
      requiredRuns,
      signal,
    },
    { probeCheckout: read.probeCheckout },
    read,
  );
  const after = await read.readTask(id, originUrl);
  const verified = checkedTask(after, id, taskOptions);
  if (
    after.revision !== before.revision ||
    after.status !== before.status ||
    !isDeepStrictEqual(after.completion, before.completion) ||
    after.minimum_clean_reviews !== before.minimum_clean_reviews ||
    after.stem !== before.stem ||
    verified.pr_mr_url !== task.pr_mr_url ||
    (await read.readOrigin()) !== originUrl
  )
    held(
      "Git origin or observed Tiber revision changed during review preflight",
    );
  await requireCurrentCheckpoint(review.checkpoint, read.probeCheckout);
  return {
    ...review,
    origin: origin.toLowerCase(),
    originUrl,
    taskRevision: before.revision,
    taskStem: before.stem,
    taskPrUrl: before.pr_url,
    ...(input.allowClosed
      ? { taskStatus: before.status, taskCompletion: before.completion ?? null }
      : {}),
    minimumCleanReceipts: before.minimum_clean_reviews,
  };
}

// Reconcile the exact uncompleted checkpoint and active task around a ready-PR
// link. The forge lookup is independent of the task link so a restart can
// recover after creation or publication without issuing another create.
export async function observeReadyPullLink(
  input,
  target,
  readPull,
  { openLocal = localReadback } = {},
) {
  const { id, origin, checkout } = input;
  const local = await openLocal(input);
  const originUrl = await local.readOrigin();
  if (repositoryFromOrigin(originUrl) !== origin.toLowerCase())
    held("Git origin does not match trusted GitHub policy");
  const task = await local.readTask(id, originUrl);
  checkedTask(task, id, { unlinked: task.pr_url === null });
  const checkpoint = await local.probeCheckout(checkout, id, input.expectedRef);
  if (
    checkpoint.candidate_oid !== target.candidate ||
    checkpoint.generation !== target.generation
  )
    held("checkpoint has changed since ready creation");
  const pull = await readPull();
  if (task.pr_url !== null && task.pr_url !== pull?.url)
    held("task already links a different pull request");
  if (
    !isDeepStrictEqual(task, await local.readTask(id, originUrl)) ||
    originUrl !== (await local.readOrigin())
  )
    held("Git origin or Tiber task changed during ready link readback");
  await requireCurrentCheckpoint(checkpoint, local.probeCheckout);
  return { checkpoint, task, originUrl, pull };
}

// Inspect the exact receipt at one authoritative board revision. Its presence
// alone does not prove candidate identity or satisfy review policy.
export async function observeTerminalReviewReceipt(
  input,
  { openLocal = localReadback } = {},
) {
  const { id, origin, reviewId } = input;
  if (
    !/^\d{8}-[a-z0-9]{4}$/u.test(id ?? "") ||
    !/^[\w.-]+\/[\w.-]+$/u.test(origin ?? "") ||
    !/^[a-zA-Z0-9:_-]{1,128}$/u.test(reviewId ?? "") ||
    typeof input.checkout !== "string" ||
    !isAbsolute(input.checkout)
  )
    held("invalid terminal receipt readback identity");
  const read = await openLocal(input);
  const originUrl = await read.readOrigin();
  if (repositoryFromOrigin(originUrl) !== origin.toLowerCase())
    held("Git origin does not match trusted GitHub policy");
  const result = await read.readReview(id, originUrl, reviewId);
  checkedTask(result?.task, id, { allowClosed: input.allowClosed });
  if (
    (await read.readOrigin()) !== originUrl ||
    typeof result.in_current_clean_streak !== "boolean" ||
    (result.receipt === null
      ? result.in_current_clean_streak
      : result.receipt?.review_id !== reviewId)
  )
    held("unbound terminal receipt readback");
  return result;
}

export async function verifyTerminalCheckout(input, checkpoint) {
  const local = await localReadback(input);
  await requireCurrentCheckpoint(checkpoint, local.probeCheckout);
}

export async function requireCurrentCheckpoint(checkpoint, probeCheckout) {
  const observation = await probeCheckout(
    checkpoint.checkout,
    checkpoint.checkpoint_id,
    checkpoint.ref,
  );
  for (const key of [
    "checkout",
    "checkpoint_id",
    "generation",
    "record_sha256",
    "candidate_oid",
    "baseline_oid",
    "source_sha256",
    "ref",
  ])
    if (observation?.[key] !== checkpoint[key])
      held("checkpoint or checkout changed during reconciliation");
  if (!isDeepStrictEqual(observation?.completion, checkpoint.completion))
    held("completed checkpoint changed during reconciliation");
}
