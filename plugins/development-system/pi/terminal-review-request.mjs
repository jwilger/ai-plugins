import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";

const maxBytes = 64 * 1024;
const held = (reason) => new Error(`Pi terminal review held: ${reason}`);
const credentialNames = new Map([
  ["openai", "OPENAI_API_KEY"],
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["google", "GEMINI_API_KEY"],
]);
const safeText = (value, max) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
const safeBaseBranch = (value) =>
  typeof value === "string" &&
  /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,254}$/u.test(value) &&
  !value.startsWith("refs/") &&
  !value.includes("..") &&
  !value.includes("//") &&
  !value.endsWith("/");
const shape = (value, keys) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

function requireRunPolicy(list) {
  if (
    !Array.isArray(list) ||
    !list.length ||
    list.length > 30 ||
    list.some(
      (run) =>
        !shape(run, ["event", "workflowId"]) ||
        !["push", "pull_request"].includes(run.event) ||
        !Number.isSafeInteger(run.workflowId) ||
        run.workflowId <= 0,
    )
  )
    throw held("invalid required workflow policy");
  if (
    new Set(list.map(({ event, workflowId }) => `${event}:${workflowId}`))
      .size !== list.length
  )
    throw held("duplicate required workflows");
}

function requireIntent(intent) {
  if (
    !shape(intent, [
      "userRequest",
      "acceptanceCriteria",
      "verificationPaths",
    ]) ||
    !safeText(intent.userRequest, 8192) ||
    !Array.isArray(intent.acceptanceCriteria) ||
    intent.acceptanceCriteria.length === 0 ||
    intent.acceptanceCriteria.some((item) => !safeText(item, 2048)) ||
    !Array.isArray(intent.verificationPaths) ||
    intent.verificationPaths.length === 0 ||
    intent.verificationPaths.some((item) => !safeText(item, 1024))
  )
    throw held("invalid review intent or verification scope");
}

function requireRoutes(list) {
  if (!Array.isArray(list) || !list.length || list.length > 24)
    throw held("missing exact reviewer routes");
  const routes = new Map();
  for (const route of list) {
    if (
      !shape(route, ["role", "provider", "model"]) ||
      !/^[a-zA-Z0-9_.:-]{1,100}$/u.test(route.role) ||
      routes.has(route.role) ||
      !credentialNames.has(route.provider) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,159}$/u.test(route.model)
    )
      throw held("invalid or duplicate exact reviewer route");
    routes.set(route.role, { provider: route.provider, model: route.model });
  }
  return routes;
}

function eligibleReviewerPolicy(raw) {
  if (raw === undefined) return undefined;
  if (
    !Array.isArray(raw) ||
    !raw.length ||
    raw.length > 100 ||
    raw.some(
      (id) => typeof id !== "string" || !/^[A-Za-z0-9_+=:/-]{1,200}$/u.test(id),
    ) ||
    new Set(raw).size !== raw.length
  )
    throw held("invalid eligible GitHub reviewer IDs");
  return new Set(raw);
}

function mainWorkflowPolicy(list) {
  if (list === undefined) return undefined;
  if (
    !Array.isArray(list) ||
    list.length === 0 ||
    list.length > 30 ||
    list.some((id) => !Number.isSafeInteger(id) || id < 1) ||
    new Set(list).size !== list.length
  )
    throw held("invalid required main workflow IDs");
  return list;
}

function requirePullMetadata(raw) {
  const ready = raw.readyPull;
  if (
    ready !== undefined &&
    (!shape(ready, ["branch", "title", "body"]) ||
      !safeBaseBranch(ready.branch) ||
      ready.branch === raw.baseRef ||
      !safeText(ready.title, 256) ||
      typeof ready.body !== "string" ||
      ready.body.length > 16384)
  )
    throw held("invalid ready pull request metadata");
  const repair = raw.repair;
  if (
    repair !== undefined &&
    (ready !== undefined ||
      !shape(repair, [
        "branch",
        "oldHead",
        "checks",
        ...(Object.hasOwn(repair, "recovery") ? ["recovery"] : []),
      ]) ||
      !safeBaseBranch(repair.branch) ||
      repair.branch === raw.baseRef ||
      typeof repair.oldHead !== "string" ||
      !/^[a-f0-9]{40}$/u.test(repair.oldHead) ||
      repair.oldHead === raw.candidate)
  )
    throw held("invalid linked repair identity");
  if (repair) requireRepairBindings(repair.checks);
  if (
    repair &&
    Object.hasOwn(repair, "recovery") &&
    (!shape(repair.recovery, ["incidentId", "epoch"]) ||
      typeof repair.recovery.incidentId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/u.test(repair.recovery.incidentId) ||
      !Number.isSafeInteger(repair.recovery.epoch) ||
      repair.recovery.epoch < 1)
  )
    throw held("invalid CI recovery owner epoch");
}

