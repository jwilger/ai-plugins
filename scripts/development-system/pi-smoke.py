#!/usr/bin/env python3
"""Smoke-test the exact Development System npm package in disposable Pi profiles."""

import argparse
import base64
import errno
import fcntl
import hashlib
import io
import json
import os
import pty
import re
import runpy
import select
import shutil
import signal
import struct
import subprocess
import tarfile
import tempfile
import termios
import time
from contextlib import ExitStack, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

ROOT = Path(__file__).resolve().parents[2]
DS = "pi-development-system"
SYNTHETIC_DS = f"{DS}@0.0.0-smoke.synthetic"
PREVIOUS_TIBER = "pi-tiber@1.6.1"
TIBER = "pi-tiber@1.7.0"
PUBLIC = "https://registry.npmjs.org"
CHECKPOINT = "smoke-task"
GATE = "causal-edit: implement smoke fixture"
SKILLS = {"checkpoint-status", "delivery", "engineering-standards", "setup", "worktrees"}
OPTIONAL_SKILLS = {"agentic-systems", "eval-case-reporting"}
ANSI = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
SHARED = runpy.run_path(str(ROOT / "scripts/tiber/pi-smoke.py"))
require, run, mcp_status = (SHARED[name] for name in ("require", "run", "mcp_status"))


def decode_smoke_json(data):
    try:
        return json.loads(data)
    except ValueError as error:
        raise RuntimeError("Invalid JSON in the smoke fixture or runtime output") from error


@contextmanager
def npm_registry(tarballs):
    """Serve only the named pins supplied as tarballs, with npm integrity metadata."""
    routes = {}
    packages = {}
    for pin, path in tarballs.items():
        name, version = pin.split("@")
        archive = path.read_bytes()
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            try:
                member = tar.extractfile("package/package.json")
            except KeyError as error:
                raise RuntimeError(f"{path}: missing npm package manifest") from error
            if member is None:
                raise RuntimeError(f"{path}: missing npm package manifest")
            with member:
                manifest = decode_smoke_json(member.read())
        require(
            (manifest.get("name"), manifest.get("version")) == (name, version),
            f"{path}: expected {pin}",
        )
        routes[f"/{pin}.tgz"] = (
            "application/octet-stream",
            archive,
        )
        integrity = (
            "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode()
        )
        packages.setdefault(name, {})[version] = (manifest, integrity)

    class Registry(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            name = self.path.removeprefix("/")
            if self.path in routes:
                content_type, body = routes[self.path]
            elif name in packages:
                versions = packages[name]
                body = json.dumps(
                    {
                        "name": name,
                        # Candidate precedes the synthetic predecessor in tarballs.
                        "dist-tags": {"latest": next(iter(versions))},
                        "versions": {
                            version: {
                                **manifest,
                                "dist": {
                                    "tarball": f"{url}/{name}@{version}.tgz",
                                    "integrity": integrity,
                                },
                            }
                            for version, (manifest, integrity) in versions.items()
                        },
                    }
                ).encode()
                content_type = "application/json"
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


def synthetic_predecessor(path):
    # This package exists only to establish an old Pi pin, not to simulate a release.
    name, version = SYNTHETIC_DS.split("@")
    manifest = json.dumps({"name": name, "version": version, "private": True}).encode()
    with tarfile.open(path, "w:gz") as tar:
        member = tarfile.TarInfo("package/package.json")
        member.size = len(manifest)
        tar.addfile(member, io.BytesIO(manifest))
    return path


class Terminal:
    """Drive real slash commands over a PTY and keep chronological TUI output."""

    def __init__(self, fd):
        self.fd = fd
        self.capture = bytearray()

    def read(self, timeout):
        if not select.select([self.fd], [], [], timeout)[0]:
            return True
        try:
            chunk = os.read(self.fd, 65536)
        except OSError as error:
            if error.errno == errno.EIO:  # Linux PTY EOF
                return False
            raise
        self.capture.extend(chunk)
        return bool(chunk)

    def output(self, offset=0):
        rendered = ANSI.sub(b"", self.capture[offset:]).decode(errors="replace")
        # Pi pads rendered rows to terminal width and may move the cursor
        # instead of emitting line feeds between them.
        return re.sub(r" {4,}", "\n", rendered)

    def expect(self, pattern, *, offset=0, timeout=30):
        deadline = time.monotonic() + timeout
        while True:
            match = re.search(pattern, self.output(offset), re.MULTILINE)
            if match:
                return match
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not self.read(remaining):
                raise RuntimeError(
                    f"Pi TUI did not show {pattern!r}:\n{self.output()[-12000:]}"
                )

    def submit(self, command, expected):
        offset = len(self.capture)
        os.write(self.fd, command.encode() + b"\r")
        return self.expect(expected, offset=offset)

    def doctor(self, expected):
        self.submit("/ds-smoke-marker", "Warning: Smoke command boundary")
        return self.submit("/development-system doctor", expected)


@contextmanager
def tui(pi, repo, env, *args):
    master, slave = pty.openpty()
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 60, 240, 0, 0))
        proc = subprocess.Popen(
            [
                pi,
                "--extension",
                ROOT / "scripts/development-system/pi-smoke-probe.mjs",
                "--model",
                "ds-smoke/ds-smoke",
                *args,
            ],
            cwd=repo,
            env=dict(env, PI_OFFLINE="1"),
            stdin=slave,
            stdout=slave,
            stderr=slave,
            start_new_session=True,
        )
    except BaseException:
        os.close(master)
        raise
    finally:
        os.close(slave)
    try:
        terminal = Terminal(master)
        yield terminal
        os.write(master, b"\x04")  # Ctrl-D with an empty editor exits Pi normally.
        deadline = time.monotonic() + 10
        while proc.poll() is None and time.monotonic() < deadline:
            if not terminal.read(0.2):
                break
        require(
            proc.wait(timeout=2) == 0, f"Pi did not exit cleanly:\n{terminal.output()}"
        )
    finally:
        try:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
        finally:
            os.close(master)


