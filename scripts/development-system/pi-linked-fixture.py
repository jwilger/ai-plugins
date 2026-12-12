"""Synthetic Git/Tiber/checkpoint state for the packaged Pi delivery smoke."""

import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

ROOT = Path(__file__).resolve().parents[2]
SLUG = "fixture-only/paper-kite"
FORGE = f"https://github.com/{SLUG}"
BRANCH = "review-candidate"
RUN_IDS = ["50301", "50302"]
REQUIRED_RUNS = [
    {"workflowId": 501, "event": "push"},
    {"workflowId": 502, "event": "pull_request"},
]
MAIN_WORKFLOW = 601
PULL_ID = "synthetic-pull-307"
APPROVER = "synthetic-approver"
MODEL = "synthetic-review"
KEY = "synthetic-local-key"


def checkpoint_record(raw):
    prefix = b"checkpoint-v1 "
    if not raw.startswith(prefix):
        raise AssertionError("Fixture did not produce a canonical checkpoint")
    try:
        return json.loads(raw[len(prefix) :])
    except ValueError as error:
        raise AssertionError(
            "Fixture did not produce a canonical checkpoint"
        ) from error


def seed_linked_review(
    root, tiber, env, *, unlinked=False, repair=False, retry=False, causal=False
):
    """Return a signed candidate, published active task and canonical checkpoint."""
    repo, bare, bin_dir = (root / name for name in ("repo", "remote.git", "bin"))
    for path in (repo, bin_dir):
        path.mkdir()
    real_git = shutil.which("git", path=env["PATH"])
    if not real_git:
        raise AssertionError("Git is required to run the linked fixture")
    # A fenced Tiber push uses the exact destination URL rather than the
    # configured origin name. Redirect only that synthetic URL at the test
    # transport boundary; stock Git still enforces the real lease atomically.
    git = bin_dir / "git"
    git.write_text(
        "#!/usr/bin/env python3\nimport os, sys\n"
        f"git, url, bare = {real_git!r}, {(FORGE + '.git')!r}, {str(bare)!r}\n"
        "args = sys.argv[1:]\n"
        "position = 2 if args[:1] == ['-C'] else 0\n"
        "if args[position:position + 1] == ['push'] and url in args[position + 1:]:\n"
        "    if not any(arg.startswith('--force-with-lease=') for arg in args[position + 1:]):\n"
        "        sys.exit('Expected a fenced synthetic Tiber push')\n"
        "    args[args.index(url, position + 1)] = bare\n"
        "elif args[position:position + 1] == ['fetch'] and url in args[position + 1:]:\n"
        "    import re\n"
        "    if args[-3:-1] != ['--', url] or not re.fullmatch('[a-f0-9]{40}', args[-1]):\n"
        "        sys.exit('Expected a synthetic exact-commit fetch')\n"
        "    args[-2] = bare\n"
        "elif any(arg.startswith(('https://', 'http://')) for arg in args[position + 1:]) and args[position:position + 1] != ['config']:\n"
        "    sys.exit('Unexpected network Git destination in synthetic fixture')\n"
        "os.execv(git, [git, *args])\n"
    )
    git.chmod(0o700)
    env = {**env, "PATH": str(bin_dir) + os.pathsep + env["PATH"]}

    def run(*args):
        return subprocess.run(
            args, cwd=repo, env=env, check=True, text=True, capture_output=True
        ).stdout.strip()

    helper = bin_dir / "git-remote-pifixture"
    # Git sees the real form of a GitHub URL, but every transport operation
    # goes through stock Git upload-pack/receive-pack on this local bare repo.
    helper.write_text(
        "#!/bin/sh\nset -eu\n"
        f'test "$2" = {shlex.quote(FORGE + ".git")}\n'
        'read -r request; test "$request" = capabilities\n'
        'printf "connect\\n\\n"\nread -r request\n'
        f"remote={shlex.quote(str(bare))}\n"
        'case "$request" in\n'
        '  "connect git-upload-pack") printf "\\n"; exec git upload-pack "$remote";;\n'
        '  "connect git-receive-pack") printf "\\n"; exec git receive-pack "$remote";;\n'
        "  *) exit 1;;\nesac\n"
    )
    helper.chmod(0o700)
    run("git", "init", "--bare", "-q", bare)
    run("git", "init", "-qb", BRANCH)
    for key, value in {
        "user.name": "Pi Fixture",
        "user.email": "fixture@example.invalid",
        "remote.origin.url": FORGE + ".git",
        "remote.origin.vcs": "pifixture",
        "protocol.pifixture.allow": "always",
    }.items():
        run("git", "config", key, value)
    key = root / "signing-key"
    run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key)
    signers = root / "allowed-signers"
    signers.write_text("fixture@example.invalid " + key.with_suffix(".pub").read_text())
    for key_name, value in {
        "gpg.format": "ssh",
        "gpg.ssh.allowedSignersFile": signers,
        "user.signingkey": key,
        "commit.gpgsign": "true",
    }.items():
        run("git", "config", key_name, value)

    (repo / ".development-system.toml").write_text(
        "schema_version = 3\n[features]\ntiber = true\n"
        "[delivery]\nmode = 'pull-request'\ntrunk_branch = 'main'\nmerge_method = 'squash'\n"
        "[scopes.source]\ncategory = 'source'\ninclude = ['source.txt']\n"
    )
    (repo / ".tiber.toml").write_text("[final_review]\nminimum_clean_reviews = 1\n")
    source = repo / "source.txt"
    source.write_text("baseline\n")
    run("git", "add", ".")
    run("git", "commit", "-qm", "Fixture baseline")
    baseline = run("git", "rev-parse", "HEAD")
    run("git", "push", "-q", "origin", "HEAD:refs/heads/main")
    run(tiber, "init")
    created = run(tiber, "create", "Synthetic linked review")
    match = re.search(r"\b[0-9]{8}-[a-z0-9]{4,}\b", created)
    if not match:
        raise AssertionError(f"Fixture task ID missing: {created}")
    task = match[0]
    pr = FORGE + "/pull/307"
    run(tiber, "transition", task, "in-progress")
    if not unlinked:
        run(tiber, "update", task, "--pr-mr-url", pr)

    if not unlinked and not repair:
        superseded = run(
            "git",
            "commit-tree",
            "-S",
            f"{baseline}^{{tree}}",
            "-p",
            baseline,
            "-m",
            "Superseded synthetic candidate",
        )
        record_superseded_review(run, tiber, task, baseline, superseded)

    old_head = baseline if repair else None
    if repair and not causal:
        run("git", "push", "-q", "origin", f"HEAD:refs/heads/{BRANCH}")

    checkpoint = repo / ".git/development-system/checkpoints" / f"{task}.latest"
    request = root / "checkpoint-operation.json"
    receipt = root / "fixture-evidence"
    receipt.write_text("Synthetic exact test verification passed\n")
    sequence = 0

    def transition(action, **fields):
        nonlocal sequence
        raw = checkpoint.read_bytes() if checkpoint.exists() else None
        previous = checkpoint_record(raw) if raw else None
        request.write_text(
            json.dumps(
                {
                    **fields,
                    "expected_generation": previous["generation"] + 1
                    if previous
                    else 0,
                    "expected_predecessor": hashlib.sha256(raw).hexdigest()
                    if raw
                    else None,
                }
            )
        )
        try:
            run(
                ROOT
                / "plugins/development-system/scripts/transition-local-checkpoint.sh",
                task,
                f"fixture-{sequence}",
                action,
                request,
            )
        except subprocess.CalledProcessError as error:
            raise AssertionError(f"Synthetic {action}: {error.stderr}") from error
        sequence += 1

    evidence = {"receipt_file": str(receipt), "command": "fixture verification"}
    initialized = json.loads(run(
        ROOT / "plugins/development-system/scripts/workflow.sh",
        "init", task, "pull-request", "Update synthetic source", "origin", "refs/heads/main",
    ))
    if initialized["checkpoint_id"] != task:
        raise AssertionError("Checkpoint must be bound to the active Tiber task")
    if causal:
        source.write_text("synthetic failing implementation\n")
        transition("edit-pass", **evidence)
        transition("lightweight-review-pass", route="commit", **evidence)
        run("git", "add", "source.txt")
        run("git", "commit", "-qm", "test: synthetic failing candidate", "-m", "Reproduce failing CI.")
        old_head = run("git", "rev-parse", "HEAD")
        transition("commit-success", mode="pull-request", **evidence)
        transition("exact-verify-pass", **evidence)
        run("git", "push", "-q", "origin", f"HEAD:refs/heads/{BRANCH}")
        transition("push-readback", remote="origin", ref=f"refs/heads/{BRANCH}")
        transition(
            "ci-register",
            provider="github",
            run_id=RUN_IDS[-1],
            commit_oid=old_head,
            status="failure",
            **evidence,
        )
        transition(
            "ci-recovery",
            causal_repair="Repair the synthetic failing check",
            **evidence,
        )
    source.write_text("reviewed implementation\n")
    transition("edit-pass", **evidence)
    transition("lightweight-review-pass", route="commit", **evidence)
    hook = repo / ".git/hooks/pre-commit"
    hook.write_text("#!/bin/sh\nprintf 'Synthetic hook passed\\n'\n")
    hook.chmod(0o700)
    run("git", "config", "core.hooksPath", hook.parent)
    run("git", "add", "source.txt")
    run("git", "commit", "-qm", "test: update synthetic source", "-m", "Exercise delivery.", "-m", f"Closes: {task}")
    run("git", "verify-commit", "HEAD")
    candidate = run("git", "rev-parse", "HEAD")
    transition("commit-success", mode="pull-request", **evidence)
    transition("exact-verify-pass", **evidence)
    if not repair:
        run("git", "push", "-q", "origin", f"HEAD:refs/heads/{BRANCH}")
        transition("push-readback", remote="origin", ref=f"refs/heads/{BRANCH}")
        for run_id in RUN_IDS[:1] if unlinked else RUN_IDS:
            transition(
                "ci-register",
                provider="github",
                run_id=run_id,
                commit_oid=candidate,
                status="failure" if retry and run_id == RUN_IDS[-1] else "success",
                **evidence,
            )
    record = checkpoint_record(checkpoint.read_bytes())
    expected = "push" if repair else "enter-ci-recovery" if retry else "terminal-review"
    assert record["next_action"] == expected, record
    return {
        "repo": repo,
        "bare": bare,
        "env": env,
        "task": task,
        "tiber": tiber,
        "pr": pr,
        "candidate": candidate,
        "baseline": baseline,
        "checkpoint": checkpoint,
        "generation": record["generation"],
        "unlinked": unlinked,
        "old_head": old_head,
        "retry": retry,
        "transition": transition,
        "evidence": evidence,
        "run": run,
    }


