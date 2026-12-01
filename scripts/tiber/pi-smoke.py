#!/usr/bin/env python3
"""Exercise an exact Tiber package release using real Pi and disposable Git repos."""

import argparse
import base64
import hashlib
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

ROOT = Path(__file__).resolve().parents[2]


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def run(*args, cwd, env):
    result = subprocess.run(
        args, cwd=cwd, env=env, text=True, capture_output=True, timeout=120, check=False
    )
    if result.returncode:
        raise RuntimeError(
            f"{args[0]} failed ({result.returncode}):\n{result.stderr}\n{result.stdout}"
        )
    return result.stdout


def mcp_status(pi, repo, env):
    # Keep RPC input open until the /mcp command finishes waiting for startup.
    with subprocess.Popen(
        ["timeout", "90", pi, "--mode", "rpc", "--no-session"],
        cwd=repo,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    ) as proc:
        if proc.stdin is None or proc.stdout is None:
            raise RuntimeError("Pi RPC pipes are unavailable")
        proc.stdin.write('{"id":"mcp","type":"prompt","message":"/mcp"}\n')
        proc.stdin.flush()
        messages = []
        for line in proc.stdout:
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                messages.append(line.strip())
                continue
            if event.get("method") == "notify":
                messages.append(event["message"])
            if event.get("id") == "mcp":
                require(event["success"], event)
                break
        proc.stdin.close()
        require(
            proc.wait(timeout=10) == 0,
            "Pi RPC did not exit cleanly: " + "\n".join(messages),
        )
        return "\n".join(messages)


@contextmanager
def npm_registry(tarball, version):
    """Serve the exact candidate via npm's normal named-package install path."""
    archive = tarball.read_bytes()
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode()

    class Registry(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            if self.path == "/pi-tiber":
                package = {"name": "pi-tiber", "version": version}
                body = json.dumps(
                    {
                        "name": "pi-tiber",
                        "dist-tags": {"latest": version},
                        "versions": {
                            version: {
                                **package,
                                "dist": {
                                    "tarball": f"{url}/package.tgz",
                                    "integrity": integrity,
                                },
                            }
                        },
                    }
                ).encode()
                content_type = "application/json"
            elif self.path == "/package.tgz":
                body = archive
                content_type = "application/octet-stream"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Registry) as server:
        url = f"http://127.0.0.1:{server.server_port}"
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield url
        finally:
            server.shutdown()
            thread.join()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", nargs="?", help="Pi package source")
    parser.add_argument("--npm-tarball", type=Path, help="Test an unpublished npm pack")
    args = parser.parse_args()
    if args.npm_tarball and args.source:
        parser.error("choose either a Pi source or --npm-tarball")
    if args.npm_tarball:
        try:
            with tarfile.open(args.npm_tarball, "r:gz") as archive:
                manifest = archive.extractfile("package/package.json")
                if manifest is None:
                    raise RuntimeError("Missing npm package manifest")
                package = json.load(manifest)
        except (OSError, ValueError, KeyError, tarfile.TarError) as error:
            raise RuntimeError("Could not read the npm package manifest") from error
        require(package["name"] == "pi-tiber", "Expected a pi-tiber tarball")
        version = package["version"]
        with npm_registry(args.npm_tarball, version) as url:
            smoke(f"npm:pi-tiber@{version}", version, url)
    else:
        try:
            version = json.loads((ROOT / "plugins/tiber/plugin.json").read_text())[
                "version"
            ]
        except (OSError, ValueError, KeyError) as error:
            raise RuntimeError("Could not read the Tiber plugin version") from error
        source = args.source or f"git:github.com/jwilger/ai-plugins@tiber-v{version}"
        smoke(source, version)


