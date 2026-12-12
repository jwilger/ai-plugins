import { spawn } from "node:child_process";

const maxOutput = 4 * 1024 * 1024;

function held(reason) {
  throw new Error(`Pi reviewer held: ${reason}`);
}

async function* records(stdout) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = Buffer.alloc(0);
  let total = 0;
  for await (const chunk of stdout) {
    total += chunk.length;
    if (total > maxOutput) held("oversized RPC stream");
    pending = Buffer.concat([pending, chunk]);
    let end;
    while ((end = pending.indexOf(10)) !== -1) {
      let event;
      try {
        event = JSON.parse(decoder.decode(pending.subarray(0, end)));
      } catch {
        held("malformed RPC stream");
      }
      if (!event || typeof event.type !== "string")
        held("malformed RPC record");
      pending = pending.subarray(end + 1);
      yield event;
    }
  }
  if (pending.length) held("incomplete RPC stream");
}

function isExactModel(selected, { provider, model }) {
  return (
    selected?.provider === provider &&
    selected?.id === model &&
    typeof selected?.api === "string" &&
    selected.api.length > 0
  );
}

function isFreshState(data, route, api) {
  return (
    isExactModel(data?.model, route) &&
    data.model.api === api &&
    data.isStreaming === false &&
    data.isCompacting === false &&
    data.autoCompactionEnabled === false &&
    data.messageCount === 0 &&
    data.pendingMessageCount === 0 &&
    typeof data.sessionId === "string" &&
    data.sessionId.length > 0
  );
}

async function configure(stream, send, route) {
  send({
    id: "select",
    type: "set_model",
    provider: route.provider,
    modelId: route.model,
  });
  let selection = (await stream.next()).value;
  // Pi can reset thinking effort before acknowledging an exact model switch.
  // Do not tolerate conversation activity or any other setup events.
  if (selection?.type === "thinking_level_changed")
    selection = (await stream.next()).value;
  if (
    selection?.type !== "response" ||
    selection.id !== "select" ||
    selection.command !== "set_model" ||
    selection.success !== true ||
    !isExactModel(selection.data, route)
  )
    held("exact reviewer model is not available");
  send({ id: "state", type: "get_state" });
  const state = (await stream.next()).value;
  if (
    state?.type !== "response" ||
    state.id !== "state" ||
    state.command !== "get_state" ||
    state.success !== true
  )
    held("reviewer state unavailable");
  const data = state.data;
  if (!isFreshState(data, route, selection.data.api))
    held("reviewer session is not fresh or its route changed");
  return {
    sessionId: data.sessionId,
    api: data.model.api,
    modelName: data.model.name,
  };
}

async function receive(stream, send, input, shutdown) {
  const events = [];
  let acknowledged = false;
  let settled = false;
  send({ id: "review", type: "prompt", message: input });
  for await (const event of stream) {
    if (settled && (event.type !== "response" || acknowledged))
      held("unexpected RPC traffic after settlement");
    if (event.type === "response") {
      if (
        acknowledged ||
        event.id !== "review" ||
        event.command !== "prompt" ||
        event.success !== true ||
        event.data?.disposition !== "started"
      )
        held("review prompt was not started");
      acknowledged = true;
    } else {
      events.push(event);
      settled = event.type === "agent_settled";
    }
    if (settled && acknowledged) shutdown();
  }
  if (!settled || !acknowledged)
    held("review did not settle after an acknowledged prompt");
  return events;
}

// The entry point is trusted software. The process group bounds normal child
// lifecycles; it is not a filesystem or network sandbox.
export async function exchangeReviewerRpc(
  cli,
  args,
  { cwd, env, signal, timeout, route, input },
) {
  if (signal?.aborted) held("reviewer cancelled");
  const process = spawn(cli, args, {
    cwd,
    env,
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = new Promise((resolve) => {
    process.once("error", () => resolve(false));
    process.once("close", (code) => resolve(code === 0));
  });
  // EPIPE is handled by eventual EOF/exit in the protocol reader.
  process.stdin.on("error", () => {});
  function stop() {
    if (!process.pid) return;
    try {
      globalThis.process.kill(-process.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") process.kill("SIGKILL");
    }
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeout);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  try {
    const stream = records(process.stdout);
    const send = (record) => process.stdin.write(`${JSON.stringify(record)}\n`);
    const state = await configure(stream, send, route);
    const events = await receive(stream, send, input, () =>
      process.stdin.end(),
    );
    if (!(await exited) || signal?.aborted)
      held("child did not exit successfully within its limits");
    return { ...state, events };
  } catch (error) {
    if (signal?.aborted) held("reviewer cancelled");
    if (timedOut) held("child did not exit successfully within its limits");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    stop();
    // On an early protocol hold the iterator may be suspended at a yielded
    // record. Release both pipe handles so the child close can be observed.
    process.stdin.destroy();
    process.stdout.destroy();
    await exited;
  }
}