def isolated_environment(root):
    home = root / "home"
    home.mkdir()
    tmp = root / "tmp"
    tmp.mkdir()
    path = os.pathsep.join(
        directory
        for directory in os.get_exec_path()
        if Path(directory).is_absolute()
        and not any((Path(directory) / name).exists() for name in ("codex", "tiber"))
    )
    env = {
        key: os.environ[key]
        for key in ("SSL_CERT_FILE", "CURL_CA_BUNDLE", "TIBER_RELEASE_BASE_URL")
        if key in os.environ
    }
    return dict(
        env,
        PATH=path,
        HOME=str(home),
        TMPDIR=str(tmp),
        XDG_CONFIG_HOME=str(root / "config"),
        XDG_DATA_HOME=str(root / "data"),
        XDG_CACHE_HOME=str(root / "cache"),
        XDG_STATE_HOME=str(root / "state"),
        PI_CODING_AGENT_DIR=str(root / "agent"),
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL="/dev/null",
        npm_config_userconfig=str(home / ".npmrc"),
        npm_config_globalconfig="/dev/null",
        npm_config_cache=str(root / "npm-cache"),
        npm_config_ignore_scripts="true",
        npm_config_fetch_retries="0",
        TERM="xterm-256color",
        LANG="C.UTF-8",
    )


def project_config(repo, enabled):
    flag = str(enabled).lower()
    (repo / ".development-system.toml").write_text(
        "schema_version = 3\n[scopes.source]\ncategory = 'source'\ninclude = ['src/**']\n"
        f"[features]\ntiber = {flag}\nagentic_systems = {flag}\neval_case_reporting = {flag}\n"
    )