def record_superseded_review(run, tiber, task, baseline, superseded):
    run(
        tiber,
        "review",
        task,
        "--review-id",
        "superseded-fixture-review",
        "--reviewer",
        "superseded-fixture-reviewer",
        "--reviewer-type",
        "independent-final-review",
        "--scope",
        ":(literal)source.txt",
        "--commit-range",
        f"{baseline}..{superseded}",
        "--outcome",
        "clean",
        "--evidence",
        "Synthetic prior review of a different candidate",
        "--timestamp",
        "2030-04-18T13:00:00Z",
        "--source-fingerprint",
        "auto",
        "--verification-scope",
        ":(literal)source.txt",
        "--verification-fingerprint",
        "auto",
    )


def seed_forge_readback(fixture):
    """Expose a single linked PR with exact readbacks and bounded mutations."""
    checkout = fixture["repo"]
    old_head = fixture["old_head"]
    oid = old_head or fixture["candidate"]
    repository = {"full_name": SLUG}
    repo_api = f"repos/{SLUG}"
    prefix = ("api", "--hostname", "github.com", "--method", "GET")
    runs = [
        {
            "id": int(run_id),
            "run_attempt": 1,
            "workflow_id": rule["workflowId"],
            "event": rule["event"],
            "head_sha": oid,
            "head_branch": BRANCH,
            "repository": repository,
            "head_repository": repository,
            "created_at": "2030-04-18T14:30:00Z",
            "status": "completed",
            "conclusion": "success",
            "pull_requests": [{"number": 307}],
        }
        for rule, run_id in zip(REQUIRED_RUNS, RUN_IDS, strict=True)
    ]
    repair_checks = [
        {**rule, "context": f"synthetic-ci: {rule['event']}", "appId": 9001}
        for rule in REQUIRED_RUNS
    ]
    responses = {
        (*prefix, "--", f"{repo_api}/branches/main/protection"): {
            "enforce_admins": {"enabled": True},
            "required_pull_request_reviews": {
                "dismiss_stale_reviews": True,
                "require_last_push_approval": True,
                "required_approving_review_count": 1,
                "bypass_pull_request_allowances": {
                    "users": [],
                    "teams": [],
                    "apps": [],
                },
            },
            "required_status_checks": {
                "strict": True,
                "contexts": [check["context"] for check in repair_checks],
                "checks": [
                    {"context": check["context"], "app_id": check["appId"]}
                    for check in repair_checks
                ],
            },
        },
        (*prefix, "--", f"{repo_api}/pulls/307"): {
            "number": 307,
            "node_id": PULL_ID,
            "html_url": fixture["pr"],
            "state": "open",
            "draft": True,
            "auto_merge": None,
            "head": {"sha": oid, "ref": BRANCH, "repo": repository},
            "base": {"sha": fixture["baseline"], "ref": "main", "repo": repository},
        },
        (*prefix, "--", f"{repo_api}/git/commits/{oid}"): {
            "sha": oid,
            "verification": {"verified": True, "reason": "valid"},
        },
        (*prefix, "--", f"{repo_api}/git/ref/heads/{BRANCH}"): {
            "ref": f"refs/heads/{BRANCH}",
            "object": {"type": "commit", "sha": oid},
        },
        (
            *prefix,
            "--paginate",
            "--slurp",
            "--",
            f"{repo_api}/actions/runs?head_sha={oid}&per_page=100",
        ): [
            {"total_count": len(runs), "workflow_runs": runs},
        ],
    }
    state = checkout.parent / "forge-state.json"
    state.write_text(
        json.dumps(
            {
                "phase": "ready"
                if old_head
                else "unlinked"
                if fixture["unlinked"]
                else "draft",
                "writes": [],
                **({"retry_ci": "failure"} if fixture["retry"] else {}),
            }
        )
    )
    gh = checkout.parent / "bin/gh"
    gh.write_text(
        "#!/usr/bin/env python3\nimport json, runpy, sys\n"
        f"fixture = runpy.run_path({str(Path(__file__).resolve())!r})\n"
        f"result = fixture['forge_request'](fixture['Path']({str(state)!r}), {responses!r}, sys.argv[1:])\n"
        "print(json.dumps(result))\n"
    )
    gh.chmod(0o700)
    return {
        "checkout": str(checkout),
        "id": fixture["task"],
        "origin": SLUG,
        "baseRef": "main",
        "requiredRuns": REQUIRED_RUNS[:1] if fixture["unlinked"] else REQUIRED_RUNS,
        "repairChecks": repair_checks,
        "state": state,
    }


