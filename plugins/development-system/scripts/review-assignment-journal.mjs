import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

const maxRecord = 1024 * 1024;
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const held = (reason) => new Error(`Independent review held: ${reason}`);

async function requirePrivateDirectory(directory, create) {
  if (!isAbsolute(directory)) throw held("journal path must be absolute");
  if (create) {
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o077) !== 0 ||
    (await realpath(directory)) !== directory
  )
    throw held("unsafe journal directory");
  if (create) await syncDirectory(dirname(directory));
}

async function readRecord(path) {
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw held("cannot safely open journal record");
  }
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid() ||
      (info.mode & 0o077) !== 0 ||
      info.size > maxRecord
    )
      throw held("unsafe journal record");
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size)
      throw held("journal record changed during read");
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, bytesRead),
      ),
    );
  } finally {
    await file.close();
  }
}

async function syncDirectory(path) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function publishOnce(directory, path, value) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > maxRecord)
    throw held("oversized journal record");
  const staging = join(directory, `.staging-${randomUUID()}`);
  const file = await open(staging, "wx", 0o600);
  try {
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(staging, path);
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    }
    await syncDirectory(directory);
    return true;
  } finally {
    await unlink(staging);
  }
}

// Durable same-user evidence outside the checkout, shared by the review host
// and the existing checkpoint writer. An existing artifact is never replaced.
export async function persistReviewArtifact(directory, name, value) {
  if (!/^(?:completion|request)-[a-f0-9]{64}$/u.test(name))
    throw held("invalid review artifact name");
  await requirePrivateDirectory(directory, true);
  const path = join(directory, `${name}.json`);
  if (!(await publishOnce(directory, path, value))) {
    if (digest((await readRecord(path)) ?? null) !== digest(value))
      throw held("conflicting review artifact");
    await syncDirectory(directory);
  }
  return path;
}

function deliveryArmPath(directory, operation, kind = "arm") {
  if (!/^pi-terminal-[a-f0-9]{64}$/u.test(operation))
    throw held("invalid delivery operation key");
  return join(directory, `${kind}-${operation}.json`);
}

export async function readDeliveryArm(directory, operation) {
  const path = deliveryArmPath(directory, operation);
  await requirePrivateDirectory(directory, false);
  return readRecord(path);
}

// A delivery write can be attempted once per completed review. A different
// intent for the same completion is a conflict, not permission to retry.
export async function claimDeliveryArm(directory, operation, intent) {
  const path = deliveryArmPath(directory, operation);
  await requirePrivateDirectory(directory, true);
  if (await publishOnce(directory, path, intent)) return true;
  if (digest((await readRecord(path)) ?? null) !== digest(intent))
    throw held("conflicting delivery arm intent");
  return false;
}

function readyPullPath(directory, key) {
  if (!/^[a-f0-9]{64}$/u.test(key))
    throw held("invalid ready pull request key");
  return join(directory, `ready-pull-${key}.json`);
}

export async function readReadyPullCreation(directory, key) {
  await requirePrivateDirectory(directory, true);
  return readRecord(readyPullPath(directory, key));
}

export async function claimReadyPullCreation(directory, key, intent) {
  const path = readyPullPath(directory, key);
  await requirePrivateDirectory(directory, true);
  if (await publishOnce(directory, path, intent)) return true;
  if (digest((await readRecord(path)) ?? null) !== digest(intent))
    throw held("conflicting ready pull request intent");
  return false;
}

export async function recordCleanAutoMergeRejection(
  directory,
  operation,
  intent,
) {
  const path = deliveryArmPath(directory, operation, "arm-clean-rejection");
  await requirePrivateDirectory(directory, false);
  if (
    digest((await readDeliveryArm(directory, operation)) ?? null) !==
    digest(intent)
  )
    throw held("auto-merge rejection does not match recorded intent");
  if (!(await publishOnce(directory, path, intent)))
    throw held("auto-merge rejection is already recorded");
}

export async function readCleanAutoMergeRejection(directory, operation) {
  const path = deliveryArmPath(directory, operation, "arm-clean-rejection");
  await requirePrivateDirectory(directory, false);
  return readRecord(path);
}

export async function claimDirectSquash(directory, operation, intent) {
  const path = deliveryArmPath(directory, operation, "direct-squash");
  await requirePrivateDirectory(directory, false);
  if (
    digest(
      (await readCleanAutoMergeRejection(directory, operation)) ?? null,
    ) !== digest(intent)
  )
    throw held("direct squash requires a matching auto-merge rejection");
  return publishOnce(directory, path, intent);
}