def seed_checkpoint(root, repo, env):
    request = root / "initialize.json"
    request.write_text(
        json.dumps(
            {
                "expected_generation": 0,
                "expected_predecessor": None,
                "mode": "local-only",
                "causal_edit": "implement smoke fixture",
            }
        )
    )
    run(
        ROOT / "plugins/development-system/scripts/transition-local-checkpoint.sh",
        CHECKPOINT,
        "pi-smoke-initialize",
        "initialize",
        request,
        cwd=repo,
        env=env,
    )
    # Same HEAD, another valid checkpoint. Startup must not select either one.
    run(
        ROOT / "plugins/development-system/scripts/transition-local-checkpoint.sh",
        "another-task",
        "pi-smoke-decoy",
        "initialize",
        request,
        cwd=repo,
        env=env,
    )
    return repo / ".git/development-system/checkpoints" / f"{CHECKPOINT}.latest"


def snapshot(path):
    if not path.exists():
        return None
    return {
        str(item.relative_to(path.parent)): (
            item.stat().st_mode,
            item.stat().st_mtime_ns,
            item.stat().st_ino,
            item.read_bytes() if item.is_file() else None,
        )
        for item in (path, *sorted(path.rglob("*")))
    }


def seed_tiber_board(pi, repo, env):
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
        env=env,
    )
    results = [
        event
        for event in map(json.loads, output.splitlines())
        if event.get("type") == "tool_execution_end"
    ]
    require(
        [(event["toolName"], event["isError"]) for event in results]
        == [
            ("mcp__tiber__tiber_init", False),
            ("mcp__tiber__tiber_create", False),
            ("mcp__tiber__tiber_show", False),
            ("tiber_pi_smoke", False),
        ],
        f"Tiber board fixture failed:\n{output}",
    )


