#!/usr/bin/env python3
"""Exercise the exact npm package against a signed, wholly synthetic linked PR."""

import argparse
import json
import os
import runpy
import shlex
import shutil
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SMOKE = runpy.run_path(str(HERE / "pi-smoke.py"))
FIXTURE = runpy.run_path(str(HERE / "pi-linked-fixture.py"))


def confirm(term, command, title, result):
    term.submit(command, title)
    offset = len(term.capture)
    os.write(term.fd, b"\r")
    observed = term.expect(
        f"{result}|Warning: [^\\n]+(?:held|hold:)[^\\n]*",
        offset=offset,
        timeout=50,
    )
    if observed[0].startswith("Warning:"):
        raise RuntimeError(term.output(offset))


def exercise(
    root,
    tarball,
    version,
    tiber,
    pi_package,
    *,
    unlinked=False,
    repair=False,
    retry=False,
    causal=False,
    auto_merge=False,
    readiness_race=False,
):
    pi = shutil.which("pi")
    SMOKE["require"](pi, "Pi must be on PATH")
    fixture = FIXTURE["seed_linked_review"](
        root,
        tiber,
        SMOKE["isolated_environment"](root),
        unlinked=unlinked,
        repair=repair,
        retry=retry,
        causal=causal,
    )
    forge = FIXTURE["seed_forge_readback"](fixture)
    if auto_merge:
        state = FIXTURE["checkpoint_json"](forge["state"])
        forge["state"].write_text(json.dumps({**state, "pending_forge_check": True}))
    if readiness_race:
        state = FIXTURE["checkpoint_json"](forge["state"])
        candidate = fixture["candidate"]
        raced = fixture["run"](
            "git",
            "commit-tree",
            "-S",
            f"{candidate}^{{tree}}",
            "-p",
            candidate,
            "-m",
            "Synthetic concurrent replacement",
        )
        forge["state"].write_text(json.dumps({**state, "readiness_race": raced}))
    repo, env = fixture["repo"], fixture["env"]
    agent = Path(env["PI_CODING_AGENT_DIR"])
    agent.mkdir()
    (agent / "settings.json").write_text('{"defaultProjectTrust":"always"}')
    request = root / "operator.json"
    request.write_text(
        json.dumps(
            {
                "checkpointId": fixture["task"],
                "generation": fixture["generation"],
                "candidate": fixture["candidate"],
                "origin": forge["origin"],
                "baseRef": forge["baseRef"],
                "requiredRuns": forge["requiredRuns"],
                **(
                    {
                        "readyPull": {
                            "branch": FIXTURE["BRANCH"],
                            "title": "Synthetic ready fixture",
                            "body": "Synthetic review evidence",
                        }
                    }
                    if unlinked
                    else {}
                ),
                **(
                    {
                        "repair": {
                            "branch": FIXTURE["BRANCH"],
                            "oldHead": fixture["old_head"],
                            "checks": forge["repairChecks"],
                        }
                    }
                    if repair
                    else {}
                ),
                "requiredMainWorkflows": [FIXTURE["MAIN_WORKFLOW"]],
                "eligibleReviewerIds": [FIXTURE["APPROVER"]],
                "intent": {
                    "userRequest": "Review the synthetic candidate.",
                    "acceptanceCriteria": [
                        "Source includes the reviewed implementation."
                    ],
                    "verificationPaths": ["source.txt"],
                },
                "routes": [
                    {"role": role, "provider": "openai", "model": FIXTURE["MODEL"]}
                    for role in (
                        "strong-reviewer",
                        "substantive-worker",
                        "ordinary-review",
                    )
                ],
            }
        )
    )
    request.chmod(0o600)
    pin = f"pi-development-system@{version}"
    with SMOKE["npm_registry"]({pin: tarball}) as registry:
        SMOKE["run"](
            pi,
            "install",
            f"npm:{pin}",
            cwd=repo,
            env={**env, "npm_config_registry": registry},
        )
    if retry:
        hold_root = root / "hold-probe"
        hold_root.mkdir()
        with FIXTURE["reviewer_endpoint"](hold_root, pi_package) as (overlay, calls):
            exercise_ci_retry(pi, fixture, {**env, **overlay}, forge["state"], request)
            assert not calls, "The active hold must prohibit reviewer dispatch"
    initial = fixture["checkpoint"].read_bytes()
    if causal:
        exercise_causal_repair(pi, fixture, forge["state"], request, initial)
        return
    if repair:
        exercise_repair(pi, fixture, forge["state"], request, initial)
        return
    with FIXTURE["reviewer_endpoint"](root, pi_package) as (overlay, calls):
        try:
            with SMOKE["tui"](pi, repo, {**env, **overlay}) as term:
                term.expect("No checkpoint bound")
                term.submit(
                    "Create the disposable smoke session.", "Smoke session ready"
                )
                term.submit(
                    f"/development-system bind {fixture['task']}",
                    f"Checkpoint {fixture['task']} generation {fixture['generation']}",
                )
                if not unlinked:
                    assert_superseded_review_does_not_finalize(
                        term, fixture, request, initial
                    )
                    if readiness_race:
                        exercise_readiness_race(term, fixture, forge["state"], request)
                    else:
                        start_linked_delivery(term, request, auto_merge=auto_merge)
                else:
                    review_unlinked(term, fixture, forge["state"], request, initial)
            if not unlinked and not readiness_race:
                resume_linked_delivery(
                    pi,
                    fixture,
                    {**env, **overlay},
                    forge["state"],
                    request,
                    auto_merge=auto_merge,
                )
            if unlinked:
                with SMOKE["tui"](pi, repo, {**env, **overlay}) as term:
                    term.expect("No checkpoint bound")
                    term.submit(
                        "Create the disposable smoke session.", "Smoke session ready"
                    )
                    term.submit(
                        f"/development-system bind {fixture['task']}",
                        f"Checkpoint {fixture['task']} generation {fixture['generation']}",
                    )
                    before = board_head(fixture)
                    open_ready(term, fixture, forge["state"], request)
                    assert board_head(fixture) == before, (
                        "Reopening changed the Tiber board"
                    )
        except (RuntimeError, TimeoutError):
            print(f"Synthetic reviewer observations: {calls!r}", flush=True)
            raise
        assert len(calls) == 2 and all(isinstance(call, dict) for call in calls), calls
    if unlinked:
        assert fixture["checkpoint"].read_bytes() == initial
        print(
            "PASS: packaged Pi opened and linked one synthetic ready PR across restart"
        )
        return
    record = FIXTURE["checkpoint_record"](fixture["checkpoint"].read_bytes())
    assert (
        record["next_action"] == "complete"
        and record["generation"] == fixture["generation"] + 1
    ), record
    if readiness_race:
        print(
            "PASS: packaged Pi stopped after the readiness head race; only readiness was requested"
        )
    else:
        print("PASS: packaged Pi reviewed and delivered the existing synthetic PR")


