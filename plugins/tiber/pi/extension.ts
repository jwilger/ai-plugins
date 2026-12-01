import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

interface PiMcpRegistry {
  registerMcpServer(
    name: string,
    config: {
      command: string;
      description: string;
      exposure: "codemode";
      env: Record<string, string>;
    },
  ): void;
}

export default function (pi: PiMcpRegistry): void {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Tiber for Pi requires Linux x86_64.");
  }

  const xdgData = process.env.XDG_DATA_HOME;
  const dataDir =
    xdgData && isAbsolute(xdgData)
      ? xdgData
      : join(homedir(), ".local", "share");

  pi.registerMcpServer("tiber", {
    command: fileURLToPath(new URL("./launch-tiber", import.meta.url)),
    description: "Git-backed task board for the current repository.",
    exposure: "codemode",
    env: { PLUGIN_DATA: join(dataDir, "pi") },
  });
}
