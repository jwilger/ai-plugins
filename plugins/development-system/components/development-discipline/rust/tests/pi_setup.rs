use std::{
    fs,
    io::Write,
    os::unix::{
        ffi::OsStrExt,
        fs::{FileTypeExt, PermissionsExt},
    },
    path::Path,
    process::{Command, Output, Stdio},
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use tempfile::TempDir;

const PI: &[&str] = &["--service", "plugin-advisory", "--harness", "pi"];
const CODEX: &[&str] = &["--service", "plugin-advisory"];
const PROPOSAL: &str = "schema_version = 3\n[scopes.source]\ncategory = 'source'\ninclude = ['src/**']\n[commands.test]\nargv = ['true']\ncapability = 'tests'\nnetwork = 'denied'\n";
const CONFIG: &str = ".development-system.toml";

fn binary(cwd: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_development-discipline-mcp"));
    command
        .current_dir(cwd)
        .env_remove("DEVELOPMENT_SYSTEM_SERVICE")
        .env_remove("PLUGIN_ROOT")
        .env_remove("LEFTHOOK_CONFIG");
    command
}

fn git(cwd: &Path, args: &[&str]) {
    let output = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .output()
        .expect("run git");
    assert!(output.status.success(), "git {args:?}: {output:?}");
}

fn repository() -> TempDir {
    let root = TempDir::new().expect("temporary checkout");
    git(root.path(), &["init", "--quiet"]);
    root
}

fn setup_call(cwd: &Path, launch: &[&str], tool: &str, arguments: &Value) -> Value {
    setup_call_with(binary(cwd), launch, tool, arguments)
}

fn setup_call_with(mut command: Command, launch: &[&str], tool: &str, arguments: &Value) -> Value {
    let request = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": tool, "arguments": arguments }
    });
    let mut child = command
        .args(launch)
        .env("DEVELOPMENT_SYSTEM_SERVICE", "workspace-reader")
        .env("DEVELOPMENT_SYSTEM_HARNESS", "codex")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start MCP server");
    writeln!(child.stdin.take().expect("stdin"), "{request}").expect("send request");
    let output = child.wait_with_output().expect("receive response");
    assert!(output.status.success(), "{output:?}");
    serde_json::from_slice(&output.stdout).expect("JSON-RPC response")
}

fn proposal() -> Value {
    json!({
        "proposed_configuration": PROPOSAL,
        "pre_commit_command_ids": ["test"],
        "pre_push_command_ids": ["test"]
    })
}

fn preview(cwd: &Path, launch: &[&str], arguments: &Value) -> Value {
    let response = setup_call(cwd, launch, "setup.preview", arguments);
    let result = &response["result"]["structuredContent"];
    assert!(result.is_object(), "{response}");
    result.clone()
}

