import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const resource = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url));
export const native = resource("./development-discipline-mcp");
export const CHECKPOINT_ID = /^[A-Za-z0-9._-]+$/u;

interface Features {
  tiber: boolean;
  agentic_systems: boolean;
  eval_case_reporting: boolean;
  event_modeling: boolean;
}

const disabled: Features = {
  tiber: false,
  agentic_systems: false,
  eval_case_reporting: false,
  event_modeling: false,
};

type Project = {
  configuration: "absent" | "invalid" | "configured" | "unavailable";
  features: Features;
};

const unavailable: Project = {
  configuration: "unavailable",
  features: disabled,
};

async function readJson(
  pi: ExtensionAPI,
  cwd: string,
  command: string,
  args: string[],
) {
  try {
    const result = await pi.exec(command, args, {
      cwd,
      timeout: 2_000,
      maxBuffer: 64 * 1024,
    });
    return result.code === 0 ? JSON.parse(result.stdout) : null;
  } catch {
    return null;
  }
}

export async function projectFeatures(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<Project> {
  if (!ctx.isProjectTrusted()) return unavailable;
  const doc = await readJson(pi, ctx.cwd, native, ["--project-features"]);
  if (doc?.configuration === "absent" || doc?.configuration === "invalid") {
    return { configuration: doc.configuration, features: disabled };
  }
  if (doc?.configuration !== "configured") return unavailable;
  return {
    configuration: "configured",
    features: {
      tiber: doc.features?.tiber === true,
      agentic_systems: doc.features?.agentic_systems === true,
      eval_case_reporting: doc.features?.eval_case_reporting === true,
      event_modeling: doc.features?.event_modeling === true,
    },
  };
}

export interface Status {
  status: "unbound" | "hold" | "recorded";
  checkout: string;
  checkpoint_id: string | null;
  generation: number | null;
  record_sha256: string | null;
  next_action: string | null;
  reason: string | null;
}

export async function checkpointStatus(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  id?: string,
): Promise<Status | null> {
  if (!ctx.isProjectTrusted()) return null;
  const args = ["checkpoint-status", "--project", ctx.cwd];
  if (id !== undefined) args.push("--checkpoint-id", id);
  return readJson(pi, ctx.cwd, resource("../bin/development-system"), args);
}

function plain(value: string): string {
  // User-provided repository paths and record contents are not terminal markup.
  return value.replace(
    /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function describeCheckpoint(status: Status | null): string {
  if (status === null)
    return "Checkout/checkpoint unavailable (trusted Git checkout and the shared CLI are required).";
  const checkout = `Checkout: ${plain(status.checkout)}`;
  if (status.status === "unbound") {
    return `${checkout}\nNo checkpoint bound. Use /development-system bind <checkpoint-id> with the exact ID from your handoff.`;
  }
  const identity = `Checkpoint ${status.checkpoint_id}${status.generation === null ? "" : ` generation ${status.generation} sha256 ${status.record_sha256}`}`;
  const recorded =
    status.next_action === null
      ? ""
      : `\nRecorded next gate: ${plain(status.next_action)}`;
  const hold = status.status === "hold" ? ` — HOLD (${status.reason})` : "";
  return `${checkout}\n${identity}${hold}${recorded}\nStatus only: live Git, lineage and forge reconciliation were not performed. This does not authorize the gate.`;
}

function isPersistentName(path: string, name: string): boolean {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const metadata = fstatSync(fd);
      if (!metadata.isFile() || metadata.size > 1024 * 1024) return false;
      const { size } = metadata;
      const bytes = Buffer.alloc(size + 1);
      let used = 0;
      while (used < bytes.length) {
        const count = readSync(fd, bytes, used, bytes.length - used, null);
        if (count === 0) break;
        used += count;
      }
      if (used !== size) return false;
      const doc = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, used),
        ),
      );
      return Object.keys(doc?.mcpServers ?? {}).some(
        (candidate) => normalize(candidate) === normalize(name),
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    // Pi's /mcp panel is the authority on configured overrides and errors.
    return false;
  }
}

const normalize = (name: string) => name.replaceAll("-", "_");

export function describeServer(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  name: string,
): string {
  const persistent =
    isPersistentName(join(getAgentDir(), "mcp.json"), name) ||
    (ctx.isProjectTrusted() &&
      isPersistentName(join(ctx.cwd, ".pi", "mcp.json"), name));
  const registered = pi
    .getMcpServers()
    .some((record) => normalize(record.name) === normalize(name));
  const available = pi
    .getAllTools()
    .some(
      (tool) =>
        tool.exposure !== "hidden" &&
        tool.name.startsWith(`mcp__${normalize(name)}__`),
    );
  if (registered || available || persistent)
    return `${name}: ${registered ? "session registration present" : "no session registration"}; ${available ? "tools visible" : "tools not visible"}.${persistent ? " Persistent configuration on disk has a matching name." : ""} Open /mcp for the effective connection.`;
  return name === "tiber"
    ? "tiber: required but not registered. Install the independent companion with `pi install npm:pi-tiber@1.7.0` and restart Pi, or explicitly disable the integration in project setup."
    : "development-discipline: not registered. Reinstall this pinned package and open /mcp.";
}
