#!/usr/bin/env python3
"""Offline pack contract fixture. Its temporary tag/asset are not release evidence."""

import hashlib
import io
import json
import os
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PACK = Path("scripts/development-system/pi-pack-npm.sh")
README = PACK.with_name("pi-npm-readme.md")
PLUGIN = Path("plugins/development-system")
MARKETPLACE = Path(".agents/plugins/marketplace.json")
DELIVERY_CONTRACT = "components/development-discipline/skills/delivery-workflow/SKILL.md"
NATIVE = "development-discipline-mcp"
BINARY = b"fixture only: not a runnable native executable\n"
FIXED_DATE = "2001-02-03T04:05:06Z"
REVIEW_MODULES = {
    "skills/development-workflow/references/checkpoint-ci.md",
    "skills/development-workflow/references/checkpoint-compatibility.md",
    "skills/development-workflow/references/checkpoint-metadata.md",
    "skills/delivery/references/pi.md",
    "scripts/workflow.sh",
    "scripts/record-checkpoint-failure.sh",
    "pi/reviewer-process.mjs",
    "pi/reviewer-rpc.mjs",
    "pi/terminal-review-assignment.mjs",
    "pi/terminal-review-command.ts",
    "pi/terminal-review-request.mjs",
    "scripts/delivery-open-review.mjs",
    "scripts/github-api.mjs",
    "scripts/github-auto-merge.mjs",
    "scripts/delivery-closure.mjs",
    "scripts/delivery-ready-pull.mjs",
    "scripts/github-ready-creation.mjs",
    "scripts/delivery-repair-push.mjs",
    "scripts/github-delivery-policy.mjs",
    "scripts/github-legacy-readiness.mjs",
    "scripts/github-review-readback.mjs",
    "scripts/github-terminal-review.mjs",
    "scripts/review-assignment-journal.mjs",
    "scripts/review-coordinator-client.mjs",
    "scripts/review-source-evidence.mjs",
    "scripts/terminal-clean-evidence.mjs",
    "scripts/terminal-receipt-publication.mjs",
    "scripts/terminal-review-finalize.mjs",
    "scripts/terminal-review-input.mjs",
    "scripts/terminal-review-preflight.mjs",
    "scripts/terminal-review-receipts.mjs",
    "scripts/terminal-review-run.mjs",
    "scripts/terminal-review-scope.mjs",
    "scripts/terminal-review-step.mjs",
    "scripts/transition-local-checkpoint.sh",
    "scripts/write-local-checkpoint.sh",
    "components/development-discipline/scripts/final-review-scope-hash.sh",
    "components/development-discipline/skills/ci-failure-follow-up/SKILL.md",
    "components/development-discipline/skills/ci-failure-follow-up/references/trunk-wip-recovery.md",
}


def git(repo, *args, **kwargs):
    return subprocess.check_output(
        ["git", "-c", "core.hooksPath=/dev/null", "-C", repo, *args], **kwargs
    )


def read_json(data, label):
    try:
        return json.loads(data)
    except ValueError as error:
        raise AssertionError(f"invalid fixture JSON: {label}") from error


def make_repo(repo):
    repo.mkdir()
    git(repo, "init", "--quiet", "--template=")
    shipped = git(ROOT, "ls-files", "-z", "--", PLUGIN).decode().split("\0")
    files = {Path(path) for path in shipped if path}
    files.update(
        path.relative_to(ROOT)
        for path in (ROOT / PLUGIN / "pi").rglob("*")
        if path.is_file()
    )
    files.update(PLUGIN / path for path in REVIEW_MODULES)
    for path in files | {PACK, README, MARKETPLACE}:
        # Do not import any checkout hooks or config into the fixture.
        (repo / path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / path, repo / path)
    plugin_json = repo / PLUGIN / "plugin.json"
    version = read_json(plugin_json.read_bytes(), plugin_json)["version"]
    tag = f"development-system-v{version}"
    git(repo, "add", "--force", "--all")
    tree = git(repo, "write-tree").decode().strip()
    env = dict(os.environ, GIT_AUTHOR_DATE=FIXED_DATE, GIT_COMMITTER_DATE=FIXED_DATE)
    commit = (
        git(
            repo,
            "-c",
            "user.name=Pack Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit-tree",
            tree,
            "-m",
            "Local pack fixture",
            env=env,
        )
        .decode()
        .strip()
    )
    git(repo, "update-ref", f"refs/tags/{tag}", commit)
    return tag, commit


