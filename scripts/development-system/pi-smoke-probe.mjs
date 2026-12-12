// Pi only persists a new session once it has a conversation. Supply one local
// turn so the subsequent real /development-system bind can survive a restart.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

// Drive a synthetic operator request through the installed skill and actual tool.
// This deterministic fixture tests orchestration, not production model judgment.
function deliveryResponse(messages) {
  const userIndex = messages.findLastIndex(({ role }) => role === "user");
  const content = messages[userIndex]?.content;
  const prompt =
    typeof content === "string"
      ? content
      : content?.map((block) => block.text ?? "").join("\n");
  const request = /\nSynthetic delivery (start|resume) with (\/[^\n]+)$/.exec(
    prompt ?? "",
  );
  if (!request) return null;
  if (
    !prompt.includes('<skill name="delivery"') ||
    !prompt.includes("development_system_delivery") ||
    !prompt.includes("WAITING_FOR_TRUNK_CI")
  )
    throw new Error("Packaged delivery skill not loaded");
  const last = messages
    .slice(userIndex + 1)
    .findLast(({ role }) => role === "toolResult");
  let action;
  if (!last) action = request[1] === "start" ? "review" : "verify";
  else {
    const output = last.content.map(({ text }) => text).join("\n");
    if (
      /WAITING_FOR_(?:MERGE|TRUNK_CI)/u.test(output) &&
      last.details?.outcome !== "waiting"
    )
      throw new Error("Pending delivery must report waiting");
    if (
      output.includes("GitHub refused auto-merge") &&
      last.details?.outcome !== "confirmation-required"
    )
      throw new Error("Direct squash requires a new confirmation");
    if (last.isError)
      return [{ type: "text", text: `Synthetic delivery stopped: ${output}` }];
    if (
      /WAITING_FOR_(?:MERGE|TRUNK_CI)|Task (?:closure confirmed|already closed)/u.test(
        output,
      )
    )
      return [{ type: "text", text: `Synthetic delivery observed: ${output}` }];
    const next = [
      [/Risk scout recorded|Independent round submitted/u, "review"],
      [/Coordinator review complete/u, "finalize"],
      [/Terminal review recorded/u, "ready"],
      [/reviewed PR is (?:already )?ready/u, "arm"],
      [/Squash auto-merge (?:was already )?armed/u, "verify"],
      [
        /GitHub refused auto-merge because the PR is already mergeable/u,
        "squash",
      ],
      [/Verified signed landing/u, "close"],
    ].find(([pattern]) => pattern.test(output));
    if (!next) throw new Error("Unexpected synthetic delivery tool result");
    action = next[1];
  }
  return [
    {
      type: "toolCall",
      id: `synthetic-delivery-${messages.length}`,
      name: "development_system_delivery",
      arguments: { action, file: request[2] },
    },
  ];
}

function recoveryResponse(messages) {
  const index = messages.findLastIndex(({ role }) => role === "user");
  const content = messages[index]?.content;
  const prompt =
    typeof content === "string"
      ? content
      : content?.map(({ text }) => text ?? "").join("\n");
  const script = /\nSynthetic recovery step: (\/[^\s]+)$/u.exec(
    prompt ?? "",
  )?.[1];
  if (!script) return null;
  if (
    !prompt.includes('<skill name="ci-failure-follow-up"') ||
    (!prompt.includes("assert_owner") && !prompt.includes("epoch"))
  )
    throw new Error("Packaged CI recovery skill not loaded");
  const last = messages
    .slice(index + 1)
    .findLast(({ role }) => role === "toolResult");
  if (last) {
    const output = last.content.map(({ text }) => text).join("\n");
    return [
      {
        type: "text",
        text: `Synthetic recovery ${last.isError ? "failed" : "completed"}: ${output}`,
      },
    ];
  }
  if (!/^\/[a-zA-Z0-9_./-]+$/u.test(script))
    throw new Error("Invalid fixture command");
  return [
    {
      type: "toolCall",
      id: `synthetic-recovery-${messages.length}`,
      name: "bash",
      arguments: { command: script },
    },
  ];
}

export default function (pi) {
  // Consecutive informational notifications replace one another in the TUI.
  // Insert a distinct row so the next real doctor report must render anew.
  pi.registerCommand("ds-smoke-marker", {
    handler(_args, ctx) {
      ctx.ui.notify("Smoke command boundary", "warning");
    },
  });
  pi.registerProvider("ds-smoke", {
    baseUrl: "https://example.invalid",
    apiKey: "unused-test-key",
    api: "ds-smoke",
    models: [
      {
        id: "ds-smoke",
        name: "Development System smoke fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 1024,
      },
    ],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const previewRequested = context.messages.some(
        (message) =>
          message.role === "user" &&
          JSON.stringify(message.content).includes(
            "Exercise read-only setup preview",
          ),
      );
      const last = context.messages.at(-1);
      const deliveryRequested =
        last?.role === "user" &&
        JSON.stringify(last.content).includes("Exercise unbound delivery tool");
      const workflow =
        recoveryResponse(context.messages) ??
        deliveryResponse(context.messages);
      const shouldCall = workflow
        ? workflow[0].type === "toolCall"
        : deliveryRequested ||
          (previewRequested &&
            !context.messages.some((message) => message.role === "toolResult"));
      const message = {
        role: "assistant",
        provider: model.provider,
        model: model.id,
        api: model.api,
        content:
          workflow ??
          (deliveryRequested
            ? [
                {
                  type: "toolCall",
                  id: "development-system-delivery-smoke",
                  name: "development_system_delivery",
                  arguments: {
                    action: "review",
                    file: "/nonexistent-request.json",
                  },
                },
              ]
            : shouldCall
              ? [
                  {
                    type: "toolCall",
                    id: "development-system-preview-smoke",
                    name: "codemode",
                    arguments: {
                      code: `
const result = await tools.mcp__development_discipline__setup_preview({});
if (result.isError) throw new Error(JSON.stringify(result.content));
text(result.structuredContent ?? JSON.parse(result.content[0].text));`,
                    },
                  },
                ]
              : [{ type: "text", text: "Smoke session ready." }]),
        stopReason: shouldCall ? "toolUse" : "stop",
        timestamp: Date.now(),
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
}