export async function readReviewCompletionArtifact(directory, id) {
  if (!/^[a-f0-9]{64}$/u.test(id)) throw held("invalid completion id");
  await requirePrivateDirectory(directory, false);
  const path = join(directory, `completion-${id}.json`);
  const bundle = await readRecord(path);
  if (!bundle || digest(bundle) !== id)
    throw held("missing or mismatched completion artifact");
  return { bundle, evidence: `${path} sha256=${id}` };
}

function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function assignmentIdentity({
  sessionId,
  assignmentKey,
  modelRole,
  provider,
  model,
  packet,
  inputDigest,
}) {
  if (
    ![sessionId, assignmentKey, modelRole, provider, model, packet].every(
      nonempty,
    )
  )
    throw held("missing exact assignment binding");
  if (!/^[0-9a-f]{64}$/u.test(inputDigest))
    throw held("missing exact prompt digest");
  return {
    key: digest([sessionId, assignmentKey]),
    intent: digest([
      sessionId,
      assignmentKey,
      modelRole,
      provider,
      model,
      packet,
      inputDigest,
    ]),
  };
}

function validateExchange(exchange, { provider, model, inputDigest }) {
  if (
    exchange?.provider !== provider ||
    exchange.model !== model ||
    exchange.inputDigest !== inputDigest ||
    (exchange.responseModel !== undefined &&
      exchange.responseModel !== model) ||
    ![exchange.api, exchange.sessionId, exchange.text].every(nonempty)
  )
    throw held("review response lacks matching host provenance");
  const { api, sessionId, text, responseModel, responseId } = exchange;
  return {
    provider,
    model,
    inputDigest,
    api,
    sessionId,
    text,
    ...(nonempty(responseModel) && { responseModel }),
    ...(nonempty(responseId) && { responseId }),
  };
}

async function recover(intentPath, resultPath, intent) {
  const claim = await readRecord(intentPath);
  if (claim?.intent !== intent) throw held("conflicting assignment intent");
  const saved = await readRecord(resultPath);
  if (saved === undefined)
    throw held("assignment outcome unknown; do not redispatch automatically");
  if (
    saved.intent !== intent ||
    saved.digest !== digest(saved.exchange) ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(
      saved.exchange?.completedAt ?? "",
    )
  )
    throw held("conflicting assignment result");
  return saved.exchange;
}

export function reviewerExchangeDigest(exchange) {
  return digest(exchange);
}

// Recover only the existing journal entry identified by the coordinator's
// persisted correlation digest. This proves agreement, not review authority.
export async function readJournaledAssignment(
  directory,
  { sessionId, assignmentKey, exchangeDigest },
) {
  if (
    ![sessionId, assignmentKey].every(nonempty) ||
    !/^[0-9a-f]{64}$/u.test(exchangeDigest ?? "")
  )
    throw held("missing coordinator assignment correlation");
  await requirePrivateDirectory(directory, false);
  const key = digest([sessionId, assignmentKey]);
  const intentPath = join(directory, `${key}.intent.json`);
  const resultPath = join(directory, `${key}.result.json`);
  const claim = await readRecord(intentPath);
  if (!/^[0-9a-f]{64}$/u.test(claim?.intent ?? ""))
    throw held("missing dispatch intent");
  const exchange = await recover(intentPath, resultPath, claim.intent);
  if (digest(exchange) !== exchangeDigest)
    throw held("coordinator evidence does not match journaled response");
  return exchange;
}

// A private host journal, not checkpoint state or coordinator credit. Commit
// the exact dispatch intent before invoking Pi; a crash with only an intent
// is deliberately ambiguous. Replays can recover results, not launch again.
export async function runJournaledAssignment(directory, input, invoke) {
  const assignment = Object.freeze({ ...input });
  const { key, intent } = assignmentIdentity(assignment);
  await requirePrivateDirectory(directory, true);
  const intentPath = join(directory, `${key}.intent.json`);
  const resultPath = join(directory, `${key}.result.json`);
  if (!(await publishOnce(directory, intentPath, { intent }))) {
    const exchange = await recover(intentPath, resultPath, intent);
    await syncDirectory(directory);
    return {
      ...validateExchange(exchange, assignment),
      completedAt: exchange.completedAt,
    };
  }
  if ((await readRecord(resultPath)) !== undefined)
    throw held("unexpected existing assignment result");
  const exchange = {
    ...validateExchange(await invoke(assignment), assignment),
    completedAt: new Date().toISOString(),
  };
  if (
    !(await publishOnce(directory, resultPath, {
      intent,
      digest: digest(exchange),
      exchange,
    }))
  )
    throw held("unexpected existing assignment result");
  return exchange;
}
