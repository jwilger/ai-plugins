# ai-plugins — canonical command interface.
# Run inside the Nix devshell (`nix develop`), e.g. `just ci`.

set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

# Default: the full local gate (mirrors CI).
default: ci

# Full local quality gate.
ci: validate-marketplace github-actions hyprland-computer-control tiber-rust development-discipline-rust tiber-dashboard-smoke tiber-mutants pi-development-system-pack bats

# Build the guarded runtime and run offline Python/C checks without desktop input.
hyprland-computer-control:
    if [ "$(uname -s)" = Linux ]; then nix build --no-link .#hyprland-computer-control; else echo "Skipping Hyprland on Wayland runtime checks on non-Linux hosts."; fi

# The developer gate runs before every commit. It deliberately excludes
# acceptance, release, browser, mutation, and shell suites; CI owns those after
# the push. It still runs formatting, linting, and every Rust unit-test target.
pre-commit:
    bash scripts/run-pre-commit-gate.sh

# Validate GitHub Actions syntax and semantics used by repository tests.
github-actions:
    actionlint

# Rust gates for the tiber plugin workspace.
tiber-rust:
    CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-target}/tiber-plugin" cargo fmt --manifest-path plugins/tiber/rust/Cargo.toml --all --check
    CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-target}/tiber-plugin" cargo clippy --manifest-path plugins/tiber/rust/Cargo.toml --all-targets -- -D warnings
    CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-target}/tiber-plugin" cargo test --manifest-path plugins/tiber/rust/Cargo.toml -- --test-threads=1

# Rust gates for the development-discipline MCP coordinator.
development-discipline-rust:
    cargo fmt --manifest-path plugins/development-system/components/development-discipline/rust/Cargo.toml --all --check
    cargo clippy --manifest-path plugins/development-system/components/development-discipline/rust/Cargo.toml --all-targets -- -D warnings
    cargo test --manifest-path plugins/development-system/components/development-discipline/rust/Cargo.toml -- --test-threads=1

install-development-system-binaries *args:
    scripts/install-development-system-binaries.sh {{args}}

# Validate the Pi package closure and archive contract without release credentials.
pi-development-system-pack:
    python3 scripts/development-system/pi-pack-test.py

# Browser smoke coverage for the read-only tiber dashboard.
tiber-dashboard-smoke:
    scripts/evals/ensure-node-deps.sh
    CARGO_TARGET_DIR="$(realpath -m -- "${CARGO_TARGET_DIR:-target}/tiber-plugin")" node scripts/tiber/dashboard-smoke.mjs

# Mutation gate for the pure tiber core.
tiber-mutants:
    CARGO_MUTANTS_OUTPUT="${TMPDIR:-/tmp}/tiber-mutants" CARGO_TARGET_DIR="${CARGO_MUTANTS_TARGET_DIR:-${TMPDIR:-/tmp}/tiber-mutants-target}" cargo mutants --manifest-path plugins/tiber/rust/Cargo.toml --package tiber-core

# Run provider-backed promptfoo evals locally, upload/share the latest result,
# and print the share URL. This sends eval data to the configured promptfoo
# sharing service.
evals:
    #!/usr/bin/env bash
    set +e
    marker="$(mktemp)"
    trap 'rm -f "$marker"' EXIT
    touch "$marker"

    scripts/evals/run.sh
    status=$?
    if [ "$status" -eq 124 ] || [ "$status" -ge 128 ]; then
      exit "$status"
    fi

    fresh_artifacts=0
    for artifact in evals/out/results.json evals/out/report.html evals/out/results.junit.xml; do
      if [ -f "$artifact" ] && [ "$artifact" -nt "$marker" ]; then
        fresh_artifacts=1
      fi
    done

    share_status=0
    if [ "$fresh_artifacts" -eq 1 ]; then
      scripts/evals/share.sh
      share_status=$?
    else
      echo "Skipping promptfoo share because no fresh eval artifacts were generated." >&2
    fi

    if [ "$status" -ne 0 ]; then
      exit "$status"
    fi
    exit "$share_status"

# Shell / plugin-script tests (CI gate).
bats: terminal-review-tests
    scripts/evals/ensure-node-deps.sh
    bats $(find plugins scripts -name '*.bats' | sort)

# Separate CI runners keep the two measured slow suites off the same critical path.
bats-checkpoints: terminal-review-tests
    bats --timing scripts/tests/checkpoint-transitions.bats

terminal-review-tests:
    node --test scripts/tests/github-terminal-review.test.mjs scripts/tests/pi-reviewer-process.test.mjs scripts/tests/pi-terminal-review-request.test.mjs scripts/tests/terminal-review-scope.test.mjs scripts/tests/review-coordinator-client.test.mjs scripts/tests/review-assignment-journal.test.mjs

bats-startup:
    bats --timing scripts/tests/mcp-startup.bats

bats-other:
    scripts/evals/ensure-node-deps.sh
    bats --timing $(find plugins scripts -name '*.bats' ! -path 'scripts/tests/checkpoint-transitions.bats' ! -path 'scripts/tests/mcp-startup.bats' | sort)

# Install Lefthook-managed local checks and optional worktree bootstrap.
worktree-hooks:
    scripts/install-worktree-hooks.sh

# Shared lifecycle CLI.
[positional-arguments]
worktree *args:
    cargo run --quiet --manifest-path plugins/development-system/components/development-discipline/rust/Cargo.toml --bin development-discipline-mcp -- --worktree "$@"

worktree-teardown path claim head:
    just worktree finish {{quote(path)}} {{quote(claim)}} {{quote(head)}}

# Marketplace manifest + formatting validation.
validate-marketplace:
    python3 scripts/check-context-budgets.py
    scripts/evals/ensure-node-deps.sh
    jq empty .agents/plugins/marketplace.json
    find plugins -path '*/plugin.json' -exec jq empty {} \;
    bash scripts/validate-manifests.sh
    node scripts/validate-portable-plugin.mjs
    bash scripts/check-plugin-versions.sh
    bash scripts/check-model-routing-config.sh
    prettier --check "**/*.{json,md}"