def smoke(source, version, registry=None):
    pi = shutil.which("pi")
    require(pi, "Pi must be installed on PATH")
    # Exclude existing Codex/Tiber commands while retaining normal OS utilities.
    path = os.pathsep.join(
        directory
        for directory in os.get_exec_path()
        if Path(directory).is_absolute()
        and not any((Path(directory) / name).exists() for name in ("codex", "tiber"))
    )
    with tempfile.TemporaryDirectory(prefix="tiber-pi-smoke-") as tmp:
        root = Path(tmp)
        repo = root / "repo"
        agent = root / "agent"
        data = root / "data"
        home = root / "home"
        home.mkdir()
        # Opt-in fixture transport and CA overrides are useful before publication.
        env = {
            k: os.environ[k]
            for k in ("SSL_CERT_FILE", "CURL_CA_BUNDLE", "TIBER_RELEASE_BASE_URL")
            if k in os.environ
        }
        env.update(
            PATH=path,
            HOME=str(home),
            XDG_DATA_HOME=str(data),
            PI_CODING_AGENT_DIR=str(agent),
            GIT_CONFIG_NOSYSTEM="1",
            GIT_CONFIG_GLOBAL="/dev/null",
        )
        if registry:
            env.update(
                npm_config_registry=registry,
                npm_config_globalconfig="/dev/null",
                npm_config_userconfig=str(home / ".npmrc"),
            )
        require(
            not shutil.which("codex", path=path)
            and not shutil.which("tiber", path=path),
            "PATH is not isolated",
        )
        print(
            f"Pi {run(pi, '--version', cwd=root, env=env).strip()}; source {source}",
            flush=True,
        )
        run("git", "init", "-q", "-b", "main", repo, cwd=root, env=env)
        run("git", "init", "-q", "--bare", root / "origin.git", cwd=root, env=env)
        run("git", "config", "user.name", "Tiber Pi Smoke", cwd=repo, env=env)
        run(
            "git", "config", "user.email", "tiber-pi@example.invalid", cwd=repo, env=env
        )
        run("git", "remote", "add", "origin", root / "origin.git", cwd=repo, env=env)
        run("git", "commit", "-qm", "Fixture", "--allow-empty", cwd=repo, env=env)
        run("git", "push", "-q", "origin", "main", cwd=repo, env=env)
        refs = run("git", "show-ref", cwd=repo, env=env)
        run(pi, "install", source, cwd=repo, env=env)
        status = mcp_status(pi, repo, env)
        require("tiber: connected" in status, status)
        require(
            run("git", "show-ref", cwd=repo, env=env) == refs,
            "startup changed Git refs",
        )
        require(not (agent / "mcp.json").exists(), "startup created MCP configuration")
        require(not (home / ".codex").exists(), "startup created Codex configuration")
        binary = data / f"pi/ai-plugins/tiber/{version}/linux-x86_64/tiber"
        identity = binary_identity(binary)
        print(
            "Clean Pi startup connected without modifying repository refs", flush=True
        )

        unavailable = dict(env, TIBER_RELEASE_BASE_URL="https://127.0.0.1:1")
        status = mcp_status(pi, repo, unavailable)
        require("tiber: connected" in status, status)
        require(binary_identity(binary) == identity, "warm startup replaced the binary")
        output = run(
            pi,
            "--mode",
            "json",
            "--no-session",
            "--extension",
            ROOT / "scripts/tiber/pi-smoke-probe.mjs",
            "--model",
            "tiber-smoke/tiber-smoke",
            "-p",
            "Run the fixture",
            cwd=repo,
            env=unavailable,
        )
        results = [
            event
            for event in map(json.loads, output.splitlines())
            if event.get("type") == "tool_execution_end"
        ]
        require(
            [(item["toolName"], item["isError"]) for item in results]
            == [
                ("mcp__tiber__tiber_init", False),
                ("mcp__tiber__tiber_create", False),
                ("mcp__tiber__tiber_show", False),
                ("tiber_pi_smoke", False),
            ],
            json.dumps(results),
        )
        print(
            "Warm launch reused the binary; Pi initialized Tiber, created and read back a task",
            flush=True,
        )

        mcp_file = agent / "mcp.json"
        user_config = '{"mcpServers":{}}\n'
        mcp_file.write_text(user_config)
        before_remove = run(
            "git", "ls-remote", "origin", "refs/heads/tiber", cwd=repo, env=env
        )
        require(before_remove.strip(), "MCP operations did not publish the Tiber ref")
        run(pi, "remove", source, cwd=repo, env=env)
        status = mcp_status(pi, repo, env)
        require("tiber:" not in status, status)
        require(
            mcp_file.read_text() == user_config, "uninstall changed user MCP config"
        )
        require(
            before_remove
            == run("git", "ls-remote", "origin", "refs/heads/tiber", cwd=repo, env=env),
            "uninstall changed published task data",
        )
        print(
            "Uninstall removed registration without touching user MCP config or task data",
            flush=True,
        )

        failing = dict(unavailable, XDG_DATA_HOME=str(root / "unavailable-data"))
        run(pi, "install", source, cwd=repo, env=failing)
        status = mcp_status(pi, repo, failing)
        require(
            "tiber.release_download_failed" in status
            and "tiber.binary_repair_failed" in status,
            status,
        )
        require(
            not Path(failing["XDG_DATA_HOME"], binary.relative_to(data)).exists(),
            "failure published a binary",
        )
        print("Pi exposes actionable binary download failure diagnostics", flush=True)


def binary_identity(binary):
    try:
        stat = binary.stat()
        return (
            stat.st_ino,
            stat.st_mtime_ns,
            hashlib.sha256(binary.read_bytes()).hexdigest(),
        )
    except OSError as error:
        raise RuntimeError(
            f"Could not read the provisioned Tiber binary: {binary}"
        ) from error


if __name__ == "__main__":
    main()