function requireRepairBindings(checks) {
  if (
    !Array.isArray(checks) ||
    !checks.length ||
    checks.length > 100 ||
    checks.some(
      (entry) =>
        !shape(entry, ["event", "workflowId", "context", "appId"]) ||
        !["push", "pull_request"].includes(entry.event) ||
        !Number.isSafeInteger(entry.workflowId) ||
        entry.workflowId < 1 ||
        !safeText(entry.context, 256) ||
        !Number.isSafeInteger(entry.appId) ||
        entry.appId < 1,
    )
  )
    throw held("invalid repair workflow to check bindings");
}

function parseRequest(raw, id) {
  if (
    !shape(raw, [
      "checkpointId",
      "generation",
      "candidate",
      "origin",
      "baseRef",
      "requiredRuns",
      "intent",
      "routes",
      ...(Object.hasOwn(raw ?? {}, "readyPull") ? ["readyPull"] : []),
      ...(Object.hasOwn(raw ?? {}, "repair") ? ["repair"] : []),
      ...(Object.hasOwn(raw ?? {}, "eligibleReviewerIds")
        ? ["eligibleReviewerIds"]
        : []),
      ...(Object.hasOwn(raw ?? {}, "requiredMainWorkflows")
        ? ["requiredMainWorkflows"]
        : []),
    ]) ||
    !/^\d{8}-[a-z0-9]{4}$/u.test(id) ||
    raw.checkpointId !== id ||
    !Number.isSafeInteger(raw.generation) ||
    raw.generation < 1 ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(raw.candidate) ||
    !/^[\w.-]+\/[\w.-]+$/u.test(raw.origin) ||
    !safeBaseBranch(raw.baseRef)
  )
    throw held("invalid request or checkpoint binding");
  requirePullMetadata(raw);
  requireRunPolicy(raw.requiredRuns);
  requireIntent(raw.intent);
  return requireRoutes(raw.routes);
}

async function readPrivateFile(file) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid() ||
      info.mode & 0o077 ||
      info.size > maxBytes
    )
      throw held("request must be a bounded private regular file");
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) throw held("request changed during read");
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, bytesRead),
      ),
    );
  } finally {
    await handle.close();
  }
}

export async function readTerminalReviewRequest({ file, checkout, id }) {
  const canonical = await realpath(checkout);
  if (
    !isAbsolute(file) ||
    !relative(canonical, file).startsWith("../") ||
    (await realpath(file)) !== file
  )
    throw held(
      "request must be an absolute, non-symlink path outside the checkout",
    );
  const raw = await readPrivateFile(file);
  const routes = parseRequest(raw, id);
  return {
    input: {
      checkout: canonical,
      id,
      origin: raw.origin,
      baseRef: raw.baseRef,
      expectedRef:
        raw.readyPull || raw.repair
          ? `refs/heads/${(raw.readyPull ?? raw.repair).branch}`
          : undefined,
      requiredRuns: raw.requiredRuns,
      repairChecks: raw.repair?.checks,
      eligibleReviewerIds: eligibleReviewerPolicy(raw.eligibleReviewerIds),
      requiredMainWorkflows: mainWorkflowPolicy(raw.requiredMainWorkflows),
    },
    expected: { candidate: raw.candidate, generation: raw.generation },
    intent: raw.intent,
    oldHead: raw.repair?.oldHead,
    recovery: raw.repair?.recovery,
    title: raw.readyPull?.title,
    body: raw.readyPull?.body,
    journal: join(dirname(file), "development-system-review-journal"),
    routes,
  };
}

export function terminalReviewCredentials(routes, env) {
  return new Map(
    [...routes].map(([role, route]) => {
      const credential = env[credentialNames.get(route.provider)];
      if (!safeText(credential, 16_384))
        throw held("explicit provider API credential unavailable");
      return [role, { ...route, credential }];
    }),
  );
}
