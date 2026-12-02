// Pi only persists a new session once it has a conversation. Supply one local
// turn so the subsequent real /development-system bind can survive a restart.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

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
      const shouldCall =
        previewRequested &&
        !context.messages.some((message) => message.role === "toolResult");
      const message = {
        role: "assistant",
        provider: model.provider,
        model: model.id,
        api: model.api,
        content: shouldCall
          ? [
              {
                type: "toolCall",
                id: "development-system-preview-smoke",
                name: "codemode",
                arguments: {
                  code: `
const entry = ALL_TOOLS.find(({name}) => /^mcp__development_discipline__.*setup_preview$/.test(name));
if (!entry) throw new Error("Preview tool not found");
const result = await tools[entry.name]({});
if (result.isError) throw new Error(JSON.stringify(result.content));
text(result.structuredContent ?? JSON.parse(result.content[0].text));`,
                },
              },
            ]
          : [{ type: "text", text: "Smoke session ready." }],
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