#[test]
fn delivery_task_snapshot_requires_the_exact_task_and_remote() {
    let root = repository();
    let remote = TempDir::new().unwrap();
    git(remote.path(), &["init", "--bare", "--quiet"]);
    let origin = remote.path().to_str().unwrap();
    git(root.path(), &["remote", "add", "origin", origin]);
    git(root.path(), &["config", "user.name", "Fixture"]);
    git(
        root.path(),
        &["config", "user.email", "fixture@example.invalid"],
    );
    git(root.path(), &["config", "commit.gpgsign", "false"]);
    fs::write(root.path().join("README.md"), "fixture\n").unwrap();
    let policy = root.path().join(".tiber.toml");
    fs::write(&policy, "[final_review]\nminimum_clean_reviews = 2\n").unwrap();
    git(root.path(), &["add", "README.md", ".tiber.toml"]);
    git(root.path(), &["commit", "-m", "Fixture"]);
    tiber_git::init_repository_at(root.path()).unwrap();
    let task = tiber_git::create_task_at(root.path(), "Delivery snapshot fixture").unwrap();
    tiber_git::transition_task_at(root.path(), &task.path, "in-progress").unwrap();
    let stem = Path::new(&task.path).file_stem().unwrap().to_str().unwrap();
    let (id, _) = stem.split_at(13);
    let url = "https://github.com/fixture/review/pull/22";
    let read = |task, remote| {
        binary(root.path())
            .args(["--delivery-task-snapshot", task, remote])
            .output()
            .unwrap()
    };
    let unlinked = read(id, origin);
    assert!(unlinked.status.success(), "{unlinked:?}");
    let snapshot: Value = serde_json::from_slice(&unlinked.stdout).unwrap();
    assert!(snapshot["pr_url"].is_null());
    let mut link = binary(root.path())
        .arg("--publish-delivery-pull-link")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    serde_json::to_writer(
        link.stdin.take().unwrap(),
        &json!({
            "task_id": id, "task_stem": stem, "revision": snapshot["revision"],
            "origin": origin, "pr_url": url,
        }),
    )
    .unwrap();
    let linked = link.wait_with_output().unwrap();
    assert!(linked.status.success(), "{linked:?}");
    let result = read(id, origin);
    assert!(result.status.success(), "{result:?}");
    let snapshot: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(snapshot["pr_url"], url);
    assert_eq!(snapshot["stem"], stem);
    assert_eq!(snapshot["status"], "in-progress");
    assert_eq!(snapshot["ci_recovery_hold"], false);
    assert_eq!(snapshot["minimum_clean_reviews"], 2);
    assert!(snapshot.get("origin").is_none());
    fs::write(&policy, "[final_review]\nminimum_clean_reviews = 0\n").unwrap();
    assert!(
        !read(id, origin).status.success(),
        "uncommitted policy reduction"
    );
    fs::write(&policy, "[final_review]\nminimum_clean_reviews = 2\n").unwrap();
    let receipt = |review_id| {
        binary(root.path())
            .args(["--delivery-task-snapshot", id, origin, review_id])
            .output()
            .unwrap()
    };
    let missing = receipt("review-1");
    assert!(missing.status.success(), "{missing:?}");
    assert_eq!(
        serde_json::from_slice::<Value>(&missing.stdout).unwrap(),
        json!({
            "task": snapshot,
            "receipt": null,
            "in_current_clean_streak": false,
        })
    );
    let head = Command::new("git")
        .current_dir(root.path())
        .args(["rev-parse", "HEAD"])
        .output()
        .unwrap();
    assert!(head.status.success());
    let head = std::str::from_utf8(&head.stdout).unwrap().trim();
    let mut publication = json!({
        "task_id": id, "task_stem": stem, "revision": snapshot["revision"],
        "origin": origin, "pr_url": url,
        "intent": {
            "review_id": "review-1", "reviewer_identity": "independent-fixture",
            "requested_scope": [":(literal)README.md"],
            "requested_verification_scope": [":(literal)README.md"],
            "commit_range": format!("{head}..{head}"), "outcome": "clean",
            "evidence": "fixture evidence", "timestamp": "2026-11-26T12:00:00.000Z"
        }
    });
    let publish = |payload: &Value| {
        let mut child = binary(root.path())
            .arg("--publish-delivery-review")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        serde_json::to_writer(child.stdin.take().unwrap(), payload).unwrap();
        child.wait_with_output().unwrap()
    };
    let wrong = "https://github.com/fixture/review/pull/21";
    publication["pr_url"] = json!(wrong);
    let rejected = publish(&publication);
    assert!(!rejected.status.success());
    assert!(!String::from_utf8_lossy(&rejected.stderr).contains(wrong));
    publication["pr_url"] = json!(url);
    let saved = publish(&publication);
    assert!(saved.status.success(), "{saved:?}");
    let observation = receipt("review-1");
    assert!(observation.status.success(), "{observation:?}");
    let observation: Value = serde_json::from_slice(&observation.stdout).unwrap();
    assert_eq!(observation["receipt"]["evidence"], "fixture evidence");
    assert_eq!(
        observation["receipt"]["timestamp"],
        publication["intent"]["timestamp"]
    );
    assert_eq!(
        observation["receipt"]["reviewer_type"],
        "independent-final-review"
    );
    assert_eq!(
        observation["receipt"]["requested_scope"],
        publication["intent"]["requested_scope"]
    );
    assert_eq!(
        observation["receipt"]["requested_verification_scope"],
        publication["intent"]["requested_verification_scope"]
    );
    assert_eq!(observation["in_current_clean_streak"], true);
    assert_ne!(observation["task"]["revision"], snapshot["revision"]);
    assert!(!publish(&publication).status.success(), "stale board fence");
    publication["revision"] = observation["task"]["revision"].clone();
    assert!(publish(&publication).status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&receipt("review-1").stdout).unwrap(),
        observation,
        "same receipt and board revision"
    );
    let invalid = receipt("--flag/path");
    assert_eq!(invalid.status.code(), Some(2));
    assert!(invalid.stdout.is_empty());
    let wrong_origin = read(id, "https://example.invalid/unrelated.git");
    assert!(!wrong_origin.status.success());
    assert!(wrong_origin.stdout.is_empty());
    let nickname = read("delivery-snapshot-fixture", origin);
    assert_eq!(nickname.status.code(), Some(2));
    assert!(nickname.stdout.is_empty());
}

