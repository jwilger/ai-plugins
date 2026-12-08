import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { checkoutEnvironment } from "./terminal-review-preflight.mjs";

const protocolVersion = "2024-11-05";
const requestLimit = 256 * 1024;
const responseLimit = 8 * 1024 * 1024;
const reviewTools = new Set([
  "final_review.assess_risk",
  "final_review.plan",
  "final_review.resume_latest",
  "final_review.pending_assignments",
  "final_review.advance",
  "final_review.yield_report",
  "final_review.evidence",
]);

function held(reason) {
  throw new Error(`Review coordinator held: ${reason}`);
}

async function* readResponses(stdout) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts = [];
  let bytes = 0;
  for await (const chunk of stdout) {
    let from = 0;
    while (from < chunk.length) {
      const lf = chunk.indexOf(10, from);
      const end = lf === -1 ? chunk.length : lf;
      const part = chunk.subarray(from, end);
      bytes += part.length;
      if (bytes > responseLimit) held("oversized response");
      parts.push(part);
      from = end + 1;
      if (lf === -1) break;
      let response;
      try {
        response = JSON.parse(decoder.decode(Buffer.concat(parts, bytes)));
      } catch {
        held("malformed response");
      }
      parts = [];
      bytes = 0;
      yield response;
    }
  }
  if (bytes !== 0) held("incomplete response");
}