def exercise_ci_retry(pi, fixture, pi_env, forge_state, request):
    """Use existing Tiber and checkpoint tools; never edit durable state directly."""
    run_id = FIXTURE["RUN_IDS"][-1]
    retry_id = f"{run_id}/attempts/2"
    url = f"{FIXTURE['FORGE']}/actions/runs/{run_id}"
    sha = fixture["candidate"]
    env = {**fixture["env"], "TIBER_CLAIM_SESSION": "synthetic-ci-owner"}

    def recover(action, *args):
        output = SMOKE["run"](
            fixture["tiber"],
            "ci-recovery",
            action,
            *args,
            cwd=fixture["repo"],
            env=env,
        )
        try:
            return json.loads(output)
        except ValueError as error:
            raise AssertionError(
                f"Invalid synthetic CI recovery {action} result"
            ) from error

    claim = recover(
        "claim",
        "--run-id",
        run_id,
        "--run-url",
        url,
        "--failed-sha",
        sha,
        "--workflow",
        "Synthetic PR CI",
        "--ref",
        f"refs/heads/{FIXTURE['BRANCH']}",
    )
    owner = ("--incident-id", claim["incident_id"], "--epoch", str(claim["epoch"]))
    recover("assert-owner", *owner)
    recover(
        "diagnose",
        *owner,
        "--job",
        "tests",
        "--step",
        "Run tests",
        "--log-evidence",
        "Synthetic runner lost connection before running tests",
        "--cause",
        "Runner lost connection with unchanged source",
        "--classification",
        "transient",
    )
    recover(
        "choose-action",
        *owner,
        "--kind",
        "rerun",
        "--description",
        "Retry the exact unchanged candidate",
    )
    recover("assert-owner", *owner)
    transition = fixture["transition"]
    fields = {**fixture["evidence"], "provider": "github", "commit_oid": sha}
    transition(
        "ci-retry-diagnosis",
        **fields,
        run_id=run_id,
        classification="transient",
        rationale="Synthetic runner disconnected before executing the test",
    )
    run_api = f"repos/{FIXTURE['SLUG']}/actions/runs/{run_id}"
    gh = ("gh", "api", "--hostname", "github.com", "--method")

    def read_run():
        output = fixture["run"](*gh, "GET", "--", run_api)
        try:
            return json.loads(output)
        except ValueError as error:
            raise AssertionError("Invalid synthetic GitHub run readback") from error

    pi_recovery_step(
        pi,
        fixture,
        pi_env,
        request.parent,
        "request-rerun",
        [
            (fixture["tiber"], "ci-recovery", "assert-owner", *owner),
            (*gh, "POST", "--", f"{run_api}/rerun"),
        ],
    )
    state = FIXTURE["checkpoint_json"](forge_state)
    assert state["retry_ci"] == "running" and state["retry_requests"] == 1, state
    observed = read_run()
    assert (observed["head_sha"], observed["run_attempt"], observed["status"]) == (
        sha,
        2,
        "in_progress",
    )
    transition("ci-register", **fields, run_id=retry_id, status="running")
    recover(
        "record-replacement",
        *owner,
        "--run-id",
        retry_id,
        "--run-url",
        f"{url}/attempts/2",
        "--sha",
        sha,
        "--status",
        "running",
    )
    forge_state.write_text(json.dumps({**state, "retry_ci": "success"}))
    observed = read_run()
    assert (
        observed["head_sha"],
        observed["run_attempt"],
        observed["status"],
        observed["conclusion"],
    ) == (sha, 2, "completed", "success")
    transition("ci-observe", **fields, run_id=retry_id, status="success")
    record = FIXTURE["checkpoint_record"](fixture["checkpoint"].read_bytes())
    assert record["next_action"] == "terminal-review", record
    fixture["generation"] = record["generation"]
    config = FIXTURE["checkpoint_json"](request)
    request.write_text(json.dumps({**config, "generation": record["generation"]}))

    # A new Pi process reads both authorities: the canonical success exists,
    # but the still-active incident must block the first review dispatch.
    before = board_head(fixture)
    hold_agent = request.parent / "hold-probe" / "agent"
    hold_agent.mkdir()
    hold_env = {**pi_env, "PI_CODING_AGENT_DIR": str(hold_agent)}
    install = Path(pi_env["PI_CODING_AGENT_DIR"])
    (hold_agent / "npm").symlink_to(install / "npm", target_is_directory=True)
    # Use the same locally installed package and configuration without sharing
    # the production delivery smoke's session entries.
    (hold_agent / "settings.json").write_bytes((install / "settings.json").read_bytes())
    with SMOKE["tui"](pi, fixture["repo"], hold_env) as term:
        term.expect("No checkpoint bound")
        term.submit(
            f"/development-system bind {fixture['task']}",
            f"Checkpoint {fixture['task']} generation {record['generation']}",
        )
        term.submit(
            f"/development-system-review review {request}",
            "Run independent terminal review",
        )
        offset = len(term.capture)
        os.write(term.fd, b"\r")
        term.expect("held Tiber task", offset=offset, timeout=50)
    assert board_head(fixture) == before
    recover(
        "resolve",
        "--incident-id",
        claim["incident_id"],
        "--replacement-run-id",
        retry_id,
        "--replacement-run-url",
        f"{url}/attempts/2",
        "--sha",
        sha,
        "--terminal-status",
        "success",
    )
    assert board_head(fixture) != before
    print(
        "Packaged Pi refused recorded retry success during the active Tiber incident."
    )


