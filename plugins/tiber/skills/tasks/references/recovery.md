# Transport and publication

- For `tiber.ssh_authentication_failed` or a CLI that works while MCP reports a
  public-key authentication failure, check the current agent and shared Codex
  forwarding first. Installed portable MCP startup bootstraps a stable shared
  dispatcher automatically; activate a new bootstrap with a full Codex restart.
  Subsequent Tiber upgrades resolve the selected enabled installed launcher
  automatically even after old caches disappear, without installer reruns.
  Existing 1.1.x registrations need one migration using the marketplace installer
  or trusted current installed `scripts/configure-codex-mcp.py --apply`; a deleted
  old command cannot bootstrap itself. If the captured trusted Codex executable
  disappears, rebootstrap with the current trusted Codex. Then fully restart
  Codex from the current agent shell. Direct user-owned transports need `env_vars =
["SSH_AUTH_SOCK"]`; portable `mcp.json` cannot express it and `env` placeholders
  are literal. Preserve unmanaged registrations and unrelated environment rules.
  Do not save socket paths, copy keys, discover sockets, or broaden sandbox access
  to repair missing credentials. Socket rotation requires a new Codex process;
  HTTPS/unsigned repositories may leave the agent unset. See the plugin README.
- `tiber.codex_sandbox_setup` and `tiber codex-sandbox --dry-run` display
  read-only guidance. Codex shell command approvals and shell network
  allowlists do not change Tiber MCP access. Use a specific approval only if
  the harness actually presents it for the needed operation.
- For `tiber.publication_failed`, use the reported phase and cause to diagnose
  the Git failure. A failed remote confirmation may follow a successful push.
  Resolve the reported cause and call `tiber.sync` to reconcile the saved
  candidate. Reissue a staged change only if sync reports that the candidate
  was discarded. If the error says the requested change was not staged, retry
  it after sync resolves the earlier transaction. For an unknown cause,
  treat publication as unresolved, without assuming an approval problem.
- For `tiber.signing_failed`, check signing configuration and the agent
  available to the running Tiber process when using SSH. Fully restart Codex
  if the running process inherited a stale agent environment. Retry the
  structured change once signing works.
