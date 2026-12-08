import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  checkoutEnvironment,
  verifyTerminalCheckout,
} from "./terminal-review-preflight.mjs";
import { requireTerminalReceiptReadback } from "./terminal-review-receipts.mjs";

const exec = promisify(execFile);
const held = (reason) =>
  new Error(`Terminal receipt publication held: ${reason}`);

async function publishNative({ checkpoint, native, signal }, publication) {
  const checkout = checkpoint.checkout;
  if (typeof native !== "string" || !isAbsolute(native))
    throw held("invalid native executable");
  const payload = JSON.stringify(publication);
  if (Buffer.byteLength(payload) > 256 * 1024)
    throw held("receipt exceeds the native transport limit");
  const env = await checkoutEnvironment(checkout, signal);
  await verifyTerminalCheckout({ checkout, native, signal }, checkpoint);
  const process = exec(native, ["--publish-delivery-review"], {
    cwd: checkout,
    env,
    signal,
    timeout: 60_000,
    maxBuffer: 64 * 1024,
  });
  process.child.stdin?.on("error", () => {});
  process.child.stdin?.end(payload);
  await process;
}

function taskMatches(snapshot, current) {
  return (
    snapshot?.task?.stem === current.taskStem &&
    snapshot.task.status === (current.taskStatus ?? "in-progress") &&
    (current.taskStatus !== "done" ||
      isDeepStrictEqual(snapshot.task.completion, current.taskCompletion)) &&
    snapshot.task.ci_recovery_hold === false &&
    snapshot.task.minimum_clean_reviews === current.minimumCleanReceipts &&
    snapshot.task.pr_url === current.taskPrUrl &&
    snapshot.task.revision === current.taskRevision
  );
}

export async function readTerminalReceiptAt(current, intent, readReview) {
  const snapshot = await readReview(intent.review_id);
  if (!taskMatches(snapshot, current))
    throw held("Tiber revision or task state changed");
  return requireTerminalReceiptReadback(intent, snapshot) ? snapshot : null;
}

// One typed write at most. All ports are host-owned: reconcile re-observes the
// exact checkpoint, Git, forge and task, and readReview reads the pinned Tiber
// projection by ID. Only confirmed, current receipt data is returned.
export async function publishTerminalReceipt(
  { prepared, intent, native, signal },
  { reconcile, readReview, publish = publishNative },
) {
  async function observe() {
    const current = await reconcile();
    if (
      signal?.aborted ||
      !current?.originUrl ||
      !current.taskPrUrl ||
      !current.taskStem ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(current.taskRevision ?? "") ||
      !isDeepStrictEqual(
        { ...current, taskRevision: prepared.taskRevision },
        prepared,
      )
    )
      throw held("checkpoint, task, source or CI evidence changed");
    return {
      current,
      snapshot: await readTerminalReceiptAt(current, intent, readReview),
    };
  }
  const before = await observe();
  if (before.snapshot) return before.snapshot;
  const { current } = before;
  try {
    await publish(
      { checkpoint: current.checkpoint, native, signal },
      {
        task_id: current.session.work_item_id,
        task_stem: current.taskStem,
        revision: current.taskRevision,
        origin: current.originUrl,
        pr_url: current.taskPrUrl,
        intent,
      },
    );
  } catch {
    // The transport may have failed after the remote committed the effect.
    // Read back once, never repeat the write in this invocation.
  }
  const after = await observe();
  if (!after.snapshot)
    throw held("write unconfirmed; reconcile before retrying");
  return after.snapshot;
}
