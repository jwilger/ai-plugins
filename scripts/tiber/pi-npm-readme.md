# Tiber for Pi

Tiber is a Git-backed task board and MCP server for coding agents. Install this
package with [Pi](https://github.com/earendil-works/pi), not as a global npm CLI:

```shell
pi install npm:pi-tiber
```

On Linux x86_64, start Pi in your repository with its built-in MCP support
enabled. The package has been verified with Pi 1.7.0 and Pi 1.8.0. It downloads
the version-matched Tiber release from GitHub, verifies its SHA-256, and connects
the `tiber` stdio server for the session.
Check it with `/mcp`. No Codex install, global `tiber` command, or persistent
MCP registration is needed. The first launch needs HTTPS access and Bash,
Git, `curl`, `tar`, `sha256sum`, and `flock`.

Installing the package does not initialize a task board. See the
[Tiber guide](https://github.com/jwilger/ai-plugins/blob/main/plugins/tiber/README.md#pi-linux-x86_64)
for initialization and troubleshooting. `pi remove npm:pi-tiber` removes the
registration on the next launch without deleting task data.
