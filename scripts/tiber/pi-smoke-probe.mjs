// Test-only provider: runs one deterministic call through Pi without credentials.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export default function (pi) {
  pi.registerTool({
    name: "tiber_pi_smoke",
    label: "Tiber Pi smoke test",
    description:
      "Exercise discovered Tiber tools in a disposable test repository.",
    parameters: Type.Object({}),
    reachesTools: () => ["mcp__tiber"],
    async execute(_id, _args, _signal, _update, ctx) {
      const init = "mcp__tiber__tiber_init";
      const create = "mcp__tiber__tiber_create";
      const show = "mcp__tiber__tiber_show";
      const discovered = pi.getAllTools().map(({ name }) => name);
      if (![init, create, show].every((tool) => discovered.includes(tool))) {
        throw new Error(
          "Tiber init, create and show tools were not discovered",
        );
      }
      const initialized = await ctx.executeTool(init, {});
      if (initialized.isError)
        throw new Error(JSON.stringify(initialized.result.content));
      const title = "Created by Pi smoke test";
      const created = await ctx.executeTool(create, { title });
      if (created.isError)
        throw new Error(JSON.stringify(created.result.content));
      const read = await ctx.executeTool(show, {
        ref: "created-by-pi-smoke-test",
      });
      if (
        read.isError ||
        !read.result.content.some(
          (block) => block.type === "text" && block.text.includes(title),
        )
      ) {
        throw new Error(JSON.stringify(read.result.content));
      }
      return {
        content: [
          {
            type: "text",
            text: "Tiber initialized; task created and read back through Pi",
          },
        ],
      };
    },
  });

  let first = true;
  pi.registerProvider("tiber-smoke", {
    baseUrl: "https://example.invalid",
    apiKey: "unused-test-key",
    api: "tiber-smoke",
    models: [
      {
        id: "tiber-smoke",
        name: "Tiber smoke fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 1024,
      },
    ],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const reason = first ? "toolUse" : "stop";
      const message = {
        role: "assistant",
        provider: model.provider,
        model: model.id,
        api: model.api,
        content: first
          ? [
              {
                type: "toolCall",
                id: "smoke",
                name: "tiber_pi_smoke",
                arguments: {},
              },
            ]
          : [{ type: "text", text: "Smoke test calls finished" }],
        stopReason: reason,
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
      first = false;
      stream.push({ type: "start", partial: { ...message, content: [] } });
      stream.push({ type: "done", reason, message });
      stream.end();
      return stream;
    },
  });
}