#[test]
fn pi_setup_ignores_codex_configuration_but_still_installs_approved_hooks() {
    let root = repository();
    let root = root.path();
    let codex = root.join(".codex/config.toml");
    fs::create_dir(root.join(".codex")).expect("Codex directory");
    let legacy = "# >>> development-system MCP servers >>>\n[mcp_servers.tiber]\ncommand = 'old'\n# <<< development-system MCP servers <<<\n";
    fs::write(&codex, legacy).expect("legacy MCP configuration");
    git(root, &["add", ".codex/config.toml"]);
    git(
        root,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.test",
            "commit",
            "--quiet",
            "--no-gpg-sign",
            "-m",
            "Track Codex configuration",
        ],
    );

    let mut arguments = proposal();
    let linked = TempDir::new().expect("linked checkout parent");
    let linked_checkout = linked.path().join("checkout");
    git(
        root,
        &[
            "worktree",
            "add",
            "--detach",
            linked_checkout.to_str().expect("checkout path"),
        ],
    );
    let linked_rejection = setup_call(&linked_checkout, PI, "setup.preview", &arguments);
    assert!(linked_rejection["error"]["message"]
        .as_str()
        .expect("primary checkout error")
        .starts_with("development_system.setup_primary_checkout_required"));

    fs::write(root.join(".codex/other-file"), "other repository evidence")
        .expect("unrelated file in Codex directory");
    let codex_preview = preview(root, CODEX, &arguments);
    assert_eq!(codex_preview["legacy_mcp_block_removal"], true);
    let pi_preview = preview(root, PI, &arguments);
    assert_eq!(pi_preview["legacy_mcp_block_removal"], false);
    assert_eq!(pi_preview["repository_files"], json!([".codex/other-file"]));

    let malformed = format!("invalid = [\n{legacy}");
    fs::write(&codex, &malformed).expect("modify tracked Codex configuration");
    let codex_rejection = setup_call(root, CODEX, "setup.preview", &arguments);
    assert!(codex_rejection["error"]["message"]
        .as_str()
        .expect("Codex configuration error")
        .starts_with("development_system.setup_harness_configuration_invalid"));
    assert_eq!(preview(root, PI, &arguments), pi_preview);

    arguments["preview_identity"] = pi_preview["preview_identity"].clone();
    let unconfirmed = setup_call(root, PI, "setup.apply", &arguments);
    assert_eq!(
        unconfirmed["error"]["message"],
        "development_system.setup_confirmation_required"
    );
    assert!(!root.join(CONFIG).exists());
    arguments["confirmed"] = json!(true);
    let applied = setup_call(root, PI, "setup.apply", &arguments);
    let result = &applied["result"]["structuredContent"];
    assert_eq!(result["applied"], true, "{applied}");
    assert_eq!(
        result["harness_configuration"],
        json!({"harness":"pi","mcp_settings_changed":false})
    );
    assert_eq!(
        fs::read_to_string(root.join(CONFIG)).expect("project configuration"),
        PROPOSAL
    );
    assert_eq!(
        fs::read_to_string(codex).expect("Codex configuration"),
        malformed
    );
    assert!(!root.join(".mcp.json").exists());
    for hook in ["pre-commit", "pre-push"] {
        assert!(root.join(".git/hooks").join(hook).is_file());
    }
}

#[test]
fn setup_approvals_are_harness_bound_and_pi_rechecks_shared_evidence() {
    let root = repository();
    let root = root.path();
    let mut arguments = proposal();
    let pi = preview(root, PI, &arguments);
    let codex = preview(root, CODEX, &arguments);
    let pi_digest = pi["preview_identity"]
        .as_str()
        .and_then(|identity| identity.strip_prefix("pi:"))
        .expect("Pi approval namespace");
    assert_ne!(Some(pi_digest), codex["preview_identity"].as_str());

    arguments["confirmed"] = json!(true);
    for (launch, approval, claimed_harness) in [(PI, &codex, "codex"), (CODEX, &pi, "pi")] {
        arguments["preview_identity"] = approval["preview_identity"].clone();
        arguments["harness"] = json!(claimed_harness);
        let response = setup_call(root, launch, "setup.apply", &arguments);
        assert_eq!(
            response["error"]["message"],
            "development_system.setup_preview_stale"
        );
    }
    arguments
        .as_object_mut()
        .expect("arguments")
        .remove("harness");
    arguments["preview_identity"] = pi["preview_identity"].clone();
    fs::write(root.join("new-file"), "new evidence").expect("project evidence");
    let response = setup_call(root, PI, "setup.apply", &arguments);
    assert_eq!(
        response["error"]["message"],
        "development_system.setup_preview_stale"
    );
    assert!(!root.join(CONFIG).exists());
    assert!(!root.join("lefthook.yml").exists());

    arguments["proposed_configuration"] =
        json!(format!("{PROPOSAL}\n[final_review]\nunknown = true\n"));
    let response = setup_call(root, PI, "setup.preview", &arguments);
    assert!(response["error"]["message"]
        .as_str()
        .expect("policy error")
        .starts_with("model_config_unknown_final_review_key"));
}