def pi_recovery_step(pi, fixture, env, root, label, commands):
    script = root / f"synthetic-recovery-{label}"
    script.write_text(
        "#!/bin/sh\nset -eu\n"
        + "\n".join(shlex.join(map(str, command)) for command in commands)
        + "\n"
    )
    script.chmod(0o700)
    with SMOKE["tui"](
        pi,
        fixture["repo"],
        {**env, "TIBER_CLAIM_SESSION": "synthetic-ci-owner"},
        "--no-session",
    ) as term:
        term.expect("No checkpoint bound")
        term.submit(
            f"/skill:ci-failure-follow-up Synthetic recovery step: {script}",
            "Synthetic recovery completed:",
        )


def review_unlinked(term, fixture, forge_state, request, initial):
    review = f"/development-system-review pre-open-review {request}"
    title = "Run independent pre-open review"
    completed = "Independent pre-open review complete"
    confirm(term, review, title, "Risk scout recorded")
    confirm(term, review, title, f"Independent round submitted|{completed}")
    if completed not in term.output():
        confirm(term, review, title, completed)
    assert fixture["checkpoint"].read_bytes() == initial
    open_ready(term, fixture, forge_state, request)


def assert_superseded_review_does_not_finalize(term, fixture, request, initial):
    board = board_head(fixture)
    term.submit(
        f"/development-system-review finalize {request}", "Finalize terminal review"
    )
    offset = len(term.capture)
    os.write(term.fd, b"\r")
    term.expect("coordinator has not completed this review", offset=offset, timeout=50)
    assert fixture["checkpoint"].read_bytes() == initial
    assert board_head(fixture) == board


