import {
  type ExtensionContext,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  CHECKPOINT_ID,
  checkpointStatus,
  describeCheckpoint,
  describeServer,
  native,
  projectFeatures,
  resource,
} from "./status.ts";
import {
  isReviewAction,
  reviewActions,
  terminalReviewCommand,
} from "./terminal-review-command.ts";

const bindingType = "development-system.checkpoint-binding/v1";

function binding(ctx: ExtensionContext): string | undefined {
  const entry = ctx.sessionManager
    .getBranch()
    .findLast(
      (candidate) =>
        candidate.type === "custom" && candidate.customType === bindingType,
    );
  if (entry?.type !== "custom") return undefined;
  const data: unknown = entry.data;
  return typeof data === "string" && CHECKPOINT_ID.test(data)
    ? data
    : undefined;
}

const extension: ExtensionFactory = (pi) => {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Experimental Development System requires Linux x86_64.");
  }
  if (
    typeof pi.getMcpServers !== "function" ||
    typeof pi.registerMcpServer !== "function" ||
    typeof pi.unregisterMcpServer !== "function"
  ) {
    throw new Error(
      "Experimental Development System requires Pi with built-in MCP extension APIs.",
    );
  }

  pi.on("resources_discover", async (_event, ctx) => {
    const { features } = await projectFeatures(pi, ctx);
    const skills = ["engineering-standards", "worktrees", "setup"];
    if (features.agentic_systems) skills.push("agentic-systems");
    if (features.eval_case_reporting) skills.push("eval-case-reporting");
    const skillPaths = skills.map((name) =>
      resource(`../skills/${name}/SKILL.md`),
    );
    if (ctx.isProjectTrusted())
      skillPaths.push(
        resource("./checkpoint-status/SKILL.md"),
        resource("../skills/delivery/SKILL.md"),
        resource(
          "../components/development-discipline/skills/ci-failure-follow-up/SKILL.md",
        ),
      );
    return { skillPaths };
  });

  async function report(ctx: ExtensionContext) {
    const [status, project] = await Promise.all([
      checkpointStatus(pi, ctx, binding(ctx)),
      projectFeatures(pi, ctx),
    ]);
    const lines = [
      "Experimental Development System",
      describeCheckpoint(status),
    ];
    if (!ctx.isProjectTrusted()) {
      lines.push(
        "Project is not trusted; diagnostics did not inspect project configuration or checkpoint state.",
      );
      return lines.join("\n");
    }
    lines.push(`Project configuration: ${project.configuration}.`);
    if (project.configuration === "invalid")
      lines.push(
        "Fix .development-system.toml through the setup skill before relying on feature settings.",
      );
    lines.push(describeServer(pi, ctx, "development-discipline"));
    if (project.configuration === "configured") {
      lines.push(
        project.features.tiber
          ? describeServer(pi, ctx, "tiber")
          : "tiber: integration disabled for this project.",
      );
    }
    return lines.join("\n");
  }

  pi.on("session_start", async (_event, ctx) => {
    const name = "development-discipline";
    const registered = pi
      .getMcpServers()
      .some((record) => record.name === name);
    if (ctx.isProjectTrusted() && !registered) {
      pi.registerMcpServer(name, {
        command: native,
        args: ["--service", "plugin-advisory", "--harness", "pi"],
        description:
          "Development System repository inspection and confirmed setup for Pi.",
        exposure: "codemode",
      });
    } else if (!ctx.isProjectTrusted() && registered) {
      pi.unregisterMcpServer(name);
    }
    if (ctx.hasUI) ctx.ui.notify(await report(ctx), "info");
  });

  let activeReview: AbortController | undefined;
  pi.on("session_shutdown", async (event, ctx) => {
    activeReview?.abort();
    if (event.reason !== "quit" || !ctx.isProjectTrusted()) return;
    // Release only this process's claims. A later create retries interruptions.
    await pi.exec("env", [`WORKTREE_OWNER_PID=${process.pid}`, native, "--worktree", "shutdown"], {
      cwd: ctx.cwd, timeout: 5000,
    }).catch(() => undefined);
  });

  async function operate(
    ctx: ExtensionContext,
    action: string | undefined,
    file: string | undefined,
    fromTool = false,
    signal?: AbortSignal,
  ) {
    const id = binding(ctx);
    if (!isReviewAction(action) || !file?.startsWith("/") || !id)
      return {
        ok: false,
        outcome: "held",
        message:
          "Bind a checkpoint and supply a valid action and absolute operator request path.",
      };
    if (activeReview)
      return {
        ok: false,
        outcome: "held",
        message:
          "A terminal review operation is already running in this session.",
      };
    const controller = new AbortController();
    activeReview = controller;
    try {
      return await terminalReviewCommand(ctx, {
        action,
        file,
        id,
        fromTool,
        signal: signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal,
        stillBound: () => binding(ctx) === id,
      });
    } finally {
      activeReview = undefined;
    }
  }

  pi.registerTool({
    name: "development_system_delivery",
    label: "Development System delivery",
    description:
      "Run one guarded delivery action for the operator-bound checkpoint using the operator-provided private request file. An interactive confirmation is still required. Follow the delivery skill; stop on a hold or declined confirmation.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: reviewActions },
        file: {
          type: "string",
          description:
            "Absolute path to the operator's private request file. Do not create or change that file.",
        },
      },
      required: ["action", "file"],
      additionalProperties: false,
    },
    async execute(_id, params: unknown, signal, _update, ctx) {
      const fields = params as { action?: unknown; file?: unknown } | null;
      const action =
        typeof fields?.action === "string" ? fields.action : undefined;
      const file = typeof fields?.file === "string" ? fields.file : undefined;
      const result = await operate(ctx, action, file, true, signal);
      return {
        content: [{ type: "text", text: result.message }],
        details: { action, ok: result.ok, outcome: result.outcome },
        isError: !result.ok,
      };
    },
  });

  pi.registerCommand("development-system-review", {
    description: `Review or deliver a bound checkpoint (${reviewActions.join(" | ")} <absolute-request-file>)`,
    handler: async (args, ctx) => {
      const match = /^(\S+)\s+(\/[^\r\n]+)$/u.exec(args.trim());
      const result = await operate(ctx, match?.[1], match?.[2]);
      ctx.ui.notify(result.message, result.ok ? "info" : "warning");
    },
  });

  pi.registerCommand("development-system", {
    description:
      "Experimental diagnostics or explicit checkpoint binding (doctor | bind <id> | unbind)",
    handler: async (args, ctx) => {
      const [command, id, extra] = args.trim().split(/\s+/u);
      if (activeReview && (command === "bind" || command === "unbind")) {
        ctx.ui.notify(
          "Checkpoint binding cannot change during terminal review.",
          "warning",
        );
        return;
      }
      if (command === "bind" && id && !extra && CHECKPOINT_ID.test(id)) {
        pi.appendEntry(bindingType, id);
        if (
          !ctx.sessionManager.getSessionFile() ||
          !ctx.sessionManager
            .getEntries()
            .some(
              (entry) =>
                entry.type === "message" &&
                (entry.message.role === "user" ||
                  entry.message.role === "assistant"),
            )
        ) {
          ctx.ui.notify(
            "Binding is in this session. Pi only saves it once a persistent session has a conversation; a bind-only or --no-session run cannot be resumed.",
            "warning",
          );
        }
      } else if (command === "unbind" && !id) {
        pi.appendEntry(bindingType, null);
      } else if ((command !== "doctor" && command !== "") || id) {
        ctx.ui.notify(
          "Usage: /development-system doctor | bind <checkpoint-id> | unbind",
          "warning",
        );
        return;
      }
      ctx.ui.notify(await report(ctx), "info");
    },
  });
};

export default extension;