#[test]
fn pi_setup_rejects_all_discovered_local_lefthook_configurations() {
    let parents = TempDir::new().expect("parent directory");
    let checkout = parents.path().join("checkout");
    fs::create_dir(&checkout).expect("checkout directory");
    let root = checkout.as_path();
    git(root, &["init", "--quiet"]);
    // Lefthook searches its Git root, not the parent or a nested project directory.
    fs::write(parents.path().join("lefthook-local.yml"), "pre-commit: {}")
        .expect("parent config is not discovered");
    fs::create_dir(root.join("subdir")).expect("nested directory");
    fs::write(root.join("subdir/lefthook-local.yml"), "pre-commit: {}")
        .expect("nested config is not discovered");
    fs::create_dir(root.join(".config")).expect("Lefthook config directory");
    fs::write(root.join(".git/info/exclude"), "*lefthook-local.*\n")
        .expect("keep local configuration outside Git evidence");
    let mut arguments = proposal();
    arguments["replace_lefthook"] = json!(true);
    arguments["preview_identity"] = preview(root, PI, &arguments)["preview_identity"].clone();
    arguments["confirmed"] = json!(true);

    for name in [
        "lefthook-local",
        ".lefthook-local",
        ".config/lefthook-local",
    ] {
        for extension in ["yml", "yaml", "json", "jsonc", "toml"] {
            let relative = format!("{name}.{extension}");
            let overlay = root.join(&relative);
            fs::write(&overlay, "").expect("local overlay");
            for tool in ["setup.preview", "setup.apply"] {
                let response = setup_call(root, PI, tool, &arguments);
                assert_eq!(
                    response["error"]["message"],
                    format!("development_system.setup_lefthook_local_config_unsupported path={relative}"),
                    "{response}"
                );
            }
            fs::remove_file(overlay).expect("remove local overlay");
        }
    }
    fs::remove_dir(root.join(".config")).expect("remove empty config directory");
    std::os::unix::fs::symlink(parents.path(), root.join(".config"))
        .expect("config directory symlink");
    let response = setup_call(root, PI, "setup.preview", &arguments);
    assert_eq!(
        response["error"]["message"],
        "development_system.setup_lefthook_local_config_unsupported path=.config/lefthook-local.yml",
        "{response}"
    );
    fs::remove_file(root.join(".config")).expect("remove config directory symlink");

    let override_path = "subdir/lefthook-local.yml";
    for tool in ["setup.preview", "setup.apply"] {
        let mut command = binary(root);
        command.env("LEFTHOOK_CONFIG", override_path);
        let response = setup_call_with(command, PI, tool, &arguments);
        assert_eq!(
            response["error"]["message"],
            "development_system.setup_lefthook_config_override_unsupported env=LEFTHOOK_CONFIG",
            "{response}"
        );
    }
    assert!(!root.join(CONFIG).exists());
    assert!(!root.join("lefthook.yml").exists());
    assert!(!root.join(".git/hooks/pre-commit").exists());
}

#[test]
fn pi_setup_rejects_all_alternate_main_lefthook_configurations() {
    let root = repository();
    let root = root.path();
    fs::create_dir(root.join(".config")).expect("Lefthook config directory");
    fs::write(root.join(".git/info/exclude"), "*lefthook.*\n")
        .expect("keep alternate configs outside Git evidence");
    let mut arguments = proposal();
    arguments["replace_lefthook"] = json!(true);
    arguments["preview_identity"] = preview(root, PI, &arguments)["preview_identity"].clone();
    arguments["confirmed"] = json!(true);

    for name in ["lefthook", ".lefthook", ".config/lefthook"] {
        for extension in ["yml", "yaml", "json", "jsonc", "toml"] {
            let relative = format!("{name}.{extension}");
            if relative == "lefthook.yml" {
                continue;
            }
            let alternate = root.join(&relative);
            fs::write(&alternate, "").expect("alternate main config");
            for tool in ["setup.preview", "setup.apply"] {
                let response = setup_call(root, PI, tool, &arguments);
                assert_eq!(
                    response["error"]["message"],
                    format!(
                        "development_system.setup_lefthook_main_config_unsupported path={relative}"
                    ),
                    "{response}"
                );
            }
            assert!(!root.join("lefthook.yml").exists());
            fs::remove_file(alternate).expect("remove alternate main config");
        }
    }
    assert!(!root.join(CONFIG).exists());
    assert!(!root.join(".git/hooks/pre-commit").exists());
}

#[test]
fn pi_setup_bounds_proposed_toml_and_generated_hook_yaml() {
    let root = repository();
    let root = root.path();
    let limit = 256 * 1024;
    let comment = format!("{PROPOSAL}#");
    let mut arguments = proposal();
    let at_limit = format!("{comment}{}", " ".repeat(limit - comment.len()));
    arguments["proposed_configuration"] = json!(at_limit);
    let approved = preview(root, PI, &arguments);
    arguments["preview_identity"] = approved["preview_identity"].clone();
    arguments["confirmed"] = json!(true);
    assert!(approved["preview_identity"].is_string());

    // The long argument is emitted into both hooks, exceeding the limit even
    // though the TOML containing it is well within the limit.
    let long_argument = "x".repeat(limit / 2);
    let oversized_hooks = PROPOSAL.replace("['true']", &format!("['true', '{long_argument}']"));
    assert!(oversized_hooks.len() < limit);
    for (configuration, error) in [
        (
            format!("{at_limit} "),
            "development_system.setup_proposed_configuration_too_large max_bytes=262144",
        ),
        (
            oversized_hooks,
            "development_system.setup_lefthook_configuration_too_large max_bytes=262144",
        ),
    ] {
        arguments["proposed_configuration"] = json!(configuration);
        for tool in ["setup.preview", "setup.apply"] {
            let response = setup_call(root, PI, tool, &arguments);
            assert_eq!(response["error"]["message"], error, "{response}");
        }
        // The size gates must not change the existing Codex preview behavior.
        let codex = preview(root, CODEX, &arguments);
        assert!(codex["preview_identity"].is_string());
    }
    assert!(!root.join(CONFIG).exists());
    assert!(!root.join("lefthook.yml").exists());
    assert!(!root.join(".git/hooks/pre-commit").exists());
}