def smoke(pi, repo, root, env, ds_pin, install, tiber_pin, pinned_upgrades):
    agent = Path(env["PI_CODING_AGENT_DIR"])
    agent.mkdir()
    session_env = dict(env, PI_OFFLINE="1")
    (agent / "settings.json").write_text(json.dumps({"defaultProjectTrust": "always"}))
    mcp_files = (agent / "mcp.json", repo / ".pi/mcp.json", repo / ".mcp.json")
    checkpoint = seed_checkpoint(root, repo, env)
    digest = hashlib.sha256(checkpoint.read_bytes()).hexdigest()
    checkout = rf"Checkout: {re.escape(str(repo))}"
    bound_checkpoint = (
        rf"Checkpoint {CHECKPOINT} generation 0 sha256 {digest}"
        rf"\s+Recorded next gate: {re.escape(GATE)}\s+Status only: live Git, "
        r"lineage and forge reconciliation were not performed\."
    )
    bound_status = rf"{checkout}\s+{bound_checkpoint}"

    def evidence():
        return (
            run("git", "show-ref", cwd=repo, env=env),
            run("git", "ls-remote", "origin", cwd=repo, env=env),
            snapshot(repo / ".git/development-system"),
            snapshot(repo / ".git/tiber"),
            snapshot(repo / ".tasks"),
            snapshot(repo / ".tiber.toml"),
        )

    def untouched(before):
        require(
            evidence() == before,
            "Pi changed checkpoint evidence, Git refs, or the Tiber board",
        )
        require(
            not (Path(env["HOME"]) / ".codex").exists(), "Pi wrote Codex configuration"
        )

    def skills(term, expected):
        listing = term.expect(r"\[Skills\]\s+([^\r\n]+)\n").group(1).strip()
        require(
            set(listing.split(", ")) == expected,
            f"Unexpected Pi skills: {listing!r}\n{term.output()[-8000:]}",
        )

    project_config(repo, True)
    before = evidence()
    install(ds_pin)
    delivery_surface = int(ds_pin.split("@")[1].split(".")[1]) >= 2
    installed_skills = SKILLS | {"ci-failure-follow-up"} if delivery_surface else SKILLS - {"delivery"}
    with tui(pi, repo, env) as term:
        skills(term, installed_skills | OPTIONAL_SKILLS)
        term.expect(checkout + r"\s+No checkpoint bound\.")
        term.doctor(
            r"Project configuration: configured\.\s+development-discipline:[^\r\n]*\s+"
            r"tiber: required but not registered\. Install the independent companion with "
            r"`pi install npm:pi-tiber@1\.7\.0`"
        )
        term.submit("Create the disposable smoke session.", r"Smoke session ready\.")
        if delivery_surface:
            term.submit(
                "Exercise unbound delivery tool",
                r"Bind a checkpoint and supply a valid action",
            )
            term.submit(
                "/development-system-review review /nonexistent-request.json",
                r"Bind a checkpoint and supply a valid action",
            )
        term.submit(f"/development-system bind {CHECKPOINT}", bound_status)
        if delivery_surface:
            term.submit(
                "/development-system-review review /nonexistent-request.json",
                r"Terminal review held\. Check request",
            )
            for action in ("arm", "squash", "verify", "close"):
                term.submit(
                    f"/development-system-review {action} /nonexistent-request.json",
                    r"Terminal review held\. Check request",
                )
    sessions = list((agent / "sessions").rglob("*.jsonl"))
    require(len(sessions) == 1, f"Expected one persisted Pi session, found {sessions}")
    entries = list(map(json.loads, sessions[0].read_text().splitlines()))
    require(
        [
            entry.get("data")
            for entry in entries
            if entry.get("customType") == "development-system.checkpoint-binding/v1"
        ]
        == [CHECKPOINT],
        "Pi did not persist the exact checkpoint binding",
    )
    with tui(pi, repo, env, "--session", str(sessions[0])) as term:
        term.expect(bound_status)  # Startup must restore it before any input.
        term.doctor(bound_status)
        term.submit(
            "/development-system bind missing-task",
            r"Checkpoint missing-task — HOLD \(missing_checkpoint\)",
        )
        term.doctor(r"Checkpoint missing-task — HOLD \(missing_checkpoint\)")
        # An incremental TUI render can leave the already-visible checkout row
        # on screen while redrawing the changed checkpoint and next gate.
        term.submit(f"/development-system bind {CHECKPOINT}", bound_checkpoint)
    status = mcp_status(pi, repo, session_env)
    discipline_connected = (
        r"^development-discipline: connected, [1-9]\d* tools \(codemode\)$"
    )
    require(
        re.search(discipline_connected, status, re.MULTILINE)
        and not re.search(r"^tiber:.*\([^()]+\)$", status, re.MULTILINE),
        status,
    )

    # Pi loads persistent MCP configuration at startup. Removing the file while
    # the process is running does not identify the origin of still-visible tools.
    persistent_mcp = mcp_files[0]
    native = agent / "npm/node_modules" / DS / "pi/development-discipline-mcp"
    persistent_mcp.write_text(json.dumps({"mcpServers": {"development-discipline": {
        "command": str(native),
        "args": ["--service", "plugin-advisory", "--harness", "pi"],
        "exposure": "codemode",
    }}}))
    with tui(pi, repo, env, "--no-session") as term:
        term.expect(r"Persistent configuration on disk has a matching name\.")
        deadline = time.monotonic() + 30
        while True:
            state = term.doctor(r"development-discipline: session registration present; tools (visible|not visible)\.")
            if state.group(1) == "visible":
                break
            require(time.monotonic() < deadline, term.output())
            time.sleep(0.2)
        persistent_mcp.unlink()
        term.doctor(
            r"development-discipline: session registration present; tools visible\. "
            r"Open /mcp for the effective connection\."
        )

    # Invoke setup.preview through Pi's actual codemode instead of stopping at
    # the MCP tool listing. No provider call or repository mutation is needed.
    preview_output = run(
        pi,
        "--mode",
        "json",
        "--no-session",
        "--tools",
        "codemode,mcp__development_discipline__*preview*",
        "--extension",
        ROOT / "scripts/development-system/pi-smoke-probe.mjs",
        "--model",
        "ds-smoke/ds-smoke",
        "-p",
        "Exercise read-only setup preview",
        cwd=repo,
        env=session_env,
    )
    calls = [
        event
        for event in map(decode_smoke_json, preview_output.splitlines())
        if event.get("type") == "tool_execution_end" and event.get("toolName") == "codemode"
    ]
    require(len(calls) == 1 and not calls[0]["isError"], preview_output)
    rendered = "\n".join(block["text"] for block in calls[0]["result"]["content"] if block["type"] == "text")
    preview = next(
        (decode_smoke_json(line) for line in rendered.splitlines() if line.startswith('{"')),
        {},
    )
    require(
        preview.get("project_root") == str(repo)
        and preview.get("configuration_state") == "current"
        and preview.get("proposal_required") is True
        and preview.get("requires_confirmation") is True
        and preview.get("legacy_mcp_block_removal") is False,
        rendered,
    )
    untouched(before)

    # A global installation is still available in untrusted projects, but must
    # neither expose the bundled service nor inspect their checkpoint/config.
    settings_file = agent / "settings.json"
    trusted_settings = settings_file.read_bytes()
    settings_file.write_text(
        json.dumps({**decode_smoke_json(trusted_settings), "defaultProjectTrust": "never"})
    )
    # Pi treats folders with no Pi-local resources as implicitly trusted.
    project_settings = repo / ".pi" / "settings.json"
    project_settings.parent.mkdir()
    project_settings.write_text("{}\n")
    with tui(pi, repo, env, "--no-session") as term:
        skills(term, SKILLS - {"checkpoint-status", "delivery"})
        term.doctor(
            r"Project is not trusted; diagnostics did not inspect project configuration or checkpoint state\."
        )
    status = mcp_status(pi, repo, session_env)
    require("development-discipline:" not in status, status)
    project_settings.unlink()
    project_settings.parent.rmdir()
    settings_file.write_bytes(trusted_settings)

    project_config(repo, False)
    with tui(pi, repo, env, "--no-session") as term:
        skills(term, installed_skills)
        term.doctor(r"tiber: integration disabled for this project\.")
        require("required but not registered" not in term.output(), term.output())
    untouched(before)
    require(
        not any(path.exists() for path in mcp_files),
        "Pi generated persistent MCP configuration",
    )
    print(
        "PASS: trusted skills, native MCP, doctor, missing/disabled Tiber, and explicit bind/resume",
        flush=True,
    )

    def both_connected():
        status = mcp_status(pi, repo, session_env)
        require(
            re.search(discipline_connected, status, re.MULTILINE)
            and re.search(r"^tiber: connected, [1-9]\d* tools", status, re.MULTILINE),
            status,
        )

    if tiber_pin:
        project_config(repo, True)
        install(tiber_pin)
        both_connected()
        untouched(
            before
        )  # Installing and connecting Tiber must not initialize the board.
        seed_tiber_board(pi, repo, session_env)
        require(
            run(
                "git", "ls-remote", "origin", "refs/heads/tiber", cwd=repo, env=env
            ).strip(),
            "The Tiber fixture did not publish a board",
        )
        before = evidence()
        with tui(pi, repo, env, "--session", str(sessions[0])) as term:
            term.expect(bound_status)
            # Native MCP connects asynchronously in each new process.
            deadline = time.monotonic() + 30
            while True:
                companion = term.doctor(
                    r"tiber: session registration present; tools (visible|not visible)\."
                )
                if companion.group(1) == "visible":
                    break
                require(
                    time.monotonic() < deadline,
                    f"Tiber never became available:\n{term.output()[-8000:]}",
                )
                time.sleep(0.2)
        untouched(before)
        print(
            "PASS: independently installed Tiber connected; status preserved the real board",
            flush=True,
        )
    else:
        print(
            "SKIP: installed companion and initialized board (--without-tiber)",
            flush=True,
        )

    # Preserve both absent settings and unrelated existing user/project settings.
    require(
        not any(path.exists() for path in mcp_files),
        "Pi generated persistent MCP configuration",
    )
    for path in mcp_files[:2]:
        path.parent.mkdir(exist_ok=True)
        path.write_text('{ "mcpServers": {} }\n')
    settings = [snapshot(path) for path in mcp_files]
    if pinned_upgrades:

        def installed_manifest(pin):
            name = pin.split("@")[0]
            return agent / "npm/node_modules" / name / "package.json"

        def exact_pins(*pins):
            actual = decode_smoke_json(settings_file.read_bytes()).get("packages")
            require(
                actual == [f"npm:{pin}" for pin in pins], f"Unexpected Pi pins: {actual}"
            )
            for pin in pins:
                manifest = decode_smoke_json(installed_manifest(pin).read_bytes())
                installed = f'{manifest["name"]}@{manifest["version"]}'
                require(installed == pin, f"Expected installed {pin}, got {installed}")

        def replace_pin(old_pin, new_pin, unchanged_pin, expected_pins):
            other = snapshot(installed_manifest(unchanged_pin))
            session = snapshot(sessions[0])
            config = snapshot(repo / ".development-system.toml")
            install(new_pin)
            exact_pins(*expected_pins)
            both_connected()
            with tui(pi, repo, env, "--session", str(sessions[0])) as term:
                term.expect(bound_status)
            untouched(before)
            require(snapshot(sessions[0]) == session, "Upgrade changed the bound Pi session")
            require(
                snapshot(installed_manifest(unchanged_pin)) == other,
                f"Upgrade rewrote {unchanged_pin}",
            )
            require(
                snapshot(repo / ".development-system.toml") == config
                and [snapshot(path) for path in mcp_files] == settings,
                "Upgrade changed project configuration or MCP settings",
            )
            print(
                f"PASS: replaced {old_pin} with {new_pin}; preserved {unchanged_pin}, "
                "refs, board, checkpoint, session and settings",
                flush=True,
            )

        # Reuse the live board and bound session from the install smoke. The
        # manifest-only predecessor is never loaded; there is no prior release.
        print(
            f"Seeding synthetic predecessor (not a prior release): {SYNTHETIC_DS}",
            flush=True,
        )
        install(SYNTHETIC_DS)
        exact_pins(SYNTHETIC_DS, tiber_pin)
        untouched(before)
        replace_pin(f"synthetic {SYNTHETIC_DS}", ds_pin, tiber_pin, (ds_pin, tiber_pin))
        replace_pin(tiber_pin, TIBER, ds_pin, (ds_pin, TIBER))
        tiber_pin = TIBER

    run(pi, "remove", f"npm:{ds_pin}", cwd=repo, env=env)
    status = mcp_status(pi, repo, session_env)
    require("development-discipline:" not in status, status)
    if tiber_pin:
        require("tiber: connected" in status, status)
    untouched(before)
    if tiber_pin:
        run(pi, "remove", f"npm:{tiber_pin}", cwd=repo, env=env)
        status = mcp_status(pi, repo, session_env)
        require(
            "tiber:" not in status and "development-discipline:" not in status, status
        )
    untouched(before)
    require(
        [snapshot(path) for path in mcp_files] == settings,
        "Uninstall changed MCP settings",
    )
    print(
        "PASS: uninstall removed only the expected registration(s) and preserved evidence/settings",
        flush=True,
    )


