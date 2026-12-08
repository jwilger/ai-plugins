import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  persistReviewArtifact,
  readReviewCompletionArtifact,
} from "./review-assignment-journal.mjs";
import {
  publishTerminalReceipt,
  readTerminalReceiptAt,
} from "./terminal-receipt-publication.mjs";
import { prepareTerminalReceipts } from "./terminal-review-receipts.mjs";
import { checkoutEnvironment } from "./terminal-review-preflight.mjs";

const exec = promisify(execFile);
const held = (reason) => new Error(`Terminal review handoff held: ${reason}`);
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const script = (name) => fileURLToPath(new URL(name, import.meta.url));

async function checkpointExec(checkpoint, signal, file, args) {
  const { checkout: cwd } = checkpoint;
  return exec(file, args, {
    cwd,
    env: await checkoutEnvironment(cwd, signal),
    signal,
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
  });
}

async function transition(checkpoint, operation, request, signal) {
  await checkpointExec(
    checkpoint,
    signal,
    script("./transition-local-checkpoint.sh"),
    [checkpoint.checkpoint_id, operation, "terminal-review-pass", request],
  );
}

async function observeCompletion(checkpoint, operation, signal) {
  const { stdout } = await checkpointExec(
    checkpoint,
    signal,
    process.execPath,
    [
      script("./checkpoint-operations.mjs"),
      "inspect-completed-terminal-review",
      checkpoint.checkout,
      checkpoint.checkpoint_id,
      checkpoint.ref,
      operation,
    ],
  );
  return JSON.parse(stdout);
}

function assertCompletion(live, predecessor, operation, evidence) {
  const keys = [
    "checkout",
    "checkpoint_id",
    "candidate_oid",
    "baseline_oid",
    "source_sha256",
    "ref",
    "ci",
  ];
  if (
    keys.some((key) => !isDeepStrictEqual(live?.[key], predecessor[key])) ||
    live.generation !== predecessor.generation + 1 ||
    live.completion?.predecessor_sha256 !== predecessor.record_sha256 ||
    live.completion?.operation_id !== operation ||
    live.completion?.evidence_ref !== evidence
  )
    throw held("checkpoint readback is not the expected review operation");
}

function requireHandoffInputs(journal, checkpoint, minimum, receiptCount) {
  const journalRelativePath = relative(checkpoint.checkout, journal);
  if (!isAbsolute(journal) || !journalRelativePath.startsWith("../"))
    throw held("review evidence must be outside the checkout");
  if (!Number.isSafeInteger(minimum) || minimum < 0 || receiptCount < minimum)
    throw held("review evidence does not satisfy the observed Tiber minimum");
  if (
    !Number.isSafeInteger(checkpoint.generation) ||
    checkpoint.generation < 1 ||
    !checkpoint.ref?.startsWith("refs/heads/") ||
    !/^[a-f0-9]{64}$/u.test(checkpoint.source_sha256 ?? "")
  )
    throw held("missing guarded checkpoint identity");
}

function taskIdentity(observation) {
  const { originUrl, taskStem, taskPrUrl, minimumCleanReceipts } = observation;
  return { originUrl, taskStem, taskPrUrl, minimumCleanReceipts };
}

// A retry after a completed write is read-only: check the original private
// evidence, current forge/checkout and the exact receipts at one board revision.
export async function readTerminalReviewHandoff(
  { observation, journal },
  { reconcile, readReview },
) {
  const { checkpoint } = observation;
  const operation = /^pi-terminal-([a-f0-9]{64})$/u.exec(
    checkpoint.completion?.operation_id ?? "",
  );
  if (!operation) throw held("missing durable Pi completion");
  const { bundle, evidence } = await readReviewCompletionArtifact(
    journal,
    operation[1],
  );
  if (
    bundle.version !== 2 ||
    !Array.isArray(bundle.receipts) ||
    !isDeepStrictEqual(bundle.task, taskIdentity(observation))
  )
    throw held(
      "completion evidence does not match the observed task and policy",
    );
  requireHandoffInputs(
    journal,
    bundle.predecessor,
    observation.minimumCleanReceipts,
    bundle.receipts.length,
  );
  assertCompletion(checkpoint, bundle.predecessor, operation[0], evidence);
  for (const receipt of bundle.receipts) {
    const current = await readTerminalReceiptAt(
      observation,
      receipt,
      readReview,
    );
    if (!isDeepStrictEqual(current?.receipt, receipt))
      throw held("committed completion receipt is missing or changed");
  }
  if (!isDeepStrictEqual(await reconcile(), observation))
    throw held("evidence changed while confirming completion");
  return checkpoint;
}

// Handoff only: the advisory evidence is collected by the existing native
// coordinator, receipts by authoritative Tiber readback, and the checkpoint
// by its shared typed writer. No forge mutation or task closure occurs here.
export async function finalizeTerminalReview(
  { prepared, collected, journal, native, signal },
  {
    reconcile,
    readReview,
    publish,
    writeCheckpoint = transition,
    readCheckpoint = observeCompletion,
  },
) {
  const { checkpoint, minimumCleanReceipts } = prepared;
  if (typeof prepared.taskPrUrl !== "string" || prepared.taskPrUrl.length === 0)
    throw held("final acceptance requires the linked pull request");
  const intents = prepareTerminalReceipts({ prepared, collected });
  requireHandoffInputs(
    journal,
    checkpoint,
    minimumCleanReceipts,
    intents.length,
  );

  for (const intent of intents)
    await publishTerminalReceipt(
      { prepared, intent, native, signal },
      { reconcile, readReview, publish },
    );

  // All receipts must survive together at one observed board revision; a
  // finding between receipt publications invalidates the earlier clean credit.
  const current = await reconcile();
  if (
    !isDeepStrictEqual(
      { ...current, taskRevision: prepared.taskRevision },
      prepared,
    )
  )
    throw held("checkpoint, task, source or CI evidence changed");
  const saved = [];
  for (const intent of intents) {
    const snapshot = await readTerminalReceiptAt(current, intent, readReview);
    if (!snapshot) throw held("receipt missing at final readback");
    saved.push(snapshot.receipt);
  }
  const bundle = {
    version: 2,
    predecessor: checkpoint,
    session: prepared.session,
    stateRef: collected.stateRef,
    task: taskIdentity(prepared),
    receipts: saved,
  };
  const id = hash(bundle);
  const operation = `pi-terminal-${id}`;
  const evidence = await persistReviewArtifact(
    journal,
    `completion-${id}`,
    bundle,
  );
  const request = await persistReviewArtifact(journal, `request-${id}`, {
    command:
      "Pi exact-candidate independent terminal review and Tiber readback",
    receipt_file: evidence,
    expected_generation: checkpoint.generation + 1,
    expected_predecessor: checkpoint.record_sha256,
    expected_ref: checkpoint.ref,
    expected_source_sha256: checkpoint.source_sha256,
  });
  if (signal?.aborted || !isDeepStrictEqual(await reconcile(), current))
    throw held("evidence changed before checkpoint publication");
  try {
    await writeCheckpoint(checkpoint, operation, request, signal);
  } catch {
    // Do not repeat an operation with an ambiguous result in this invocation.
  }
  let observed;
  try {
    observed = await readCheckpoint(checkpoint, operation, signal);
  } catch {
    throw held("checkpoint publication unconfirmed; reconcile before retrying");
  }
  assertCompletion(observed, checkpoint, operation, `${evidence} sha256=${id}`);
  return observed;
}
