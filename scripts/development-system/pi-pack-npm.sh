#!/usr/bin/env bash
# The release job must verify the immutable release and its build attestation first.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
exec python3 - "$root" "${BASH_SOURCE[0]}" "$@" <<'PY'
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile


PACKAGE = "pi-development-system"
VERSION = "0.3.0"
PLUGIN = "plugins/development-system/"
BINARY = "development-discipline-mcp"
REPOSITORY = "https://github.com/jwilger/ai-plugins"
README = "scripts/development-system/pi-npm-readme.md"

# Keep the shared layout so relative references resolve without rewriting policy.
# Do not add whole directories: only the adapter decides what Pi discovers.
CLOSURE = """
LICENSE
plugin.json
bin/development-system
lib/installed-binary.sh
scripts/workflow.sh
scripts/record-checkpoint-failure.sh
scripts/checkpoint-operations.mjs
scripts/checkpoint-record.jq
scripts/check-architecture-policy.mjs
scripts/delivery-open-review.mjs
scripts/delivery-closure.mjs
scripts/delivery-ready-pull.mjs
scripts/delivery-repair-push.mjs
scripts/github-ready-creation.mjs
scripts/github-auto-merge.mjs
scripts/github-api.mjs
scripts/github-delivery-policy.mjs
scripts/github-legacy-readiness.mjs
scripts/github-review-readback.mjs
scripts/github-terminal-review.mjs
scripts/review-assignment-journal.mjs
scripts/review-coordinator-client.mjs
scripts/review-source-evidence.mjs
scripts/terminal-clean-evidence.mjs
scripts/terminal-receipt-publication.mjs
scripts/terminal-review-finalize.mjs
scripts/terminal-review-input.mjs
scripts/terminal-review-preflight.mjs
scripts/terminal-review-receipts.mjs
scripts/terminal-review-run.mjs
scripts/terminal-review-scope.mjs
scripts/terminal-review-step.mjs
scripts/transition-local-checkpoint.sh
scripts/write-local-checkpoint.sh
components/development-discipline/scripts/final-review-scope-hash.sh
schemas/project-config.schema.json
pi/extension.ts
pi/reviewer-process.mjs
pi/reviewer-rpc.mjs
pi/status.ts
pi/terminal-review-assignment.mjs
pi/terminal-review-command.ts
pi/terminal-review-request.mjs
pi/checkpoint-status/SKILL.md
skills/delivery/SKILL.md
components/babysit-pr/skills/babysit-pr/SKILL.md
skills/setup/SKILL.md
skills/engineering-standards/SKILL.md
skills/engineering-standards/references/architecture-policy.md
skills/worktrees/SKILL.md
skills/agentic-systems/SKILL.md
skills/agentic-systems/references/system-contracts.md
skills/agentic-systems/references/evaluation.md
skills/eval-case-reporting/SKILL.md
skills/model-routing/SKILL.md
skills/model-routing/references/runtime-mappings.md
skills/development-workflow/references/checkpoint-operations.md
skills/development-workflow/references/checkpoint-metadata.md
skills/development-workflow/references/checkpoint-compatibility.md
skills/development-workflow/references/checkpoint-ci.md
skills/delivery/references/pi.md
components/development-discipline/skills/ci-failure-follow-up/SKILL.md
components/development-discipline/skills/ci-failure-follow-up/references/trunk-wip-recovery.md
components/development-discipline/skills/delivery-workflow/SKILL.md
components/engineering-standards/skills/engineering-standards/SKILL.md
components/engineering-standards/skills/scaffold/SKILL.md
components/engineering-standards/skills/scaffold/references/playbook.md
components/worktrees/skills/setup/SKILL.md
components/worktrees/skills/setup/references/worktree-ready-setup.md
components/worktrees/scripts/worktree-ports.sh
components/worktrees/templates/bootstrap-worktree.sh
components/worktrees/templates/worktree-teardown.sh
components/agentic-systems-engineering/skills/scaffold-agentic-evals/SKILL.md
components/agentic-systems-engineering/skills/scaffold-agentic-evals/references/scaffold.md
components/agentic-systems-engineering/skills/evaluate-stochastic-systems/SKILL.md
components/agentic-systems-engineering/skills/evaluate-stochastic-systems/references/eval-design.md
components/agentic-systems-engineering/skills/agentic-delivery/SKILL.md
components/agentic-systems-engineering/skills/agentic-delivery/references/delivery.md
components/eval-case-reporter/skills/submit-eval-case/SKILL.md
components/eval-case-reporter/skills/submit-eval-case/references/scrubbing.md
""".split()


def git(root, *args):
    return subprocess.check_output(["git", "--no-replace-objects", "-C", root, *args])


def tagged_files(root, commit, paths):
    entries = git(root, "ls-tree", "-rz", "--full-tree", commit, "--", *paths)
    files = {}
    for entry in entries.split(b"\0")[:-1]:
        info, path = entry.decode().split("\t", 1)
        mode, kind, oid = info.split()
        if kind != "blob" or mode not in {"100644", "100755"}:
            raise ValueError(f"not a regular tagged file: {path}")
        files[path] = (int(mode[-3:], 8), git(root, "cat-file", "blob", oid))
    if set(files) != set(paths):
        raise ValueError(f"tagged file closure mismatch; missing: {', '.join(sorted(set(paths) - files.keys()))}")
    return files