def forge_request(path, responses, args):
    state = checkpoint_json(path)
    prefix = ("api", "--hostname", "github.com", "--method")
    repo_api = f"repos/{SLUG}"
    protection_path = (*prefix, "GET", "--", f"{repo_api}/branches/main/protection")
    if tuple(args) == protection_path and state.get("unrelated_repair_check"):
        protection = responses[protection_path]
        protection["required_status_checks"].update(
            contexts=["unrelated check"],
            checks=[{"context": "unrelated check", "app_id": 9001}],
        )
        return protection
    pull = responses[(*prefix, "GET", "--", f"{repo_api}/pulls/307")]
    pull["draft"] = state["phase"] == "draft"
    merged = state["phase"] == "landed"
    armed = state["phase"] == "armed"
    pull["merged"] = merged
    candidate = pull["head"]["sha"]
    if raced_head := state.get("raced_head"):
        pull["head"]["sha"] = raced_head
        responses[(*prefix, "GET", "--", f"{repo_api}/git/ref/heads/{BRANCH}")][
            "object"
        ]["sha"] = raced_head
    if replacement := state.get("replacement"):
        pull["head"]["sha"] = replacement["sha"]
        responses[
            (*prefix, "GET", "--", f"{repo_api}/actions/runs/{replacement['id']}")
        ] = {
            "id": int(replacement["id"]),
            "head_sha": replacement["sha"],
            "run_attempt": 1,
            "status": "completed" if replacement["complete"] else "in_progress",
            "conclusion": "success" if replacement["complete"] else None,
        }
    listing = (
        *prefix,
        "GET",
        "--paginate",
        "--slurp",
        "--",
        f"{repo_api}/pulls?state=open&head=fixture-only%3A{BRANCH}&per_page=100",
    )
    if tuple(args) == listing:
        return [[] if state["phase"] == "unlinked" else [pull]]
    creation = (
        *prefix,
        "POST",
        "-f",
        f"head={BRANCH}",
        "-f",
        "base=main",
        "-f",
        "title=Synthetic ready fixture",
        "-f",
        "body=Synthetic review evidence",
        "-F",
        "draft=false",
        "--",
        f"{repo_api}/pulls",
    )
    if tuple(args) == creation:
        assert state["phase"] == "unlinked", "duplicate creation request"
        state["phase"] = "ready"
        state["writes"].append("create-ready")
        path.write_text(json.dumps(state))
        raise RuntimeError("synthetic transport failure after accepted POST")
    if "create-ready" in state["writes"]:
        pull.update(title="Synthetic ready fixture", body="Synthetic review evidence")
    pull["auto_merge"] = {"merge_method": "squash"} if armed else None
    rerun_path = f"{repo_api}/actions/runs/{RUN_IDS[-1]}"
    if tuple(args) == (*prefix, "POST", "--", f"{rerun_path}/rerun"):
        assert state.get("retry_ci") == "failure", "duplicate or unplanned CI rerun"
        path.write_text(
            json.dumps({**state, "retry_ci": "running", "retry_requests": 1})
        )
        return {}
    if state.get("retry_ci") and tuple(args) == (*prefix, "GET", "--", rerun_path):
        return with_retry_state(
            {"id": int(RUN_IDS[-1]), "head_sha": candidate}, state["retry_ci"]
        )
    if merged:
        landed, tree = state["landed"], state["tree"]
        pull.update(state="closed", merged=True, merge_commit_sha=landed)
        valid = {"verified": True, "reason": "valid"}
        for commit, parents in (
            (landed, [{"sha": pull["base"]["sha"]}]),
            (candidate, []),
        ):
            responses[(*prefix, "GET", "--", f"{repo_api}/git/commits/{commit}")] = {
                "sha": commit,
                "tree": {"sha": tree},
                "parents": parents,
                "verification": valid,
            }
        responses[(*prefix, "GET", "--", f"{repo_api}/git/ref/heads/main")] = {
            "ref": "refs/heads/main",
            "object": {"type": "commit", "sha": landed},
        }
        repo = {"full_name": SLUG}
        run = {
            "id": 60101,
            "run_attempt": 1,
            "workflow_id": MAIN_WORKFLOW,
            "event": "push",
            "head_sha": landed,
            "head_branch": "main",
            "repository": repo,
            "head_repository": repo,
            "created_at": "2030-04-18T15:30:00Z",
            "status": "completed" if state.get("trunk_ci_complete") else "in_progress",
            "conclusion": "success" if state.get("trunk_ci_complete") else None,
        }
        responses[
            (
                *prefix,
                "GET",
                "--paginate",
                "--slurp",
                "--",
                f"{repo_api}/actions/runs?head_sha={landed}&per_page=100",
            )
        ] = [
            {"total_count": 1, "workflow_runs": [run]},
        ]
    if tuple(args) in responses:
        response = responses[tuple(args)]
        if state.get("retry_ci") and tuple(args)[-1] == (
            f"{repo_api}/actions/runs?head_sha={candidate}&per_page=100"
        ):
            with_retry_state(response[0]["workflow_runs"][-1], state["retry_ci"])
        return response
    if tuple(args[:6]) != (*prefix, "POST", "graphql"):
        raise AssertionError("Unexpected synthetic forge request")
    fields = dict(field.split("=", 1) for field in args[7::2])
    if len(args[6:]) != len(fields) * 2 or any(
        flag not in {"-f", "-F"} for flag in args[6::2]
    ):
        raise AssertionError("Unexpected synthetic GraphQL argument shape")
    query = fields.pop("query")
    if query.startswith("mutation "):
        return mutate_forge(path, state, pull, query, fields)
    return query_forge(state, pull, query, fields)