#[test]
fn pi_setup_bounds_both_existing_configuration_snapshots() {
    let root = repository();
    let root = root.path();
    for (relative, expected_error) in [
        (CONFIG, "development_system.setup_read_failed"),
        (
            "lefthook.yml",
            "development_system.setup_lefthook_read_failed path=lefthook.yml",
        ),
    ] {
        let path = root.join(relative);
        fs::File::create(&path)
            .expect("configuration file")
            .set_len(256 * 1024 + 1)
            .expect("oversized configuration");
        let response = setup_call(root, PI, "setup.preview", &proposal());
        let message = response["error"]["message"].as_str().expect("read error");
        assert!(message.starts_with(expected_error), "{response}");
        assert!(message.contains("too large"), "{response}");
        fs::remove_file(path).expect("remove oversized file");
    }
}

#[test]
fn pi_setup_rechecks_local_overlay_after_approval_evidence_is_read() {
    let root = repository();
    let root = root.path();
    let installer = failing_installer("printf ran > installer-ran");
    write_executable(
        &installer.path().join("git"),
        "#!/bin/sh\nif [ \"$*\" = 'rev-parse --verify HEAD' ]; then : > lefthook-local.yml; fi\nPATH=${PATH#*:} exec git \"$@\"\n",
    );
    let response = apply_with_installer(root, &installer);
    assert_eq!(
        response["error"]["message"],
        "development_system.setup_lefthook_local_config_unsupported path=lefthook-local.yml",
        "{response}"
    );
    assert!(root.join("lefthook-local.yml").is_file());
    assert!(!root.join("installer-ran").exists());
    assert!(!root.join("lefthook.yml").exists());
    assert!(!root.join(CONFIG).exists());
}

#[test]
fn pi_setup_does_not_follow_hook_symlink_created_after_path_validation() {
    let root = repository();
    let root = root.path();
    fs::write(root.join("other-config"), "pre-commit: {}\n").expect("unapproved hook config");
    let bin = TempDir::new().expect("temporary fixture directory");
    write_executable(
        &bin.path().join("git"),
        "#!/bin/sh\nif [ \"$1\" = ls-files ]; then ln -s other-config lefthook.yml; fi\nPATH=${PATH#*:} exec git \"$@\"\n",
    );
    let response = setup_call_with(
        binary_with_path(root, bin.path()),
        PI,
        "setup.preview",
        &proposal(),
    );
    assert!(root.join("lefthook.yml").is_symlink());
    assert!(
        response["error"]["message"]
            .as_str()
            .is_some_and(|message| message
                .starts_with("development_system.setup_lefthook_read_failed path=lefthook.yml")),
        "{response}"
    );
}

#[test]
fn pi_installer_gets_an_absolute_pin_and_rolls_back_on_a_late_overlay() {
    let installer = failing_installer(
        "test \"$LEFTHOOK_CONFIG\" = \"$PWD/lefthook.yml\" || exit 18\nprintf pinned > installer-ran\n: > .lefthook-local.yaml\nexit 0",
    );
    write_executable(
        &installer.path().join("nix"),
        "#!/bin/sh\ntest \"$1 $2\" = 'develop -c' || exit 19\nshift 2\nLEFTHOOK_CONFIG=other-config exec \"$@\"\n",
    );
    for use_nix in [false, true] {
        let root = repository();
        let root = root.path();
        if use_nix {
            fs::write(root.join("flake.nix"), "").expect("route through fixture devshell");
        }
        let old_hooks = b"pre-commit: {}\r\n";
        fs::write(root.join("lefthook.yml"), old_hooks).expect("old hooks");
        let response = apply_with_installer(root, &installer);
        assert_eq!(
            fs::read(root.join("installer-ran")).expect("pinned child ran"),
            b"pinned"
        );
        assert_eq!(
            response["error"]["message"],
            "development_system.setup_lefthook_local_config_unsupported path=.lefthook-local.yaml git_hooks_may_have_changed=true",
            "{response}"
        );
        assert_eq!(
            fs::read(root.join("lefthook.yml")).expect("restored hooks"),
            old_hooks
        );
        assert!(!root.join(CONFIG).exists());
    }
}