function createChannel(child, stop, timeout) {
  const responses = readResponses(child.stdout);
  let nextId = 0;
  let pending = false;
  let failed = false;
  const send = (message) => {
    const line = `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
    if (Buffer.byteLength(line) > requestLimit) held("oversized request");
    child.stdin.write(line);
  };
  return {
    notify: (method) => send({ method }),
    isPending: () => pending,
    async request(method, params) {
      if (pending || failed) held("connection is busy or failed");
      pending = true;
      const id = ++nextId;
      const timer = setTimeout(stop, timeout);
      try {
        send({ id, method, params });
        const { value } = await responses.next();
        if (
          value?.id !== id ||
          value.jsonrpc !== "2.0" ||
          Object.hasOwn(value, "result") === Object.hasOwn(value, "error")
        )
          held("unexpected response or lost connection");
        return value;
      } catch {
        failed = true;
        held("request outcome unknown; reconcile before retry");
      } finally {
        clearTimeout(timer);
        pending = false;
      }
    },
  };
}

function resultValue(result) {
  if (result?.isError === true) held("tool reported an error");
  if (
    result?.structuredContent &&
    typeof result.structuredContent === "object" &&
    !Array.isArray(result.structuredContent)
  )
    return result.structuredContent;
  const [item, ...others] = Array.isArray(result?.content)
    ? result.content
    : [];
  if (item?.type !== "text" || typeof item.text !== "string" || others.length)
    held("unexpected tool result");
  let value;
  try {
    value = JSON.parse(item.text);
  } catch {
    held("tool result is not JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    held("invalid tool result");
  return value;
}

const exactReferenceTools = new Set([
  "final_review.pending_assignments",
  "final_review.yield_report",
  "final_review.evidence",
]);

function belongsToSession(name, args, session) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  if (
    Object.keys(args).some(
      (key) =>
        key === "state" || key === "config_path" || key.includes("model_role"),
    )
  )
    return false;
  if (
    args.project_root !== undefined &&
    args.project_root !== session.project_root
  )
    return false;
  const usesReference =
    exactReferenceTools.has(name) || name === "final_review.advance";
  if (usesReference !== Object.hasOwn(args, "state_ref")) return false;
  const address = usesReference ? args.state_ref : args;
  return (
    address?.project_root === session.project_root &&
    address.session_id === session.session_id &&
    address.work_item_id ===
      (name === "final_review.assess_risk" ? undefined : session.work_item_id)
  );
}

function verifyResponseBinding(name, args, value) {
  if (name === "final_review.assess_risk") return value;
  const expected = args.state_ref ?? args;
  const ref = value.state_ref;
  if (
    !ref ||
    typeof ref.state_fingerprint !== "string" ||
    !ref.state_fingerprint ||
    typeof expected.session_id !== "string" ||
    ref.project_root !== expected.project_root ||
    ref.session_id !== expected.session_id ||
    ref.work_item_id !== expected.work_item_id ||
    (exactReferenceTools.has(name) &&
      ref.state_fingerprint !== expected.state_fingerprint)
  )
    held("response is not bound to the requested review session");
  return value;
}

async function attest(channel, checkout) {
  const handshake = await channel.request("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "development-system-production-review", version: "1" },
  });
  if (
    handshake.result?.protocolVersion !== protocolVersion ||
    handshake.result?.serverInfo?.name !== "development-discipline" ||
    handshake.result?.capabilities?.experimental?.[
      "codex/sandbox-state-meta"
    ] !== undefined
  )
    held("incompatible Pi advisory coordinator");
  channel.notify("notifications/initialized");
  const { result, error } = await channel.request("tools/call", {
    name: "workspace-reader.status",
    arguments: { project_root: checkout },
  });
  if (error) held("protocol attestation unavailable");
  const status = resultValue(result);
  const policy = status.final_review_protocol;
  if (
    status.configuration !== "configured" ||
    status.authority !== "advisory" ||
    !Number.isSafeInteger(policy?.contract_version) ||
    policy.contract_version < 3 ||
    policy.minimum_clean_iterations !== 1 ||
    policy.scoped_coverage !== true ||
    policy.explicit_policy_migration !== true ||
    policy.durable_pending_assignment_recovery !== true
  )
    held("configuration or final review protocol is incompatible");
  return policy;
}

async function runAttested(channel, session, signal, run) {
  const policy = Object.freeze(await attest(channel, session.project_root));
  let open = true;
  try {
    const value = await run({
      policy,
      async call(name, args) {
        if (
          !open ||
          signal?.aborted ||
          !reviewTools.has(name) ||
          !belongsToSession(name, args, session)
        )
          held("tool or project is outside the attested review connection");
        const { result, error } = await channel.request("tools/call", {
          name,
          arguments: args,
        });
        // Only this exact read-only response means an addressed session is
        // absent. No transport, authorization, or write error permits a new plan.
        if (
          name === "final_review.resume_latest" &&
          error?.code === -32602 &&
          error.message ===
            "review_session_not_found=true recovery=restart_final_review_or_abandon_stale_state"
        )
          return null;
        if (
          name === "final_review.evidence" &&
          error?.code === -32602 &&
          error.message === "review_evidence_candidate_tree_mismatch=true"
        )
          held("persisted review scope does not match this candidate");
        // A rejected tool response does not prove that a write failed.
        if (error) held("tool rejected review request; reconcile before retry");
        return verifyResponseBinding(name, args, resultValue(result));
      },
    });
    if (channel.isPending())
      held("callback ended with a request in flight; reconcile before retry");
    return value;
  } finally {
    open = false;
  }
}

function checkLaunch({ checkout, native, signal, timeout }) {
  if (
    typeof native !== "string" ||
    !isAbsolute(native) ||
    typeof checkout !== "string" ||
    !isAbsolute(checkout) ||
    !Number.isSafeInteger(timeout) ||
    timeout < 1 ||
    timeout > 120_000 ||
    signal?.aborted
  )
    held("invalid or cancelled launch");
}

// Only the shared coordinator owns review decisions. This transport does not
// convert its advisory ledger into checkpoint credit or authorize forge writes.
export async function withTerminalReviewCoordinator(
  { checkout, native, session, signal, timeout = 30_000 },
  run,
) {
  checkLaunch({ checkout, native, signal, timeout });
  if (
    session?.project_root !== checkout ||
    typeof session.session_id !== "string" ||
    !/^[a-zA-Z0-9._:-]{1,128}$/u.test(session.session_id) ||
    typeof session.work_item_id !== "string" ||
    !/^\d{8}-[a-z0-9]{4}$/u.test(session.work_item_id)
  )
    held("missing exact review session and work item binding");
  const address = Object.freeze({ ...session });
  const env = await checkoutEnvironment(checkout, signal);
  if (signal?.aborted) held("launch cancelled");
  const child = spawn(
    native,
    ["--service", "plugin-advisory", "--harness", "pi"],
    {
      cwd: checkout,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const exited = new Promise((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  child.stdin.on("error", () => {});
  const stop = () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") child.kill("SIGKILL");
    }
  };
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  try {
    const channel = createChannel(child, stop, timeout);
    const value = await runAttested(channel, address, signal, run);
    child.stdin.end();
    const timer = setTimeout(stop, timeout);
    try {
      if (!(await exited) || signal?.aborted)
        held("coordinator did not exit cleanly");
    } finally {
      clearTimeout(timer);
    }
    return value;
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
    await exited;
  }
}