def mutate_forge(path, state, pull, query, fields):
    candidate = pull["head"]["sha"]
    if state.get("readiness_race"):
        state.setdefault("mutation_attempts", []).append(query.split("(", 1)[0])
        path.write_text(json.dumps(state))
    if (
        fields == {"id": PULL_ID}
        and query.startswith("mutation MarkLegacyReady(")
        and state["phase"] == "draft"
    ):
        state.update(phase="ready", writes=[*state["writes"], "ready"])
        if raced_head := state.get("readiness_race"):
            forge_git("push", "origin", f"{raced_head}:refs/heads/{BRANCH}")
            state["raced_head"] = raced_head
        path.write_text(json.dumps(state))
        return {
            "data": {
                "markPullRequestReadyForReview": {
                    "pullRequest": {"id": PULL_ID, "isDraft": False}
                }
            }
        }
    if (
        fields == {"id": PULL_ID, "head": candidate}
        and query.startswith("mutation ArmReviewedCandidate(")
        and "expectedHeadOid: $head, mergeMethod: SQUASH" in query
        and state["phase"] == "ready"
    ):
        assert state["writes"] == ["ready"]
        if state.get("pending_forge_check"):
            state.update(phase="armed", writes=[*state["writes"], "arm"])
            path.write_text(json.dumps(state))
            return {
                "data": {"enablePullRequestAutoMerge": {"pullRequest": {"id": PULL_ID}}}
            }
        state["writes"].append("arm-clean-rejected")
        path.write_text(json.dumps(state))
        return {
            "data": {"enablePullRequestAutoMerge": None},
            "errors": [
                {
                    "type": "UNPROCESSABLE",
                    "message": "Pull request is in clean status",
                    "path": ["enablePullRequestAutoMerge"],
                }
            ],
        }
    if (
        fields == {"id": PULL_ID, "head": candidate}
        and query.startswith("mutation SquashReviewedCandidate(")
        and "expectedHeadOid: $head, mergeMethod: SQUASH" in query
        and state["phase"] == "ready"
        and state["writes"] == ["ready", "arm-clean-rejected"]
    ):
        state["writes"].append("squash")
        land_squash(path, state, candidate, pull["base"]["sha"])
        return {"data": {"mergePullRequest": {"pullRequest": {"id": PULL_ID}}}}
    raise AssertionError("Unexpected synthetic forge mutation or phase")