def exercise_causal_repair(pi, fixture, forge_state, request, initial):
    tiber, repo = fixture["tiber"], fixture["repo"]
    env = {**fixture["env"], "TIBER_CLAIM_SESSION": "synthetic-causal-owner"}
    run_id = FIXTURE["RUN_IDS"][-1]
    ref = f"refs/heads/{FIXTURE['BRANCH']}"
    old = fixture["old_head"]

    def run(*args):
        return SMOKE["run"](*args, cwd=repo, env=env).strip()

    def recover(action, *args):
        return run(tiber, "ci-recovery", action, *args)

    claimed = recover(
        "claim",
        "--run-id",
        run_id,
        "--run-url",
        f"{FIXTURE['FORGE']}/actions/runs/{run_id}",
        "--failed-sha",
        old,
        "--workflow",
        "Synthetic PR CI",
        "--ref",
        ref,
    )
    try:
        claim = json.loads(claimed)
    except ValueError as error:
        raise AssertionError("Invalid synthetic incident claim") from error
    owner = ("--incident-id", claim["incident_id"], "--epoch", str(claim["epoch"]))
    recover(
        "diagnose",
        *owner,
        "--job",
        "fixture",
        "--step",
        "test",
        "--log-evidence",
        "Baseline does not contain the implementation",
        "--cause",
        "Missing implementation",
        "--classification",
        "caused",
    )
    recover(
        "choose-action",
        *owner,
        "--kind",
        "repair",
        "--description",
        "Supply the verified implementation",
    )
    board = board_head(fixture)
    forge_state.write_text(json.dumps({"phase": "ready", "writes": []}))
    config = FIXTURE["checkpoint_json"](request)
    operation = f"/development-system-review ci-recovery-push {request}"
    title = "Push the signed causal CI repair as incident owner"
    hook = repo / ".git/hooks/pre-push"
    hook.write_text("#!/bin/sh\necho push >> .git/repair-hook.log\n")
    hook.chmod(0o700)
    for epoch, label, expected in (
        (
            claim["epoch"] + 1,
            env["TIBER_CLAIM_SESSION"],
            "Git or Tiber readback unavailable",
        ),
        (claim["epoch"], "synthetic-wrong-owner", "Git or Tiber readback unavailable"),
        (
            claim["epoch"],
            env["TIBER_CLAIM_SESSION"],
            f"Signed replacement {fixture['candidate']} verified",
        ),
    ):
        config["repair"]["recovery"] = {
            "incidentId": claim["incident_id"],
            "epoch": epoch,
        }
        request.write_text(json.dumps(config))
        with SMOKE["tui"](pi, repo, {**env, "TIBER_CLAIM_SESSION": label}) as term:
            term.expect("No checkpoint bound")
            term.submit(
                f"/development-system bind {fixture['task']}",
                f"Checkpoint {fixture['task']} generation {fixture['generation']}",
            )
            if expected.startswith("Signed"):
                confirm(term, operation, title, expected)
            else:
                term.submit(operation, title)
                offset = len(term.capture)
                os.write(term.fd, b"\r")
                term.expect(expected, offset=offset, timeout=50)
        head = run("git", "--git-dir", fixture["bare"], "rev-parse", ref)
        assert head == (fixture["candidate"] if expected.startswith("Signed") else old)
    assert (repo / ".git/repair-hook.log").read_text() == "push\n"
    assert fixture["checkpoint"].read_bytes() == initial
    assert board_head(fixture) == board, "Recovery push must leave the incident held"
    candidate = fixture["candidate"]
    transition = fixture["transition"]
    transition("push-readback", remote="origin", ref=ref)
    replacement_id = "50312"
    url = f"{FIXTURE['FORGE']}/actions/runs/{replacement_id}"
    run_api = f"repos/{FIXTURE['SLUG']}/actions/runs/{replacement_id}"
    fields = {**fixture["evidence"], "provider": "github", "commit_oid": candidate}
    state = FIXTURE["checkpoint_json"](forge_state)
    for complete in (False, True):
        forge_state.write_text(
            json.dumps(
                {
                    **state,
                    "replacement": {
                        "id": replacement_id,
                        "sha": candidate,
                        "complete": complete,
                    },
                }
            )
        )
        try:
            observed = json.loads(
                run(
                    "gh",
                    "api",
                    "--hostname",
                    "github.com",
                    "--method",
                    "GET",
                    "--",
                    run_api,
                )
            )
        except ValueError as error:
            raise AssertionError("Invalid synthetic replacement CI readback") from error
        assert observed["head_sha"] == candidate and observed["run_attempt"] == 1
        if complete:
            assert (observed["status"], observed["conclusion"]) == (
                "completed",
                "success",
            )
            transition("ci-observe", **fields, run_id=replacement_id, status="success")
        else:
            assert observed["status"] == "in_progress"
            transition("ci-register", **fields, run_id=replacement_id, status="running")
            recover(
                "record-replacement",
                *owner,
                "--run-id",
                replacement_id,
                "--run-url",
                url,
                "--sha",
                candidate,
                "--status",
                "running",
            )
    recover(
        "resolve",
        "--incident-id",
        claim["incident_id"],
        "--replacement-run-id",
        replacement_id,
        "--replacement-run-url",
        url,
        "--sha",
        candidate,
        "--terminal-status",
        "success",
    )
    assert "resolved" in recover("status")
    assert (
        FIXTURE["checkpoint_record"](fixture["checkpoint"].read_bytes())["next_action"]
        == "terminal-review"
    )
    print(
        "PASS: packaged Pi fenced a signed causal repair by owner and epoch; exact replacement CI released the shared hold"
    )


