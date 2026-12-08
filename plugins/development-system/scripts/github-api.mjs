import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Return raw transport results only. Callers interpret API errors and never
// surface raw CLI output or use a transport failure as negative evidence.
export function requestGitHubApi(
  { checkout, signal },
  method,
  args,
  maxBuffer = 8 * 1024 * 1024,
) {
  return execute(
    "gh",
    ["api", "--hostname", "github.com", "--method", method, ...args],
    {
      cwd: checkout,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer,
      signal,
    },
  );
}