def query_forge(state, pull, query, fields):
    owner, name = SLUG.split("/")
    candidate, base = pull["head"]["sha"], pull["base"]["sha"]
    merged, armed = state["phase"] == "landed", state["phase"] == "armed"
    if fields != {"owner": owner, "name": name, "number": "307"}:
        raise AssertionError("Unexpected synthetic GraphQL identity or mutation")
    identity = {
        "id": PULL_ID,
        "number": 307,
        "baseRefName": "main",
        "headRefName": BRANCH,
        "headRefOid": candidate,
    }
    if merged and query.startswith("query LandedDelivery("):
        return {
            "data": {
                "repository": {
                    "nameWithOwner": SLUG,
                    "pullRequest": {
                        **identity,
                        "state": "MERGED",
                        "merged": True,
                        "mergeCommit": {"oid": state["landed"]},
                    },
                }
            }
        }
    if not merged and query.startswith("query OpenDelivery("):
        return {
            "data": {
                "repository": {
                    "nameWithOwner": SLUG,
                    "autoMergeAllowed": True,
                    "squashMergeAllowed": True,
                    "pullRequest": {
                        **identity,
                        "state": "OPEN",
                        "isDraft": pull["draft"],
                        "isCrossRepository": False,
                        "baseRefOid": base,
                        "isInMergeQueue": False,
                        "isMergeQueueEnabled": False,
                        "mergeable": "MERGEABLE",
                        "mergeStateStatus": "BLOCKED"
                        if state.get("pending_forge_check")
                        else "CLEAN",
                        "reviewDecision": "APPROVED",
                        "author": {"id": "synthetic-author"},
                        "autoMergeRequest": {"mergeMethod": "SQUASH"}
                        if armed
                        else None,
                        "commits": {
                            "nodes": [
                                {
                                    "commit": {
                                        "oid": candidate,
                                        "statusCheckRollup": {
                                            "state": "PENDING"
                                            if state.get("pending_forge_check")
                                            else "SUCCESS"
                                        },
                                    }
                                }
                            ]
                        },
                        "latestOpinionatedReviews": connection(
                            [
                                {
                                    "id": "synthetic-review-1",
                                    "state": "APPROVED",
                                    "commit": {"oid": candidate},
                                    "author": {"id": APPROVER},
                                }
                            ]
                        ),
                        "reviewThreads": connection([]),
                    },
                }
            }
        }
    raise AssertionError("Unexpected synthetic GraphQL operation or phase")