def exercise_repair(pi, fixture, forge_state, request, initial):
    repo, env = fixture["repo"], fixture["env"]
    ref = f"refs/heads/{FIXTURE['BRANCH']}"

    def remote_head():
        return SMOKE["run"](
            "git", "--git-dir", fixture["bare"], "rev-parse", ref, cwd=repo, env=env
        ).strip()

    board = board_head(fixture)
    assert remote_head() == fixture["old_head"]
    hook_dir = repo / ".git/hooks"
    hook = hook_dir / "pre-push"
    hook.write_text("#!/bin/sh\necho push >> .git/repair-hook.log\n")
    hook.chmod(0o700)
    command = f"/development-system-review repair-push {request}"
    title = "Push the signed replacement to the linked PR"
    for state, expected, blocks_push in (
        (
            {"phase": "armed"},
            "pull request is not the task's open pull request with auto-merge off",
            True,
        ),
        (
            {"phase": "ready", "unrelated_repair_check": True},
            "required workflow is not enforced by the specified check and app",
            True,
        ),
        (
            {"phase": "ready"},
            f"Signed replacement {fixture['candidate']} verified",
            False,
        ),
        ({"phase": "ready"}, "old remote head changed", False),
    ):
        forge_state.write_text(json.dumps({**state, "writes": []}))
        with SMOKE["tui"](pi, repo, env) as term:
            term.expect("No checkpoint bound")
            term.submit(
                f"/development-system bind {fixture['task']}",
                f"Checkpoint {fixture['task']} generation {fixture['generation']}",
            )
            if expected.startswith("Signed"):
                confirm(term, command, title, expected)
            else:
                term.submit(command, title)
                offset = len(term.capture)
                os.write(term.fd, b"\r")
                term.expect(expected, offset=offset, timeout=50)
        if blocks_push:
            assert remote_head() == fixture["old_head"]
            assert not (repo / ".git/repair-hook.log").exists()
    assert remote_head() == fixture["candidate"]
    assert (repo / ".git/repair-hook.log").read_text() == "push\n"
    assert fixture["checkpoint"].read_bytes() == initial
    assert board_head(fixture) == board
    assert FIXTURE["checkpoint_json"](forge_state) == {"phase": "ready", "writes": []}
    print("Packaged Pi protected repair push and fresh-process refusal passed.")