#[test]
fn setup_does_not_replace_invalid_utf8_lefthook_without_replacement_approval() {
    let root = repository();
    let root = root.path();
    let hooks = root.join("lefthook.yml");
    // Ignore the file so repository inventory and diff cannot catch the change.
    fs::write(root.join(".git/info/exclude"), "/lefthook.yml\n")
        .expect("ignore hook configuration");
    let mut arguments = proposal();
    let absent = preview(root, PI, &arguments);
    assert_eq!(absent["lefthook_configuration_state"], "absent");
    arguments["preview_identity"] = absent["preview_identity"].clone();
    arguments["confirmed"] = json!(true);

    let original = b"# existing hooks\xff\n";
    fs::write(&hooks, original).expect("non-UTF-8 hook configuration");
    let installer = failing_installer("printf ran > installer-ran");
    let apply = |harness, arguments: &Value| {
        setup_call_with(
            binary_with_path(root, installer.path()),
            harness,
            "setup.apply",
            arguments,
        )
    };
    let response = apply(PI, &arguments);
    assert!(!root.join("installer-ran").exists(), "{response}");
    for response in [response, setup_call(root, PI, "setup.preview", &arguments)] {
        assert!(
            response["error"]["message"]
                .as_str()
                .is_some_and(|message| message.starts_with(
                    "development_system.setup_lefthook_read_failed path=lefthook.yml"
                )),
            "{response}"
        );
    }

    let codex = preview(root, CODEX, &arguments);
    assert_eq!(codex["lefthook_configuration_state"], "conflict");
    arguments["preview_identity"] = codex["preview_identity"].clone();
    let response = apply(CODEX, &arguments);
    assert_eq!(
        response["error"]["message"],
        "development_system.setup_lefthook_conflict replace_lefthook_required=true"
    );
    assert!(!root.join("installer-ran").exists());
    assert_eq!(
        fs::read(hooks).expect("untouched hook configuration"),
        original
    );
    assert!(!root.join(CONFIG).exists());
}

fn failing_installer(body: &str) -> TempDir {
    let bin = TempDir::new().expect("temporary installer directory");
    let installer = bin.path().join("lefthook");
    write_executable(&installer, &format!("#!/bin/sh\n{body}\nexit 17\n"));
    bin
}

fn write_executable(path: &Path, script: &str) {
    fs::write(path, script).expect("write fixture script");
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).expect("executable script");
}

fn apply_with_installer(root: &Path, installer: &TempDir) -> Value {
    let mut arguments = proposal();
    arguments["replace_lefthook"] = json!(true);
    arguments["preview_identity"] = preview(root, PI, &arguments)["preview_identity"].clone();
    arguments["confirmed"] = json!(true);
    setup_call_with(
        binary_with_path(root, installer.path()),
        PI,
        "setup.apply",
        &arguments,
    )
}

fn binary_with_path(root: &Path, first: &Path) -> Command {
    let mut command = binary(root);
    let path = std::env::var_os("PATH").expect("PATH");
    command.env(
        "PATH",
        std::env::join_paths(
            std::iter::once(first.to_path_buf()).chain(std::env::split_paths(&path)),
        )
        .expect("fixture PATH"),
    );
    command
}

fn apply_with_manual_edit(root: &Path, installer_exit: u8, edit: impl FnOnce()) -> Value {
    let installer = failing_installer(&format!(
        "touch installer-ready\nfor i in $(seq 500); do\n  if test -f manual-edit-done; then exit {installer_exit}; fi\n  sleep 0.01\ndone"
    ));
    std::thread::scope(|scope| {
        let apply = scope.spawn(|| apply_with_installer(root, &installer));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !root.join("installer-ready").is_file() {
            assert!(Instant::now() < deadline, "installer did not start");
            std::thread::sleep(Duration::from_millis(10));
        }
        edit();
        fs::write(root.join("manual-edit-done"), "").expect("release installer");
        apply.join().expect("apply response")
    })
}

#[test]
fn pi_setup_refuses_stale_apply_after_manual_config_overwrite_during_install() {
    for existing in [None, Some("schema_version = 3\n"), Some(PROPOSAL)] {
        let root = repository();
        let root = root.path();
        let config = root.join(CONFIG);
        let hooks = root.join("lefthook.yml");
        if let Some(existing) = existing {
            fs::write(&config, existing).expect("original configuration");
        }
        let original_hooks = b"pre-commit: {}\r\n";
        fs::write(&hooks, original_hooks).expect("original hooks");
        let manual = b"# manual save\nschema_version = 3\n";
        let response = apply_with_manual_edit(root, 0, || {
            fs::write(&config, manual).expect("manual configuration edit");
        });
        assert_eq!(fs::read(config).expect("preserved manual config"), manual);
        assert_eq!(fs::read(hooks).expect("restored hooks"), original_hooks);
        assert_eq!(
            response["error"]["message"],
            "development_system.setup_preview_stale path=.development-system.toml git_hooks_may_have_changed=true",
            "{response}"
        );
    }
}

#[test]
fn pi_setup_preserves_hook_edit_through_an_open_descriptor_during_install() {
    use std::io::Write;

    let root = repository();
    let root = root.path();
    let hooks = root.join("lefthook.yml");
    fs::write(&hooks, b"pre-commit: {}\n").expect("original hooks");
    let mut old_file = fs::OpenOptions::new()
        .append(true)
        .open(&hooks)
        .expect("open hooks before setup");
    let response = apply_with_manual_edit(root, 0, || {
        old_file.write_all(b"# manual save\n").expect("save edit");
    });
    assert_eq!(
        response["error"]["message"],
        "development_system.setup_preview_stale path=lefthook.yml git_hooks_may_have_changed=true",
        "{response}"
    );
    assert_eq!(
        fs::read(&hooks).expect("preserved edited hooks"),
        b"pre-commit: {}\n# manual save\n"
    );
    assert!(!root.join(CONFIG).exists());
}