def connection(nodes):
    return {
        "nodes": nodes,
        "totalCount": len(nodes),
        "pageInfo": {"hasNextPage": False, "hasPreviousPage": False},
    }


def with_retry_state(run, phase):
    run.update(
        run_attempt=1 if phase == "failure" else 2,
        status="in_progress" if phase == "running" else "completed",
        conclusion=None if phase == "running" else phase,
    )
    return run


def checkpoint_json(path):
    try:
        return json.loads(path.read_bytes())
    except (OSError, ValueError) as error:
        raise AssertionError("Synthetic forge state is unreadable") from error


def clear_pending_forge_check(path, fixture):
    state = checkpoint_json(path)
    assert state["phase"] == "armed" and state["pending_forge_check"] is True
    state["pending_forge_check"] = False

    def git(*args):
        return fixture["run"]("git", *args)

    return land_squash(path, state, fixture["candidate"], fixture["baseline"], git=git)


def forge_git(*args):
    return subprocess.run(
        ["git", *args], check=True, text=True, capture_output=True
    ).stdout.strip()


def land_squash(path, state, candidate, baseline, *, git=forge_git):
    tree = git("rev-parse", f"{candidate}^{{tree}}")
    trailer = git("show", "-s", "--format=%(trailers:key=Closes,valueonly)", candidate)
    landed = git(
        "commit-tree",
        "-S",
        tree,
        "-p",
        baseline,
        "-m",
        "Squash synthetic candidate",
        "-m",
        f"Closes: {trailer}",
    )
    git("verify-commit", landed)
    git("push", "origin", f"{landed}:refs/heads/main")
    path.write_text(
        json.dumps({**state, "phase": "landed", "landed": landed, "tree": tree})
    )
    return landed