def board_head(fixture):
    return SMOKE["run"](
        "git",
        "--git-dir",
        fixture["bare"],
        "rev-parse",
        "refs/heads/tiber",
        cwd=fixture["repo"],
        env=fixture["env"],
    ).strip()


def open_ready(term, fixture, forge_state, request):
    confirm(
        term,
        f"/development-system-review open {request}",
        "Open a ready PR and link the task",
        "Ready PR .* is linked",
    )
    state = FIXTURE["checkpoint_json"](forge_state)
    assert state == {"phase": "ready", "writes": ["create-ready"]}, state
    shown = SMOKE["run"](
        fixture["tiber"],
        "show",
        fixture["task"],
        cwd=fixture["repo"],
        env=fixture["env"],
    )
    assert fixture["pr"] in shown, shown


def exercise_readiness_race(term, fixture, forge_state, request):
    skill_turn(
        term,
        "start",
        request,
        [
            "Run independent terminal review",
            "Run independent terminal review",
            "Run independent terminal review",
            "Finalize terminal review",
            "Mark the linked legacy draft ready",
        ],
        r"terminal review hold: GitHub branch moved or disappeared",
        stopped=True,
    )
    state = FIXTURE["checkpoint_json"](forge_state)
    assert state["phase"] == "ready" and state["writes"] == ["ready"], state
    assert state["mutation_attempts"] == ["mutation MarkLegacyReady"], state
    ref = f"refs/heads/{FIXTURE['BRANCH']}"
    assert (
        fixture["run"]("git", "--git-dir", fixture["bare"], "rev-parse", ref)
        == state["readiness_race"]
        != fixture["candidate"]
    )


def skill_turn(term, mode, request, confirmations, outcome, *, stopped=False):
    offset = len(term.capture)
    os.write(
        term.fd, f"/skill:delivery Synthetic delivery {mode} with {request}\r".encode()
    )
    for title in confirmations:
        term.expect(title, offset=offset, timeout=60)
        offset = len(term.capture)
        os.write(term.fd, b"\r")
    label = "stopped" if stopped else "observed"
    term.expect(f"Synthetic delivery {label}: {outcome}", offset=offset, timeout=120)