def build_native(
    path, checksum, commit, license_text, *, extra=None, binary_type=tarfile.REGTYPE
):
    prefix = path.name.removesuffix(".tar.gz")
    tag = prefix.removesuffix("-linux-x86_64")
    source = f"source=https://github.com/jwilger/ai-plugins/tree/{tag}\ncommit={commit}\n".encode()
    with tarfile.open(path, "w:gz") as tar:
        folder = tarfile.TarInfo(prefix)
        folder.type = tarfile.DIRTYPE
        tar.addfile(folder)
        for name, data in (
            (NATIVE, BINARY),
            ("LICENSE", license_text),
            ("SOURCE", source),
        ):
            member = tarfile.TarInfo(f"{prefix}/{name}")
            member.mode = 0o755 if name == NATIVE else 0o644
            if name == NATIVE and binary_type != tarfile.REGTYPE:
                member.type = binary_type
                member.linkname = "../../outside"
                tar.addfile(member)
            else:
                member.size = len(data)
                tar.addfile(member, io.BytesIO(data))
        if extra is not None:
            tar.addfile(tarfile.TarInfo(extra))
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    checksum.write_text(f"{digest}  {path.name}\n")
    return digest


def run():
    with tempfile.TemporaryDirectory(prefix="pi-pack-fixture-") as temp:
        work = Path(temp)
        repo = work / "repo"
        tag, commit = make_repo(repo)
        archive = work / f"{tag}-linux-x86_64.tar.gz"
        checksum = archive.with_name(f"{archive.name}.sha256")
        tagged_plugin = (repo / PLUGIN / "plugin.json").read_bytes()
        license_text = (repo / PLUGIN / "LICENSE").read_bytes()
        tagged_readme = (repo / README).read_bytes()
        tagged_delivery_contract = (repo / PLUGIN / DELIVERY_CONTRACT).read_bytes()
        digest = build_native(archive, checksum, commit, license_text)
        tarball_name = None

        def pack(output, *, supplied_tag=tag, supplied_checksum=checksum, error=None):
            destination = work / output
            result = subprocess.run(
                [
                    "bash",
                    repo / PACK,
                    supplied_tag,
                    archive,
                    supplied_checksum,
                    destination,
                ],
                check=False,
                text=True,
                capture_output=True,
                cwd=work,
            )
            if error:
                assert result.returncode != 0 and error in result.stderr, result
                assert not destination.exists(), result
                return None
            nonlocal tarball_name
            assert result.returncode == 0, result
            artifact = Path(result.stdout.strip())
            assert artifact.parent == destination and re.fullmatch(
                r"pi-development-system-(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}\.tgz",
                artifact.name,
            ), result
            if tarball_name is None:
                tarball_name = artifact.name
            assert artifact.name == tarball_name, result
            return artifact.read_bytes()

        artifact = pack("first")
        # Workflow packaging must read object bytes, not a dirty checkout or index.
        (repo / README).write_text("unreleased local README\n")
        (repo / PLUGIN / "plugin.json").write_text("unreleased local plugin\n")
        git(repo, "add", "--", README)
        assert artifact == pack("second"), (
            "identical tagged inputs must yield identical bytes"
        )

        recipe = repo / PACK
        original_recipe = recipe.read_bytes()
        # A dispatch checkout with a later packaging recipe must not give an older
        # tag a fresh npm version or closure. Use the old tag's recipe instead.
        recipe.write_bytes(
            re.sub(
                rb'VERSION = "[^"]+"', b'VERSION = "9999.0.0"', original_recipe, count=1
            )
        )
        git(repo, "add", "--", PACK)
        pack("later-recipe", error="packer differs from the verified tag")
        recipe.write_bytes(original_recipe)
        assert artifact == pack("tagged-recipe")

        assert artifact is not None
        with tarfile.open(fileobj=io.BytesIO(artifact), mode="r:gz") as tar:
            content = {}
            for member in tar:
                assert member.isfile() and member.name.startswith("package/"), (
                    member.name
                )
                name = member.name.removeprefix("package/")
                assert name not in content, name
                handle = tar.extractfile(member)
                assert handle is not None, name
                content[name] = (member.mode, handle.read())
        expected = {
            *REVIEW_MODULES,
            "plugin.json",
            "package.json",
            "LICENSE",
            "README.md",
            "bin/development-system",
            "lib/installed-binary.sh",
            "scripts/checkpoint-operations.mjs",
            "scripts/checkpoint-record.jq",
            "scripts/check-architecture-policy.mjs",
            "schemas/project-config.schema.json",
            "pi/extension.ts",
            "pi/status.ts",
            "pi/checkpoint-status/SKILL.md",
            f"pi/{NATIVE}",
            "pi/native-release.json",
            "skills/development-workflow/references/checkpoint-operations.md",
            "skills/delivery/references/pi.md",
            "skills/model-routing/SKILL.md",
            "skills/model-routing/references/runtime-mappings.md",
            "skills/engineering-standards/references/architecture-policy.md",
            "skills/agentic-systems/references/system-contracts.md",
            "skills/agentic-systems/references/evaluation.md",
            DELIVERY_CONTRACT,
            *(
                f"skills/{name}/SKILL.md"
                for name in (
                    "setup",
                    "worktrees",
                    "engineering-standards",
                    "agentic-systems",
                    "eval-case-reporting",
                    "delivery",
                )
            ),
            *(
                f"components/{name}"
                for name in (
                    "babysit-pr/skills/babysit-pr/SKILL.md",
                    "development-discipline/skills/ci-failure-follow-up/references/trunk-wip-recovery.md",
                    "engineering-standards/skills/engineering-standards/SKILL.md",
                    "engineering-standards/skills/scaffold/SKILL.md",
                    "engineering-standards/skills/scaffold/references/playbook.md",
                    "worktrees/skills/setup/SKILL.md",
                    "worktrees/skills/setup/references/worktree-ready-setup.md",
                    "worktrees/scripts/worktree-ports.sh",
                    "worktrees/templates/bootstrap-worktree.sh",
                    "worktrees/templates/worktree-teardown.sh",
                    "eval-case-reporter/skills/submit-eval-case/SKILL.md",
                    "eval-case-reporter/skills/submit-eval-case/references/scrubbing.md",
                )
            ),
            *(
                f"components/agentic-systems-engineering/skills/{name}/{leaf}"
                for name, reference in (
                    ("scaffold-agentic-evals", "scaffold"),
                    ("evaluate-stochastic-systems", "eval-design"),
                    ("agentic-delivery", "delivery"),
                )
                for leaf in ("SKILL.md", f"references/{reference}.md")
            ),
        }
        assert set(content) == expected, set(content) ^ expected
        assert not any("tiber" in name for name in content)
        assert content["plugin.json"][1] == tagged_plugin
        assert content["LICENSE"][1] == license_text
        assert content["README.md"][1] == tagged_readme
        assert content[DELIVERY_CONTRACT][1] == tagged_delivery_contract
        assert content["bin/development-system"][0] == 0o755
        assert b'--worktree "$@"' in content["bin/development-system"][1]
        assert b'"--worktree", "shutdown"' in content["pi/extension.ts"][1]
        assert b"finish PATH CLAIM HEAD" in content["skills/worktrees/SKILL.md"][1]
        assert content[f"pi/{NATIVE}"] == (0o755, BINARY)
        manifest = read_json(content["package.json"][1], "package.json")
        assert manifest["name"] == "pi-development-system"
        expected_tarball_name = f"pi-development-system-{manifest['version']}.tgz"
        assert tarball_name == expected_tarball_name
        assert (manifest["os"], manifest["cpu"]) == (["linux"], ["x64"])
        assert manifest["pi"] == {"extensions": ["./pi/extension.ts"], "skills": []}
        assert not {"scripts", "dependencies", "bin"} & manifest.keys()
        assert read_json(
            content["pi/native-release.json"][1], "pi/native-release.json"
        ) == {
            "tag": tag,
            "commit": commit,
            "archive": archive.name,
            "archive_sha256": digest,
            "binary_sha256": hashlib.sha256(BINARY).hexdigest(),
        }

        # Check that npm understands the standard package/ layout without running Pi.
        installed = work / "npm-prefix"
        npm = subprocess.run(
            [
                "npm",
                "install",
                "--offline",
                "--ignore-scripts",
                "--legacy-peer-deps",
                "--no-audit",
                "--no-fund",
                "--package-lock=false",
                "--global=false",
                "--userconfig",
                work / "user-npmrc",
                "--globalconfig",
                work / "global-npmrc",
                "--cache",
                work / "npm-cache",
                "--prefix",
                installed,
                work / "first" / expected_tarball_name,
            ],
            cwd=work,
            check=False,
            capture_output=True,
            text=True,
        )
        assert npm.returncode == 0, npm
        installed_package = installed / "node_modules/pi-development-system"
        try:
            installed_manifest = (installed_package / "package.json").read_bytes()
            installed_binary_mode = (installed_package / "pi" / NATIVE).stat().st_mode
        except OSError as exc:
            raise AssertionError(
                "npm did not install the package manifest or binary"
            ) from exc
        assert installed_manifest == content["package.json"][1]
        assert installed_binary_mode & stat.S_IXUSR

        wrong_tag = "development-system-v9999.0.0"
        pack("no-tag", supplied_tag=wrong_tag, error="refs/tags/")
        git(repo, "update-ref", f"refs/tags/{wrong_tag}", commit)
        pack("bad-version", supplied_tag=wrong_tag, error="versions do not match")
        pack(
            "no-checksum",
            supplied_checksum=work / "missing" / checksum.name,
            error="No such file",
        )
        checksum.write_text(f"{'0' * 64}  {archive.name}\n")
        pack("bad-checksum", error="native archive checksum mismatch")
        build_native(archive, checksum, "0" * len(commit), license_text)
        pack("bad-commit", error="SOURCE does not match the tagged commit")
        build_native(archive, checksum, commit, license_text, extra="../outside")
        pack("traversal", error="unexpected native archive member")
        assert not (work / "outside").exists()
        build_native(
            archive,
            checksum,
            commit,
            license_text,
            extra=f"{archive.name.removesuffix('.tar.gz')}/SOURCE",
        )
        pack("duplicate", error="duplicate native archive member")
        build_native(
            archive, checksum, commit, license_text, binary_type=tarfile.SYMTYPE
        )
        pack("symlink", error="unexpected native archive member")
        print("Pi pack fixture passed (not a native or Pi runtime smoke test)")


if __name__ == "__main__":
    run()