def native_payload(archive, checksum, tag, commit, license_text):
    prefix = f"{tag}-linux-x86_64"
    if archive.name != f"{prefix}.tar.gz" or checksum.name != f"{archive.name}.sha256":
        raise ValueError("native archive/checksum filename does not match the tag")
    expected = re.fullmatch(rb"([0-9a-f]{64})  " + re.escape(os.fsencode(archive.name)) + rb"\n", checksum.read_bytes())
    if not expected:
        raise ValueError("invalid native archive checksum file")

    # Verify and parse the same bytes. Never extract archive paths or execute the binary.
    with tempfile.TemporaryFile() as copy, archive.open("rb") as original:
        shutil.copyfileobj(original, copy)
        copy.seek(0)
        digest = hashlib.file_digest(copy, "sha256").hexdigest()
        if digest.encode() != expected[1]:
            raise ValueError("native archive checksum mismatch")
        copy.seek(0)
        with tarfile.open(fileobj=copy, mode="r:gz") as tar:
            wanted = {f"{prefix}/{name}" for name in (BINARY, "LICENSE", "SOURCE")}
            seen = set()
            data = {}
            for member in tar:
                if member.name in seen:
                    raise ValueError(f"duplicate native archive member: {member.name!r}")
                seen.add(member.name)
                if member.name == prefix and member.isdir() and not member.size:
                    continue
                if member.name not in wanted or member.type != tarfile.REGTYPE:
                    raise ValueError(f"unexpected native archive member: {member.name!r}")
                if member.name == f"{prefix}/{BINARY}" and (not member.size or not member.mode & 0o111):
                    raise ValueError("native archive binary must be nonempty and executable")
                data[member.name] = tar.extractfile(member).read()
    if seen != wanted | {prefix}:
        raise ValueError("incomplete native archive layout")
    source = f"source={REPOSITORY}/tree/{tag}\ncommit={commit}\n".encode()
    if data[f"{prefix}/SOURCE"] != source:
        raise ValueError("native archive SOURCE does not match the tagged commit")
    if data[f"{prefix}/LICENSE"] != license_text:
        raise ValueError("native archive LICENSE does not match the tagged plugin")
    return data[f"{prefix}/{BINARY}"], digest


def json_file(value):
    return 0o644, (json.dumps(value, indent=2) + "\n").encode()


def write_package(output, files):
    output.mkdir(parents=True, exist_ok=True)
    artifact = output / f"{PACKAGE}-{VERSION}.tgz"
    with tempfile.NamedTemporaryFile(dir=output, delete=False) as raw:
        pending = Path(raw.name)
        try:
            # npm consumes this standard package/ layout; no npm invocation or lifecycle hooks.
            with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as compressed:
                with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as tar:
                    for path, (mode, data) in sorted(files.items()):
                        member = tarfile.TarInfo(f"package/{path}")
                        member.mode = mode
                        member.size = len(data)
                        tar.addfile(member, io.BytesIO(data))
            raw.flush()
            pending.chmod(0o644)
            pending.replace(artifact)
        finally:
            pending.unlink(missing_ok=True)
    return artifact


def main(root, recipe, tag, archive, checksum, output):
    if not re.fullmatch(r"development-system-v(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", tag):
        raise ValueError("expected development-system-v<major.minor.patch> tag")
    native_version = tag.removeprefix("development-system-v")
    commit = git(root, "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}").decode().strip()
    recipe_path = "scripts/development-system/pi-pack-npm.sh"
    tagged_recipe = tagged_files(root, commit, [recipe_path])[recipe_path][1]
    if Path(recipe).read_bytes() != tagged_recipe:
        raise ValueError("packer differs from the verified tag; run the packer from that tag's checkout")
    marketplace = ".agents/plugins/marketplace.json"
    snapshot = tagged_files(root, commit, [marketplace, README, *(PLUGIN + p for p in CLOSURE)])
    files = {path: snapshot[PLUGIN + path] for path in CLOSURE}
    plugin = json.loads(files["plugin.json"][1])
    marketplace_versions = [
        entry["version"] for entry in json.loads(snapshot[marketplace][1])["plugins"]
        if entry["name"] == "development-system"
    ]
    if plugin["name"] != "development-system" or plugin["version"] != native_version or marketplace_versions != [native_version]:
        raise ValueError("tag, plugin and marketplace versions do not match")
    binary, archive_digest = native_payload(archive, checksum, tag, commit, files["LICENSE"][1])
    files[f"pi/{BINARY}"] = (0o755, binary)
    files["README.md"] = snapshot[README]
    files["package.json"] = json_file({
        "name": PACKAGE,
        "version": VERSION,
        "description": "Experimental Development System for Pi",
        "license": plugin["license"],
        "author": plugin["author"],
        "keywords": ["pi-package"],
        "repository": {"type": "git", "url": f"git+{REPOSITORY}.git", "directory": PLUGIN.rstrip("/")},
        "os": ["linux"],
        "cpu": ["x64"],
        "peerDependencies": {"@earendil-works/pi-coding-agent": "*"},
        "pi": {"extensions": ["./pi/extension.ts"], "skills": []},
    })
    files["pi/native-release.json"] = json_file({
        "tag": tag,
        "commit": commit,
        "archive": archive.name,
        "archive_sha256": archive_digest,
        "binary_sha256": hashlib.sha256(binary).hexdigest(),
    })
    print(write_package(output, files))


if len(sys.argv) != 7:
    sys.exit("Usage: pi-pack-npm.sh <development-system-vX.Y.Z> <native-archive.tar.gz> <native-archive.tar.gz.sha256> <output-directory>")
try:
    main(sys.argv[1], sys.argv[2], sys.argv[3], *map(Path, sys.argv[4:]))
except (ValueError, KeyError, OSError, EOFError, tarfile.TarError, subprocess.CalledProcessError) as error:
    sys.exit(f"pi-pack-npm: {error}")
PY
