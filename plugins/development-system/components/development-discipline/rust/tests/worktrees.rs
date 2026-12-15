//! Exercise ownership recovery through the same CLI used by both harnesses.
use std::process::Command;

#[test]
fn recovery_distinguishes_unknown_ownership_from_pid_reuse() {
    let repo = tempfile::tempdir().unwrap();
    let run = |binary: &str, args: &[&str]| {
        let result = Command::new(binary)
            .current_dir(repo.path())
            .env("WORKTREE_OWNER_PID", std::process::id().to_string())
            .args(args)
            .output()
            .unwrap();
        assert!(result.status.success(), "{result:?}");
    };
    let git = |args: &[&str]| run("git", args);
    git(&["init", "-q", "-b", "main"]);
    std::fs::write(repo.path().join(".gitignore"), ".worktrees/\n").unwrap();
    git(&["add", ".gitignore"]);
    git(&[
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=test@example.org",
        "commit",
        "--no-gpg-sign",
        "-qm",
        "seed",
    ]);
    let cli = env!("CARGO_BIN_EXE_development-discipline-mcp");
    run(cli, &["--worktree", "create", "one", "unit"]);
    let path = repo.path().join(".worktrees/one");
    let record = repo
        .path()
        .join(".git/worktrees/one/development-system-owner.json");
    let mut data: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&record).unwrap()).unwrap();
    let original = data.clone();
    for field in ["namespace", "machine"] {
        data["owners"][0]["host"][field] = serde_json::json!("foreign");
        std::fs::write(&record, data.to_string()).unwrap();
        run(cli, &["--worktree", "sweep"]);
        assert!(path.exists());
        data = original.clone();
    }
    data["owners"][0]["start"] = serde_json::json!(1);
    std::fs::write(&record, data.to_string()).unwrap();
    run(cli, &["--worktree", "sweep"]);
    assert!(!path.exists());
}