#[test]
fn pi_setup_preserves_manual_hook_overwrite_on_rollback_during_install() {
    for existing in [true, false] {
        let root = repository();
        let root = root.path();
        let hooks = root.join("lefthook.yml");
        let original = b"# original hooks\r\npre-commit: {}";
        if existing {
            fs::write(&hooks, original).expect("original hooks");
        }
        let manual = b"# manual save\npre-push: {}\n";
        let response = apply_with_manual_edit(root, 17, || {
            fs::write(&hooks, manual).expect("overwrite published hooks in place");
        });
        assert_eq!(fs::read(hooks).expect("preserved manual hooks"), manual);
        assert!(!root.join(CONFIG).exists());
        let message = response["error"]["message"]
            .as_str()
            .expect("rollback conflict");
        let conflict = "development_system.setup_lefthook_install_failed git_hooks_may_have_changed=true; development_system.setup_rollback_failed path=lefthook.yml source=development_system.setup_preview_stale";
        if existing {
            let (error, backup) = message.rsplit_once(" backup=").expect("recovery path");
            assert_eq!(error, conflict);
            assert_eq!(fs::read(backup).expect("recoverable original"), original);
        } else {
            assert_eq!(message, conflict);
        }
    }
}

#[test]
fn pi_installer_failure_preserves_exact_files_and_removes_new_hook_configuration() {
    let installer = failing_installer("printf 'partial hook' > .git/hooks/pre-commit");
    for existing in [true, false] {
        let root = repository();
        let root = root.path();
        let config = root.join(CONFIG);
        let hooks = root.join("lefthook.yml");
        let old_config = b"# Existing configuration\r\nschema_version = 3\r\n\r\n";
        let old_hooks = b"# Existing hook configuration\r\npre-commit: {}";
        if existing {
            fs::write(&config, old_config).expect("existing configuration");
            fs::write(&hooks, old_hooks).expect("existing hook configuration");
            fs::set_permissions(&hooks, fs::Permissions::from_mode(0o640)).expect("hook mode");
        }
        let response = apply_with_installer(root, &installer);
        assert_eq!(
            response["error"]["message"],
            "development_system.setup_lefthook_install_failed git_hooks_may_have_changed=true",
            "{response}"
        );
        assert_eq!(
            fs::read(root.join(".git/hooks/pre-commit")).expect("partially installed hook"),
            b"partial hook"
        );
        if existing {
            assert_eq!(
                fs::read(&config).expect("retained configuration"),
                old_config
            );
            assert_eq!(
                fs::read(&hooks).expect("restored hook configuration"),
                old_hooks
            );
            assert_eq!(
                fs::metadata(&hooks)
                    .expect("hook metadata")
                    .permissions()
                    .mode()
                    & 0o777,
                0o640
            );
        } else {
            assert!(!config.exists());
            assert!(!hooks.exists());
        }
        assert!(!fs::read_dir(root)
            .expect("checkout entries")
            .any(|entry| entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .starts_with(".development-system-setup-")));
    }
}

#[test]
fn pi_installer_rollback_failure_reports_where_original_hooks_are_retained() {
    let root = repository();
    let original = b"pre-push: {}\r\n";
    fs::write(root.path().join("lefthook.yml"), original).expect("existing hook configuration");
    let installer = failing_installer("rm lefthook.yml && mkdir lefthook.yml");
    let response = apply_with_installer(root.path(), &installer);
    let message = response["error"]["message"]
        .as_str()
        .expect("rollback error");
    assert!(message.starts_with("development_system.setup_lefthook_install_failed git_hooks_may_have_changed=true; development_system.setup_rollback_failed path=lefthook.yml"), "{message}");
    let (_, backup) = message.rsplit_once(" backup=").expect("backup path");
    assert_eq!(
        fs::read(backup).expect("retained hook configuration"),
        original
    );
    assert!(!root.path().join(CONFIG).exists());
}

fn feature_probe(mut command: Command) -> Output {
    let mut child = command
        .arg("--project-features")
        .env("DEVELOPMENT_SYSTEM_SERVICE", "invalid-override")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("probe project features");
    let deadline = Instant::now() + Duration::from_secs(5);
    while child.try_wait().expect("poll probe").is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            child.wait().expect("reap timed-out probe");
            panic!("project feature probe blocked");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    child.wait_with_output().expect("read probe output")
}