def smoke_startup(pi, repo, env):
    result = subprocess.run(
        [pi, "--mode", "rpc", "--no-session"],
        cwd=repo,
        env=env,
        input='{"id":"startup","type":"get_commands"}\n',
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    events = [json.loads(line) for line in result.stdout.splitlines() if line]
    commands = {
        command["name"]
        for event in events
        if event.get("id") == "startup" and event.get("success")
        for command in event["data"]["commands"]
    }
    require(
        {"development-system", "development-system-review"} <= commands
        and not any(event.get("type") == "extension_error" for event in events),
        "Packaged extension startup failed:\n" + result.stderr + result.stdout,
    )
    print("PASS: Pi loaded the packaged Development System commands", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--npm-tarball", type=Path, help=f"unpublished {DS} npm pack")
    source.add_argument("--public", action="store_true", help=f"verify public npm:{DS}")
    parser.add_argument("--version", default="0.1.0", help=f"exact {DS} package version")
    companion = parser.add_mutually_exclusive_group()
    companion.add_argument(
        "--tiber-tarball", type=Path, help=f"unpublished {TIBER} npm pack"
    )
    companion.add_argument(
        "--without-tiber",
        action="store_true",
        help=f"skip installed companion scenarios (default: public npm:{TIBER})",
    )
    parser.add_argument("--startup-only", action="store_true", help="check package startup over RPC")
    parser.add_argument(
        "--pinned-upgrades",
        action="store_true",
        help=(
            f"with --npm-tarball, test a synthetic {DS} predecessor "
            f"and public {PREVIOUS_TIBER} → {TIBER}"
        ),
    )
    args = parser.parse_args()
    if args.startup_only and (args.pinned_upgrades or args.tiber_tarball or args.without_tiber):
        parser.error("--startup-only cannot be combined with companion or upgrade options")
    if args.pinned_upgrades and (args.public or args.tiber_tarball or args.without_tiber):
        parser.error("--pinned-upgrades requires --npm-tarball and the public Tiber pins")
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", args.version):
        parser.error("--version must be an exact stable semver")
    ds_pin = f"{DS}@{args.version}"
    pi = shutil.which("pi")
    require(pi, "Pi must be installed on PATH")
    tarballs = {
        pin: path
        for pin, path in ((ds_pin, args.npm_tarball), (TIBER, args.tiber_tarball))
        if path
    }
    with tempfile.TemporaryDirectory(prefix="development-system-pi-smoke-") as tmp, ExitStack() as stack:
        root = Path(tmp).resolve()
        if args.pinned_upgrades:
            tarballs[SYNTHETIC_DS] = synthetic_predecessor(
                root / "synthetic-predecessor.tgz"
            )
        registry = stack.enter_context(npm_registry(tarballs)) if tarballs else PUBLIC
        env = isolated_environment(root)
        pi_version = run(pi, "--version", cwd=root, env=env).strip()
        repo = root / "repo"
        origin = root / "origin.git"
        run("git", "init", "-qb", "main", repo, cwd=root, env=env)
        run("git", "init", "-q", "--bare", origin, cwd=root, env=env)
        run("git", "remote", "add", "origin", origin, cwd=repo, env=env)
        run(
            "git",
            "-c",
            "user.name=Pi smoke",
            "-c",
            "user.email=pi-smoke@example.invalid",
            "commit",
            "-qm",
            "Fixture",
            "--allow-empty",
            cwd=repo,
            env=env,
        )
        run("git", "push", "-q", "origin", "main", cwd=repo, env=env)

        def install(pin):
            url = registry if pin in tarballs else PUBLIC
            print(f"Installing npm:{pin} from {url} on Pi {pi_version}", flush=True)
            run(
                pi,
                "install",
                f"npm:{pin}",
                cwd=repo,
                env=dict(env, npm_config_registry=url),
            )

        if args.startup_only:
            install(ds_pin)
            smoke_startup(pi, repo, env)
            return

        tiber_pin = PREVIOUS_TIBER if args.pinned_upgrades else TIBER
        smoke(
            pi,
            repo,
            root,
            dict(env, npm_config_registry=PUBLIC),
            ds_pin,
            install,
            None if args.without_tiber else tiber_pin,
            args.pinned_upgrades,
        )


if __name__ == "__main__":
    try:
        main()
    except (
        OSError,
        RuntimeError,
        ValueError,
        tarfile.TarError,
        subprocess.SubprocessError,
    ) as error:
        raise SystemExit(f"Pi Development System smoke: {error}") from error