def start_linked_delivery(term, request, *, auto_merge=False):
    skill_turn(
        term,
        "start",
        request,
        [
            "Run independent terminal review",
            "Run independent terminal review",
            "Run independent terminal review",
            "Finalize terminal review",
            "Mark the linked legacy draft ready",
            "Arm squash auto-merge",
            "Verify the linked PR landed"
            if auto_merge
            else "Merge the reviewed PR now using squash",
        ],
        "WAITING_FOR_MERGE" if auto_merge else "WAITING_FOR_TRUNK_CI",
    )


def resume_linked_delivery(pi, fixture, env, forge_state, request, *, auto_merge=False):
    sessions = list(Path(env["PI_CODING_AGENT_DIR"]).rglob("*.jsonl"))
    assert len(sessions) == 1, sessions
    before = board_head(fixture)
    with SMOKE["tui"](pi, fixture["repo"], env, "--session", str(sessions[0])) as term:
        term.expect(f"Checkpoint {fixture['task']} generation")
        if auto_merge:
            skill_turn(
                term,
                "resume",
                request,
                ["Verify the linked PR landed"],
                "WAITING_FOR_MERGE",
            )
            assert board_head(fixture) == before
            assert FIXTURE["checkpoint_json"](forge_state)["writes"] == ["ready", "arm"]
            FIXTURE["clear_pending_forge_check"](forge_state, fixture)
        landed = FIXTURE["checkpoint_json"](forge_state)["landed"]
        skill_turn(
            term,
            "resume",
            request,
            ["Verify the linked PR landed"],
            "WAITING_FOR_TRUNK_CI",
        )
        assert board_head(fixture) == before
        state = FIXTURE["checkpoint_json"](forge_state)
        forge_state.write_text(json.dumps({**state, "trunk_ci_complete": True}))
        skill_turn(
            term,
            "resume",
            request,
            ["Verify the linked PR landed", "Close the task for the verified landing"],
            f"Task closure confirmed for {landed}",
        )
    closed = board_head(fixture)
    assert closed != before
    with SMOKE["tui"](pi, fixture["repo"], env, "--session", str(sessions[0])) as term:
        term.expect(f"Checkpoint {fixture['task']} generation")
        skill_turn(
            term,
            "resume",
            request,
            ["Verify the linked PR landed", "Close the task for the verified landing"],
            f"Task already closed for {landed}",
        )
    assert board_head(fixture) == closed, "Repeating closure changed the Tiber board"
    expected_writes = (
        ["ready", "arm"] if auto_merge else ["ready", "arm-clean-rejected", "squash"]
    )
    assert FIXTURE["checkpoint_json"](forge_state)["writes"] == expected_writes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--npm-tarball", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument(
        "--tiber", type=Path, required=True, help="local fixture-seeding Tiber binary"
    )
    parser.add_argument(
        "--pi-package",
        type=Path,
        required=True,
        help="installed Pi package root (contains dist/bundle/cli.js)",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--readiness-race",
        action="store_true",
        help="change the exact head during legacy readiness",
    )
    mode.add_argument(
        "--auto-merge",
        action="store_true",
        help="arm while an additional forge check is pending",
    )
    mode.add_argument(
        "--unlinked",
        action="store_true",
        help="exercise ready-only creation instead of the legacy linked flow",
    )
    mode.add_argument(
        "--repair", action="store_true", help="exercise a protected linked repair push"
    )
    mode.add_argument(
        "--causal",
        action="store_true",
        help="exercise an owner-fenced causal CI repair push",
    )
    mode.add_argument(
        "--retry",
        action="store_true",
        help="exercise same-SHA CI recovery before linked delivery",
    )
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="pi-linked-review-") as tmp:
        exercise(
            Path(tmp),
            args.npm_tarball.resolve(),
            args.version,
            args.tiber.resolve(),
            args.pi_package.resolve(),
            unlinked=args.unlinked,
            repair=args.repair or args.causal,
            retry=args.retry,
            causal=args.causal,
            auto_merge=args.auto_merge,
            readiness_race=args.readiness_race,
        )


if __name__ == "__main__":
    main()