#[test]
fn project_features_is_read_only_and_uses_the_git_top_level() {
    let root = repository();
    let nested = root.path().join("deep");
    fs::create_dir(&nested).expect("nested directory");
    let config = root.path().join(CONFIG);
    let probe = || {
        let output = feature_probe(binary(&nested));
        assert!(output.status.success(), "{output:?}");
        assert!(output.stderr.is_empty(), "{output:?}");
        let value: Value = serde_json::from_slice(&output.stdout).expect("read feature JSON");
        assert_eq!(output.stdout, format!("{value}\n").into_bytes());
        value
    };
    let disabled = json!({"tiber":false,"agentic_systems":false,"eval_case_reporting":false,"event_modeling":false});
    assert_eq!(
        probe(),
        json!({"configuration":"absent","features":disabled})
    );
    assert!(!config.exists());
    fs::write(&config, PROPOSAL).expect("valid configuration without features");
    assert_eq!(
        probe(),
        json!({"configuration":"configured","features":disabled})
    );
    let enabled = format!(
        "{PROPOSAL}\n[features]\ntiber = true\neval_case_reporting = true\nevent_modeling = true\n"
    );
    fs::write(&config, &enabled).expect("valid configuration with features");
    assert_eq!(
        probe(),
        json!({"configuration":"configured","features":{"tiber":true,"agentic_systems":false,"eval_case_reporting":true,"event_modeling":true}})
    );
    let invalid = format!("{enabled}\nsensitive_invalid_field = 'must not be returned'\n");
    fs::write(&config, &invalid).expect("invalid configuration");
    assert_eq!(
        probe(),
        json!({"configuration":"invalid","features":disabled})
    );
    assert_eq!(
        fs::read_to_string(config).expect("untouched policy"),
        invalid
    );
}

#[test]
fn project_features_rejects_oversized_regular_files_and_fifos_without_waiting() {
    let root = repository();
    let config = root.path().join(CONFIG);
    // Valid TOML exactly at the limit, followed by one more harmless byte.
    let mut content = format!("{PROPOSAL}\n[features]\ntiber = true\n#").into_bytes();
    content.resize(256 * 1024, b' ');
    let probe = || {
        let output = feature_probe(binary(root.path()));
        assert!(
            output.status.success() && output.stderr.is_empty(),
            "{output:?}"
        );
        serde_json::from_slice::<Value>(&output.stdout).expect("feature JSON")
    };
    fs::write(&config, &content).expect("configuration at size limit");
    assert_eq!(probe()["features"]["tiber"], true);
    content.push(b' ');
    fs::write(&config, &content).expect("configuration over size limit");
    let disabled = json!({"configuration":"invalid","features":{"tiber":false,"agentic_systems":false,"eval_case_reporting":false,"event_modeling":false}});
    assert_eq!(probe(), disabled);
    assert_eq!(
        fs::read(&config).expect("untouched oversized file"),
        content
    );

    fs::remove_file(&config).expect("remove regular file");
    let path = std::ffi::CString::new(config.as_os_str().as_bytes()).expect("FIFO path");
    // SAFETY: `path` is a live NUL-terminated string.
    assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
    assert_eq!(probe(), disabled);
    assert!(fs::symlink_metadata(&config)
        .expect("untouched FIFO")
        .file_type()
        .is_fifo());
}

#[test]
fn project_features_times_out_git_discovery_and_falls_back_to_cwd() {
    let root = repository();
    fs::write(root.path().join(CONFIG), PROPOSAL).expect("fallback configuration");
    let bin = TempDir::new().expect("temporary Git directory");
    let git = bin.path().join("git");
    fs::write(
        &git,
        "#!/bin/sh\nprintf started > git-started\nexec sleep 30\n",
    )
    .expect("write Git fixture");
    fs::set_permissions(&git, fs::Permissions::from_mode(0o755)).expect("executable Git fixture");
    let output = feature_probe(binary_with_path(root.path(), bin.path()));
    assert_eq!(
        fs::read(root.path().join("git-started")).expect("Git fixture ran"),
        b"started"
    );
    assert!(
        output.status.success() && output.stderr.is_empty(),
        "{output:?}"
    );
    let result: Value = serde_json::from_slice(&output.stdout).expect("feature JSON");
    assert_eq!(result["configuration"], "configured");
}

#[test]
fn launch_arguments_reject_untrusted_or_incompatible_harness_selection() {
    let root = repository();
    for args in [
        &["--harness", "pi"][..],
        &["--service", "workspace-reader", "--harness", "pi"],
        &["--service", "plugin-advisory", "--harness", "unknown"],
        &["--service", "plugin-advisory", "--harness"],
        &["--service", "plugin-advisory", "--harness", "pi", "extra"],
        &["--project-features", "--harness", "pi"],
    ] {
        let output = binary(root.path()).args(args).output().expect("launch CLI");
        assert_eq!(output.status.code(), Some(2), "{args:?}: {output:?}");
        assert!(output.stdout.is_empty(), "{args:?}: {output:?}");
    }
    let output = binary(root.path())
        .env("DEVELOPMENT_SYSTEM_HARNESS", "pi")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .and_then(|mut child| {
            writeln!(child.stdin.take().expect("stdin"), "{}", json!({
                "jsonrpc":"2.0", "id":1, "method":"initialize", "params":{"protocolVersion":"2024-11-05"}
            }))?;
            child.wait_with_output()
        })
        .expect("default MCP launch");
    let response: Value = serde_json::from_slice(&output.stdout).expect("initialize response");
    assert!(
        response["result"]["capabilities"]["experimental"]["codex/sandbox-state-meta"].is_object()
    );
}