def reviewer_reply(messages):
    packet = next(
        message["content"] for message in messages if message["role"] == "user"
    )
    if isinstance(packet, list):
        packet = "".join(block["text"] for block in packet)
    lines = packet.splitlines()
    try:
        request = json.loads(
            next(line for line in lines if line.startswith('{"assignment":'))
        )
        source = json.loads(
            next(line for line in lines if line.startswith('[{"path":'))
        )
    except (ValueError, KeyError, StopIteration) as error:
        raise ValueError("Malformed synthetic reviewer packet") from error
    ids = request["identifiers"]
    blobs = {file["path"]: file["after"]["identity"] for file in source}
    evidence_id = ids["shared_test_evidence_id"]
    if "assignment_id" not in ids:
        return {
            **ids,
            "status": "clean",
            "additional_broad_test_run": False,
            "coverage_evidence": {"dependency_blobs": blobs},
        }
    try:
        assignment = json.loads(request["assignment"])
    except (ValueError, KeyError) as error:
        raise ValueError("Malformed synthetic scout assignment") from error
    return {
        **ids,
        "overall_risk": "medium",
        "exceptional_triggers": [],
        "split_required": False,
        "plan_assumptions": [],
        "findings": [],
        "dimensions": [
            {
                "lens": lens,
                "risk": "medium" if lens == "correctness-behavior" else "none",
                "evidence": "Synthetic review fixture.",
                "uncertain": False,
                "plausible_failure": "The new source could state the wrong result.",
                "material_impact": "The fixture would demonstrate the wrong behavior.",
            }
            for lens in assignment["scope"]["review_dimensions"]
        ],
        "coverage_policy": {
            "artifact_kind": "code",
            "freshness_identity": evidence_id,
            "requirements": [
                {
                    "lens": "correctness-behavior",
                    "scope_paths": sorted(blobs),
                    "required_samples": 1,
                    "escalation": None,
                }
            ],
        },
    }


