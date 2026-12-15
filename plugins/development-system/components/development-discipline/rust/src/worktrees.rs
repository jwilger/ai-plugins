//! Repository-local cooperative checkout ownership on Linux.
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    env, fs, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
};
type Result<T> = io::Result<T>;
fn require(ok: bool, msg: &str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(io::Error::other(msg.to_owned()))
    }
}
fn string(p: &Path) -> Result<&str> {
    p.to_str().ok_or_else(|| io::Error::other("non-UTF8 path"))
}
fn output(p: &Path, cmd: &str, args: &[&str]) -> Result<String> {
    let out = Command::new(cmd)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args)
        .current_dir(p)
        .output()?;
    require(
        out.status.success(),
        &format!("{cmd} {args:?}: {}", String::from_utf8_lossy(&out.stderr)),
    )?;
    String::from_utf8(out.stdout).map_err(io::Error::other)
}
fn git(p: &Path, args: &[&str]) -> Result<String> {
    Ok(output(p, "git", args)?.trim_end_matches('\n').into())
}
fn proc_info(pid: u32) -> Result<(u32, u64)> {
    let data = fs::read_to_string(format!("/proc/{pid}/stat"))?;
    let fields: Vec<_> = data
        .rsplit_once(") ")
        .ok_or_else(|| io::Error::other("process identity"))?
        .1
        .split_whitespace()
        .collect();
    require(fields.len() > 19, "short process identity")?;
    Ok((
        fields[1].parse().map_err(io::Error::other)?,
        fields[19].parse().map_err(io::Error::other)?,
    ))
}
#[derive(Serialize, Deserialize, PartialEq)]
struct Host {
    machine: String,
    boot: String,
    namespace: PathBuf,
}
fn host() -> Result<Host> {
    Ok(Host {
        machine: fs::read_to_string("/etc/machine-id")?,
        boot: fs::read_to_string("/proc/sys/kernel/random/boot_id")?,
        namespace: fs::read_link("/proc/self/ns/pid")?,
    })
}
#[derive(Serialize, Deserialize)]
struct Owner {
    id: String,
    pid: u32,
    start: u64,
    host: Host,
}
impl Owner {
    fn new() -> Result<Self> {
        let chosen = env::var("WORKTREE_OWNER_PID")
            .ok()
            .map(|s| s.parse::<u32>())
            .transpose()
            .map_err(io::Error::other)?;
        let mut pid = proc_info(std::process::id())?.0;
        while pid > 1 {
            let (parent, start) = proc_info(pid)?;
            let comm = fs::read_to_string(format!("/proc/{pid}/comm"))?;
            if chosen.map_or_else(|| matches!(comm.trim(), "codex" | "pi"), |p| p == pid) {
                return Ok(Self {
                    id: fs::read_to_string("/proc/sys/kernel/random/uuid")?
                        .trim()
                        .into(),
                    pid,
                    start,
                    host: host()?,
                });
            }
            pid = parent;
        }
        Err(io::Error::other(
            "set WORKTREE_OWNER_PID to the long-lived harness ancestor PID",
        ))
    }
    fn same_process(&self, other: &Self) -> bool {
        self.host == other.host && self.pid == other.pid && self.start == other.start
    }
    fn protected(&self) -> bool {
        let Ok(h) = host() else { return true };
        if h.machine != self.host.machine || h.machine.trim().is_empty() {
            return true;
        }
        if h.boot != self.host.boot {
            return false;
        }
        if h.namespace != self.host.namespace {
            return true;
        }
        match proc_info(self.pid) {
            Ok((_, s)) => s == self.start,
            Err(e) => e.kind() != io::ErrorKind::NotFound,
        }
    }
}
#[derive(Serialize, Deserialize)]
struct Record {
    path: PathBuf,
    inode: u64,
    branch: String,
    head: String,
    task: String,
    owners: Vec<Owner>,
    origin: Host,
    disposable_targets: Vec<PathBuf>,
    environment: Option<String>,
    #[serde(default)]
    retired: bool,
}
fn save(file: &Path, r: &Record) -> Result<()> {
    let temp = file.with_extension("new");
    fs::write(&temp, serde_json::to_vec(r)?)?;
    fs::rename(temp, file)
}
// Supplemental check for visible, unregistered users. A hidden unrelated
// descriptor cannot invalidate positive release of all registered claims.
fn busy(p: &Path) -> Result<bool> {
    let uid = fs::metadata("/proc/self")?.uid();
    for entry in fs::read_dir("/proc")? {
        let dir = entry?.path();
        if !dir
            .file_name()
            .is_some_and(|s| s.to_string_lossy().parse::<u32>().is_ok())
        {
            continue;
        }
        if !fs::metadata(&dir).is_ok_and(|m| m.uid() == uid) {
            continue;
        }
        let points_inside = |link: PathBuf| -> Result<bool> {
            match fs::read_link(link) {
                Ok(x) => Ok(x.starts_with(p)),
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                    ) =>
                {
                    Ok(false)
                }
                Err(e) => Err(e),
            }
        };
        if points_inside(dir.join("cwd"))? {
            return Ok(true);
        }
        match fs::read_dir(dir.join("fd")) {
            Ok(fds) => {
                for fd in fds {
                    if points_inside(fd?.path())? {
                        return Ok(true);
                    }
                }
            }
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                ) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(false)
}
fn size(p: &Path) -> Result<u64> {
    output(p, "du", &["-sx", "-B1", "."])?
        .split_whitespace()
        .next()
        .unwrap_or("")
        .parse()
        .map_err(io::Error::other)
}
// Only Cargo-marked ignored target directories directly beside a manifest.
fn targets(p: &Path) -> Result<Vec<PathBuf>> {
    let mut dirs = vec![];
    for item in git(
        p,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
    )?
    .split_terminator('\0')
    {
        let d = p.join(item);
        if d.file_name() != Some("target".as_ref())
            || !d.is_dir()
            || d.canonicalize()? != d
            || !d.join("../Cargo.toml").is_file()
            || d.join("../Cargo.toml").is_symlink()
            || !d.join("CACHEDIR.TAG").is_file()
            || d.join("CACHEDIR.TAG").is_symlink()
        {
            continue;
        }
        if fs::read_to_string(d.join("CACHEDIR.TAG")).is_ok_and(|s| {
            s.lines().next() == Some("Signature: 8a477f597d28d172789f06886806bc55")
                && s.contains("This file is a cache directory tag created by cargo.")
        }) && git(p, &["--literal-pathspecs", "ls-files", "--", string(&d)?])?.is_empty()
        {
            dirs.push(d)
        }
    }
    Ok(dirs)
}
fn environment(p: &Path) -> Result<Option<String>> {
    let f = p.join(".env.worktree");
    if !f.try_exists()? {
        return Ok(None);
    }
    require(f.canonicalize()? == f, "unsafe environment")?;
    git(p, &["hash-object", "--", ".env.worktree"]).map(Some)
}
struct Repo {
    main: PathBuf,
    root: PathBuf,
    common: PathBuf,
}
impl Repo {
    fn inspect(&self, p: &Path, args: &[String]) -> Result<()> {
        let op = args[0].as_str();
        require(
            p.starts_with(&self.root) && p != self.root && p.canonicalize()? == p,
            "outside managed root",
        )?;
        require(
            git(p, &["rev-parse", "--show-toplevel"])? == string(p)?
                && git(
                    p,
                    &["rev-parse", "--path-format=absolute", "--git-common-dir"],
                )? == string(&self.common)?,
            "wrong repository",
        )?;
        let admin = PathBuf::from(git(p, &["rev-parse", "--absolute-git-dir"])?);
        require(
            admin.parent() == Some(self.common.join("worktrees").as_path())
                && admin.canonicalize()? == admin,
            "not a linked checkout",
        )?;
        let file = admin.join("development-system-owner.json");
        let head = git(p, &["rev-parse", "HEAD"])?;
        let branch = git(p, &["rev-parse", "--abbrev-ref", "HEAD"])?;
        let inode = fs::metadata(p)?.ino();
        let env = environment(p)?;
        let legacy = !file.try_exists()?;
        let mut r: Record = if legacy {
            Record {
                path: p.into(),
                inode,
                branch: branch.clone(),
                head: head.clone(),
                task: args.get(2).cloned().unwrap_or_default(),
                owners: vec![],
                origin: host()?,
                disposable_targets: vec![],
                environment: env.clone(),
                retired: false,
            }
        } else {
            serde_json::from_slice(&fs::read(&file)?)?
        };
        let here = host()?;
        require(
            !here.machine.trim().is_empty() && here.machine == r.origin.machine,
            "foreign or uncertain host",
        )?;
        let locked = admin.join("locked").try_exists()?;
        require(
            r.path == p && r.inode == inode && r.environment == env,
            "checkout or namespace changed",
        )?;
        if matches!(op, "create" | "acquire") {
            require(
                !locked && r.branch == branch && r.task == args[2] && (op == "create" || !legacy),
                "locked, legacy or different task",
            )?;
            require(!r.retired, "environment retired, use a fresh checkout")?;
            let owner = Owner::new()?;
            let receipt = json!({"path":p,"claim":owner.id});
            r.owners.push(owner);
            save(&file, &r)?;
            println!("{receipt}");
            return Ok(());
        }
        if op == "shutdown" {
            let caller = Owner::new()?;
            let count = r.owners.len();
            r.owners.retain(|o| !o.same_process(&caller));
            if r.owners.len() == count {
                return Ok(());
            }
            save(&file, &r)?;
        }
        if op == "finish" {
            require(!legacy && args[3] == head, "missing record or HEAD changed")?;
            if let Some(i) = r.owners.iter().position(|o| o.id == args[2]) {
                require(r.owners[i].same_process(&Owner::new()?), "different owner")?;
                r.owners.remove(i);
                if branch == r.branch {
                    r.head = head.clone()
                }
                save(&file, &r)?;
            } else {
                return Ok(());
            }
        }
        if op == "reclaim" {
            require(
                legacy && args[2] == "--confirmed-idle" && args[3] == head,
                "legacy confirmation required",
            )?
        }
        let active = r.owners.iter().any(Owner::protected);
        let reason = if r.head != head || r.branch != branch {
            "recorded branch or HEAD changed"
        } else if locked {
            "locked"
        } else if active {
            "claimed"
        } else if legacy && op != "reclaim" {
            "legacy"
        } else if busy(p)? {
            "in use"
        } else {
            ""
        };
        // Do not traverse active build directories on every creation sweep.
        if op != "inventory" && !reason.is_empty() {
            println!("{}", json!({"path":p,"retained":reason}));
            return Ok(());
        }
        let dirty = !git(
            p,
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        )?
        .is_empty();
        let dirs = targets(p)?;
        let bytes = dirs.iter().map(|d| size(d)).sum::<Result<u64>>()?;
        if op == "inventory" {
            println!(
                "{}",
                json!({"path":p,"reason":reason,"task":r.task,"head":head,"branch":branch,"dirty":dirty,"bytes":size(p)?,"cargo_bytes":bytes,"eligible_cargo_bytes":if reason.is_empty(){bytes}else{0},"owners":r.owners.iter().map(|o|o.pid).collect::<Vec<_>>()})
            );
            return Ok(());
        }
        if !legacy {
            // Teardown may release ports even if cleanup later stops.
            r.retired |= env.is_some();
            r.disposable_targets.clone_from(&dirs);
            save(&file, &r)?;
        }
        let record = if legacy { None } else { Some(fs::read(&file)?) };
        let verify = || -> Result<()> {
            for line in fs::read_to_string("/proc/self/mountinfo")?.lines() {
                let mount = line
                    .split_whitespace()
                    .nth(4)
                    .ok_or_else(|| io::Error::other("mount identity"))?;
                let decoded = mount
                    .replace(r"\040", " ")
                    .replace(r"\011", "\t")
                    .replace(r"\012", "\n")
                    .replace(r"\134", r"\");
                require(!Path::new(&decoded).starts_with(p), "mounted filesystem")?;
            }
            require(
                (match &record {
                    Some(snapshot) => fs::read(&file)? == *snapshot,
                    None => !file.try_exists()?,
                }) && !admin.join("locked").try_exists()?
                    && fs::metadata(p)?.ino() == inode
                    && p.canonicalize()? == p
                    && git(p, &["rev-parse", "HEAD"])? == head
                    && git(p, &["rev-parse", "--abbrev-ref", "HEAD"])? == branch
                    && environment(p)? == env
                    && !busy(p)?,
                "checkout changed or busy",
            )
        };
        verify()?;
        let teardown = self.main.join("scripts/worktree-teardown.sh");
        if teardown.is_file() {
            output(&self.main, "bash", &[string(&teardown)?, string(p)?])?;
        } else {
            require(env.is_none(), "missing teardown")?
        }
        verify()?;
        require(targets(p)? == dirs, "build identity changed")?;
        for d in dirs {
            require(
                output(&d, "find", &[".", "-name", ".git", "-print", "-quit"])?.is_empty(),
                "nested repository",
            )?;
            verify()?;
            require(targets(p)?.contains(&d), "target changed")?;
            fs::remove_dir_all(d)?
        }
        let primary = git(&self.main, &["rev-parse", "HEAD"])?;
        let published = !git(p, &["branch", "-r", "--contains", &head])?.is_empty()
            || git(p, &["merge-base", &head, &primary]).is_ok_and(|base| base == head);
        let ignored = git(
            p,
            &[
                "ls-files",
                "--others",
                "--ignored",
                "--exclude-standard",
                "--directory",
                "-z",
            ],
        )?;
        let local_bootstrap = admin.join(".ai-plugins-worktree-bootstrapped").is_file() && !legacy;
        let unknown = ignored.split_terminator('\0').any(|s| match s {
            ".env.worktree" => legacy,
            ".envrc" if local_bootstrap => {
                !fs::read_to_string(p.join(s)).is_ok_and(|v| v == "use flake\n")
            }
            ".dependencies/" | ".direnv/" if local_bootstrap => false,
            _ => true,
        });
        let mut in_progress = false;
        for marker in [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "BISECT_START",
            "rebase-apply",
            "rebase-merge",
            "sequencer",
            "index.lock",
        ] {
            in_progress |= admin.join(marker).try_exists()?;
        }
        let result = if in_progress {
            "Git operation in progress"
        } else if git(p, &["ls-files", "-v", "-z"])?
            .split_terminator('\0')
            .any(|entry| {
                entry.starts_with('S') || entry.starts_with(|c: char| c.is_ascii_lowercase())
            })
        {
            "index may hide local edits"
        } else if dirty
            || !git(
                p,
                &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            )?
            .is_empty()
        {
            "dirty"
        } else if branch == "HEAD" || !published {
            "detached or unpublished"
        } else if unknown {
            "ignored files"
        } else {
            verify()?;
            git(&self.main, &["worktree", "remove", "--", string(p)?])?;
            "removed"
        };
        println!(
            "{}",
            json!({"path":p,"result":result,"cargo_bytes_removed":bytes})
        );
        Ok(())
    }
    fn scan(&self, args: &[String]) -> Result<()> {
        for item in
            git(&self.main, &["worktree", "list", "--porcelain", "-z"])?.split_terminator('\0')
        {
            if let Some(name) = item.strip_prefix("worktree ") {
                let path = Path::new(name);
                if path.starts_with(&self.root) {
                    if let Err(e) = self.inspect(path, args) {
                        eprintln!("{}", json!({"path":path,"retained":e.to_string()}))
                    }
                }
            }
        }
        Ok(())
    }
}
pub fn run(args: Vec<String>) -> Result<()> {
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
    ] {
        require(env::var_os(key).is_none(), "Git path override")?;
    }
    let cwd = env::current_dir()?;
    let common = PathBuf::from(git(
        &cwd,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?)
    .canonicalize()?;
    let main = common
        .parent()
        .ok_or_else(|| io::Error::other("no primary checkout"))?
        .to_owned();
    require(
        common == main.join(".git"),
        "expected primary .git directory",
    )?;
    let lock_path = common.join("development-system-worktrees.lock");
    let _lock = if args.first().is_some_and(|a| a == "inventory") {
        if lock_path.try_exists()? {
            let f = fs::File::open(&lock_path)?;
            fs2::FileExt::lock_shared(&f)?;
            Some(f)
        } else {
            None
        }
    } else {
        let lock = fs::File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(lock_path)?;
        fs2::FileExt::lock_exclusive(&lock)?;
        Some(lock)
    };
    let config = main.join(".development-system.toml");
    let doc = if config.try_exists()? {
        fs::read_to_string(config)?
            .parse::<toml::Table>()
            .map_err(io::Error::other)?
    } else {
        toml::Table::new()
    };
    let root = main.join(match doc.get("worktrees") {
        Some(t) => t
            .get("root")
            .and_then(|v| v.as_str())
            .ok_or_else(|| io::Error::other("invalid root"))?,
        None => ".worktrees",
    });
    require(
        root.starts_with(&main)
            && root != main
            && !root.starts_with(&common)
            && root
                .components()
                .all(|x| x != std::path::Component::ParentDir)
            && (!root.try_exists()? || root.canonicalize()? == root),
        "unsafe root",
    )?;
    for ancestor in root.ancestors() {
        if ancestor == main {
            break;
        }
        require(!ancestor.is_symlink(), "symlinked worktree root")?;
    }
    let repo = Repo { common, main, root };
    let a = args.iter().map(String::as_str).collect::<Vec<_>>();
    match a.as_slice() {
        ["inventory" | "sweep" | "shutdown"] => repo.scan(&args),
        ["create", name, _] => {
            Owner::new()?;
            require(
                !name.is_empty() && !name.contains('/') && !matches!(*name, "." | ".."),
                "use a single directory name",
            )?;
            git(
                &repo.main,
                &[
                    "check-ignore",
                    "-q",
                    "--",
                    &format!("{}/", string(&repo.root)?),
                ],
            )?;
            repo.scan(&["sweep".into()])?;
            let primary_head = git(&repo.main, &["rev-parse", "HEAD"])?;
            let path = repo.root.join(name);
            require(
                !path.try_exists()? && !path.is_symlink(),
                "worktree path already exists",
            )?;
            if let Err(error) = git(
                &repo.main,
                &["worktree", "add", "-b", name, "--", string(&path)?],
            ) {
                if path.try_exists()? {
                    eprintln!(
                        "{}",
                        json!({"path":path,"retained":"incomplete creation, inspect before legacy reclaim"})
                    );
                }
                return Err(error);
            }
            require(
                git(&path, &["rev-parse", "HEAD"])? == primary_head,
                "unexpected bootstrap HEAD",
            )?;
            repo.inspect(&path, &args)
        }
        ["finish" | "reclaim", name, _, _] | ["acquire", name, _] => {
            let path = cwd.join(name);
            if args[0] == "finish" && !path.try_exists()? {
                return Ok(());
            }
            require(path.canonicalize()? == path, "use canonical path")?;
            repo.inspect(&path, &args)
        }
        _ => Err(io::Error::other("invalid worktree command or arguments")),
    }
}