@contextmanager
def reviewer_endpoint(root, pi_package):
    """Use actual Pi RPC in fresh children with synthetic loopback completions."""
    calls = []

    class Reviewer(BaseHTTPRequestHandler):
        def log_message(self, format, *_args):
            pass

        def do_POST(self):
            if (
                self.path != "/v1/chat/completions"
                or self.headers.get("Authorization") != f"Bearer {KEY}"
            ):
                calls.append(
                    ValueError(
                        f"Unexpected synthetic reviewer request path or authentication: {self.path}"
                    )
                )
                self.send_error(403)
                return
            try:
                size = int(self.headers["Content-Length"])
                if not 0 < size < 1024 * 1024:
                    raise ValueError("Invalid synthetic reviewer body size")
                request = json.loads(self.rfile.read(size))
                if request.get("model") != MODEL or request.get("tools"):
                    raise ValueError("Unexpected fixture model or tools")
                reply = reviewer_reply(request["messages"])
            except (TypeError, ValueError, KeyError, StopIteration) as error:
                calls.append(error)
                self.send_error(400)
                return
            calls.append(reply)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            chunk = {
                "id": f"synthetic-{len(calls)}",
                "object": "chat.completion.chunk",
                "created": 1,
                "model": MODEL,
            }
            for delta, stop in [
                ({"role": "assistant", "content": json.dumps(reply)}, None),
                ({}, "stop"),
            ]:
                body = {
                    **chunk,
                    "choices": [{"index": 0, "delta": delta, "finish_reason": stop}],
                }
                self.wfile.write(b"data: " + json.dumps(body).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")

    with ThreadingHTTPServer(("127.0.0.1", 0), Reviewer) as server:
        proxy = root / "pi-package"
        proxy.mkdir()
        for path in pi_package.iterdir():
            if path.name != "dist":
                (proxy / path.name).symlink_to(path)
        dist = proxy / "dist"
        dist.mkdir()
        for path in (pi_package / "dist").iterdir():
            if path.name not in ("cli.js", "bundle"):
                (dist / path.name).symlink_to(path)
        config = {
            "providers": {
                "openai": {
                    "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
                    "api": "openai-completions",
                    "apiKey": KEY,
                    "models": [{"id": MODEL, "name": "Synthetic Review"}],
                }
            }
        }
        if (pi_package / "dist/bundle/cli.js").exists():
            dist = dist / "bundle"
            dist.mkdir()
        entry = pi_package / dist.relative_to(proxy) / "cli.js"
        (dist / "cli.js").write_text(
            'import { writeFileSync } from "node:fs";\n'
            'import { join } from "node:path";\n'
            "const args = process.argv;\n"
            f'writeFileSync(join(args[args.indexOf("--agent-dir") + 1], "models.json"), {json.dumps(json.dumps(config))});\n'
            f"args[1] = {json.dumps(str(entry))};\n"
            f"await import({json.dumps(entry.as_uri())});\n"
        )
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield {"PI_PACKAGE_DIR": str(proxy), "OPENAI_API_KEY": KEY}, calls
        finally:
            server.shutdown()
            thread.join()
