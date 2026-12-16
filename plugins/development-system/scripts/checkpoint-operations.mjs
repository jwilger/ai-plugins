// Internal derivation and receipt support. Only the shell writer owns the task
// lock and publishes .latest; this module never commits or pushes.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptRoot = path.dirname(fileURLToPath(import.meta.url));
const [command, target, ...args] = process.argv.slice(2);
const digest = (bytes) =>
  crypto.createHash("sha256").update(bytes).digest("hex");
const fail = (message) => {
  throw new Error(message);
};
const requireThat = (condition, message) => {
  if (!condition) fail(message);
};
const nonblank = (value) => typeof value === "string" && /\S/u.test(value);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
let repositoryRoot;
let gitEnvironment = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
const git = (...argv) =>
  execFileSync("git", argv, {
    cwd: repositoryRoot,
    env: gitEnvironment,
    maxBuffer: 64 * 1024 * 1024,
  });
const gitText = (...argv) =>
  git(...argv)
    .toString("utf8")
    .trim();
const pending = `${target}.pending-operation`;
const receipts = `${target}.operations`;
const emptyHash = digest("");
let objectFormat;
const checkpointBytes = (record) => `checkpoint-v1 ${JSON.stringify(record)}\n`;
const validId = (id) =>
  typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/u.test(id);
const receiptPath = (id) => {
  requireThat(validId(id), "invalid operation id");
  return path.join(receipts, `${id}.json`);
};

function syncFile(file) {
  const fd = fs.openSync(file, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function atomicJson(file, value) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    syncFile(temporary);
    fs.renameSync(temporary, file);
    syncFile(path.dirname(file));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function recover() {
  if (!fs.existsSync(pending)) return;
  const receipt = readJson(pending);
  requireThat(
    validId(receipt.operation_id) &&
      digest(checkpointBytes(receipt.record)) === receipt.record_sha256,
    "malformed pending operation receipt; recovery hold",
  );
  const currentDigest = fs.existsSync(target)
    ? digest(fs.readFileSync(target))
    : null;
  if (currentDigest === receipt.record_sha256) {
    fs.mkdirSync(receipts, { recursive: true, mode: 0o700 });
    const destination = receiptPath(receipt.operation_id);
    if (fs.existsSync(destination)) {
      requireThat(
        equal(readJson(destination), receipt),
        "conflicting durable operation receipt",
      );
      fs.unlinkSync(pending);
    } else fs.renameSync(pending, destination);
    syncFile(receipts);
    syncFile(path.dirname(target));
  } else {
    requireThat(
      currentDigest === receipt.record.predecessor_sha256,
      "pending operation does not match authoritative checkpoint; recovery hold",
    );
    // The candidate never became authoritative. A later operation may retry it.
    fs.unlinkSync(pending);
    syncFile(path.dirname(target));
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}

function pathDigestUpdate(hash, name, { mode, oid }) {
  hash.update(`${mode}\0`).update(name).update(`\0${oid}\n`);
}

// checkpoint-v1 uses Git's path-aware clean conversion for regular untracked
// files. Keep this routine shared by derivation and both publication checks.
function snapshot(root) {
  const tracked = digest(git("diff", "--binary", "--full-index", "HEAD", "--"));
  const stream = crypto.createHash("sha256");
  for (const name of splitPaths(
    git("ls-files", "--full-name", "--others", "--exclude-standard", "-z"),
  )) {
    const absolute = Buffer.concat([Buffer.from(`${root}/`), name]);
    const stat = fs.lstatSync(absolute);
    let identity;
    if (stat.isSymbolicLink()) identity = fileIdentity(root, name);
    else {
      requireThat(
        stat.isFile(),
        "unsupported untracked file type; recovery hold",
      );
      // --stdin-paths understands Git C quoting. Octal-quote every byte so paths
      // with newlines, quotes, or invalid UTF-8 never pass through JS argv text.
      const quoted = `"${[...name].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("")}"\n`;
      const oid = execFileSync("git", ["hash-object", "--stdin-paths"], {
        cwd: root,
        input: quoted,
      })
        .toString()
        .trim();
      // Preserve the checkpoint-v1 shell publisher's `test -x` contract,
      // including owner/group access and ACLs. Raw source mode uses bits below.
      let executable = false;
      try {
        fs.accessSync(absolute, fs.constants.X_OK);
        executable = true;
      } catch (error) {
        if (error.code !== "EACCES") throw error;
      }
      identity = { mode: executable ? "100755" : "100644", oid };
    }
    pathDigestUpdate(stream, name, identity);
  }
  return {
    head_oid: gitText("rev-parse", "HEAD"),
    tracked_sha256: tracked,
    untracked_sha256: stream.digest("hex"),
  };
}

function splitPaths(bytes) {
  const result = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++)
    if (bytes[i] === 0) {
      result.push(bytes.subarray(start, i));
      start = i + 1;
    }
  requireThat(start === bytes.length, "malformed Git path inventory");
  return result;
}

function sameFile(a, b) {
  return ["dev", "ino", "mode", "size", "mtimeNs", "ctimeNs"].every(
    (key) => a[key] === b[key],
  );
}

function fileIdentity(root, name, format) {
  const absolute = Buffer.concat([Buffer.from(`${root}/`), name]);
  const stat = fs.lstatSync(absolute, { bigint: true });
  requireThat(
    stat.isFile() || stat.isSymbolicLink(),
    "unsupported source file type; recovery hold",
  );
  format ??= objectFormat ??= gitText("rev-parse", "--show-object-format");
  const hash = crypto.createHash(format);
  let mode;
  if (stat.isSymbolicLink()) {
    const bytes = fs.readlinkSync(absolute, { encoding: "buffer" });
    hash.update(`blob ${bytes.length}\0`).update(bytes);
    mode = "120000";
  } else {
    const fd = fs.openSync(
      absolute,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      requireThat(
        opened.isFile() && sameFile(stat, opened),
        "source file changed before hashing; recovery hold",
      );
      hash.update(`blob ${opened.size}\0`);
      const chunk = Buffer.allocUnsafe(64 * 1024);
      let total = 0n;
      for (;;) {
        const size = fs.readSync(fd, chunk, 0, chunk.length, null);
        if (size === 0) break;
        total += BigInt(size);
        requireThat(
          total <= opened.size,
          "source file grew while hashing; recovery hold",
        );
        hash.update(chunk.subarray(0, size));
      }
      requireThat(
        total === opened.size &&
          sameFile(opened, fs.fstatSync(fd, { bigint: true })),
        "source file changed while hashing; recovery hold",
      );
    } finally {
      fs.closeSync(fd);
    }
    mode = (stat.mode & 0o111n) !== 0n ? "100755" : "100644";
  }
  requireThat(
    sameFile(stat, fs.lstatSync(absolute, { bigint: true })),
    "source path changed while hashing; recovery hold",
  );
  return { mode, oid: hash.digest("hex") };
}

function indexEntries(bytes) {
  return splitPaths(bytes).map((entry) => {
    const tab = entry.indexOf(9);
    requireThat(tab > 0, "malformed Git index entry");
    const [mode, oid, stage] = entry
      .subarray(0, tab)
      .toString("ascii")
      .split(" ");
    requireThat(
      stage === "0",
      "unmerged index; resolve conflicts before checkpointing",
    );
    return { name: entry.subarray(tab + 1), mode, oid };
  });
}

// Committed cleanliness is separate from checkpoint-v1's configurable Git diff
// and from raw reviewed source, which intentionally ignores staging partition.
function committedGitlinks(indexBytes, treeBytes) {
  const indexed = new Map(
    indexEntries(indexBytes)
      .filter((entry) => entry.mode === "160000")
      .map((entry) => [entry.name.toString("hex"), entry.oid]),
  );
  const committed = splitPaths(treeBytes).flatMap((entry) => {
    const tab = entry.indexOf(9);
    requireThat(tab > 0, "malformed Git tree entry");
    const [mode, type, oid] = entry
      .subarray(0, tab)
      .toString("ascii")
      .split(" ");
    if (mode !== "160000") return [];
    requireThat(type === "commit", "malformed Git tree gitlink");
    return [{ name: entry.subarray(tab + 1), oid }];
  });
  requireThat(
    indexed.size === committed.length &&
      committed.every(
        (entry) => indexed.get(entry.name.toString("hex")) === entry.oid,
      ),
    "committed gitlinks do not match the index; stage and commit the reviewed child references before claiming committed delivery",
  );
  return committed;
}

function requireCommittedGitlinks(root, head) {
  const requireHead = () =>
    requireThat(
      gitText("rev-parse", "HEAD") === head,
      "HEAD changed while checking committed gitlinks; recovery hold",
    );
  requireHead();
  const entries = committedGitlinks(
    git("ls-files", "--full-name", "--stage", "-z"),
    git("ls-tree", "--full-tree", "-r", "-z", head),
  );
  for (const entry of entries)
    requireThat(
      gitlinkIdentity(root, entry.name).oid === entry.oid,
      "committed gitlink does not match the actual clean child HEAD; stage and commit the reviewed child reference before claiming committed delivery",
    );
  requireHead();
}

function requiresCommittedGitlinks(operation, previous, ciStatus) {
  if (
    [
      "initialize",
      "commit-success",
      "exact-verify-pass",
      "exact-verify-retry",
      "increment-review-metadata-failure",
      "local-delivery",
      "push-readback",
    ].includes(operation)
  )
    return true;
  // A failed/queued CI observation and explicit gate-failure operations remain
  // recordable. Only successful CI may advance committed readiness.
  if (["ci-register", "ci-observe"].includes(operation))
    return ciStatus === "success";
  if (
    !["begin-edit", "increment-review-pass", "terminal-review-pass"].includes(
      operation,
    )
  )
    return false;
  const delivery = previous?.delivery;
  return Boolean(
    delivery?.commit_oid ||
    (delivery?.mode !== "local-only" && delivery?.pushed_oid),
  );
}

function gitlinkIdentity(root, name, exact = false) {
  const absolute = Buffer.concat([Buffer.from(root), Buffer.from("/"), name]);
  const hold =
    "submodule is missing or deinitialized; initialize the submodule at its recorded path before checkpointing";
  let stat;
  try {
    stat = fs.lstatSync(absolute);
  } catch (error) {
    if (error.code === "ENOENT") fail(hold);
    throw error;
  }
  requireThat(stat.isDirectory(), hold);
  // Node decodes Buffer cwd values before spawning. An ASCII-named private
  // symlink lets the OS resolve the original pathname bytes without that loss.
  const temporary = fs.mkdtempSync(
    path.join(os.tmpdir(), "checkpoint-gitlink-"),
  );
  const alias = path.join(temporary, "worktree");
  try {
    fs.symlinkSync(absolute, alias);
    const requireDirectory = () => {
      const current = fs.lstatSync(absolute);
      requireThat(
        current.isDirectory() &&
          current.dev === stat.dev &&
          current.ino === stat.ino,
        "submodule directory changed while hashing; recovery hold",
      );
    };
    const childGit = (...argv) => {
      requireDirectory();
      return execFileSync("git", ["-c", "core.fsmonitor=false", ...argv], {
        cwd: alias,
        env: gitEnvironment,
        maxBuffer: 64 * 1024 * 1024,
      });
    };
    let childRoot;
    try {
      childRoot = childGit("rev-parse", "--show-toplevel");
    } catch {
      fail(hold);
    }
    // Remove only Git's newline, retaining all actual pathname bytes.
    requireThat(
      childRoot
        .subarray(0, -1)
        .equals(fs.realpathSync.native(absolute, { encoding: "buffer" })),
      hold,
    );
    const head = childGit("rev-parse", "HEAD").toString().trim();
    if (exact) {
      const format = childGit("rev-parse", "--show-object-format")
        .toString()
        .trim();
      requireThat(
        childGit(
          "diff-index",
          "--cached",
          "--raw",
          "--ignore-submodules=none",
          head,
          "--",
        ).length === 0 &&
          childGit("ls-files", "--others", "--exclude-standard", "-z")
            .length === 0,
        "submodule index or untracked content differs from its committed candidate",
      );
      for (const { name, mode, oid } of committedTree(childGit, head)) {
        const live =
          mode === "160000"
            ? gitlinkIdentity(absolute, name, true)
            : fileIdentity(absolute, name, format);
        requireThat(
          live.mode === mode && live.oid === oid,
          "submodule live source differs from its committed candidate",
        );
      }
    } else {
      requireThat(
        childGit(
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ).length === 0,
        "submodule has dirty or untracked content; commit or reconcile child changes before checkpointing",
      );
      for (const entry of committedGitlinks(
        childGit("ls-files", "--stage", "-z"),
        childGit("ls-tree", "--full-tree", "-r", "-z", head),
      )) {
        const nested = gitlinkIdentity(absolute, entry.name);
        requireThat(
          nested.oid === entry.oid,
          "nested submodule has dirty HEAD; reconcile child changes before checkpointing",
        );
      }
    }
    requireThat(
      childGit("rev-parse", "HEAD").toString().trim() === head,
      "submodule HEAD changed while hashing; recovery hold",
    );
    requireDirectory();
    return { mode: "160000", oid: head };
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

// Unlike snapshot, raw source identity is independent of HEAD/staging and clean
// filters. Index modes identify gitlinks; their identity uses actual child HEAD.
function sourceIdentity(root, exact = false) {
  const entries = indexEntries(git("ls-files", "--full-name", "--stage", "-z"));
  const unique = new Map(
    entries.map((entry) => [entry.name.toString("hex"), entry]),
  );
  for (const name of splitPaths(
    git("ls-files", "--full-name", "--others", "--exclude-standard", "-z"),
  ))
    unique.set(name.toString("hex"), { name });
  const stream = crypto.createHash("sha256");
  for (const { name, mode } of [...unique.values()].sort((a, b) =>
    Buffer.compare(a.name, b.name),
  )) {
    let identity;
    if (mode === "160000") identity = gitlinkIdentity(root, name, exact);
    else {
      try {
        identity = fileIdentity(root, name);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
    }
    pathDigestUpdate(stream, name, identity);
  }
  return stream.digest("hex");
}

function parseCheckpoint(bytes, { strictEncoding = false } = {}) {
  requireThat(
    bytes[bytes.length - 1] === 10 &&
      !bytes.includes(0) &&
      bytes.toString().split("\n").length === 2 &&
      bytes.subarray(0, 14).toString() === "checkpoint-v1 ",
    "malformed checkpoint predecessor",
  );
  const payload = bytes.subarray(14);
  const record = JSON.parse(
    strictEncoding
      ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          payload,
        )
      : payload,
  );
  const variables = {
    generation: JSON.stringify(record.generation),
    predecessor: record.predecessor_sha256 ?? "null",
    current_head: record.snapshot?.head_oid,
    current_tracked: record.snapshot?.tracked_sha256,
    current_untracked: record.snapshot?.untracked_sha256,
  };
  const argv = ["-e"];
  for (const [key, value] of Object.entries(variables)) {
    requireThat(typeof value === "string", "malformed checkpoint predecessor");
    argv.push(key === "generation" ? "--argjson" : "--arg", key, value);
  }
  argv.push("-f", path.join(scriptRoot, "checkpoint-record.jq"));
  execFileSync("jq", argv, {
    input: JSON.stringify(record),
    stdio: ["pipe", "ignore", "pipe"],
  });
  requireThat(
    Number.isSafeInteger(record.generation) && record.generation >= 0,
    "invalid predecessor generation",
  );
  return { record, digest: digest(bytes) };
}

function predecessor() {
  if (!fs.existsSync(target)) return null;
  const { record, digest: recordDigest } = parseCheckpoint(
    fs.readFileSync(target),
  );
  let context = null;
  if (fs.existsSync(receipts))
    for (const entry of fs.readdirSync(receipts)) {
      if (!entry.endsWith(".json")) continue;
      const receipt = readJson(path.join(receipts, entry));
      if (receipt.record_sha256 === recordDigest) {
        requireThat(
          equal(receipt.record, record),
          "operation receipt differs from checkpoint",
        );
        context = receipt;
        break;
      }
    }
  return { record, digest: recordDigest, context };
}

// Legacy submodule recovery can commit the observed child HEAD. All file
// contents, modes and paths must still match the original candidate.
function requireRepairTree(original, candidate) {
  if (original === candidate) return;
  const shape = (oid) =>
    committedTree(git, oid).map(({ name, mode, oid }) => [
      name.toString("hex"),
      mode,
      mode === "160000" ? null : oid,
    ]);
  requireThat(
    equal(shape(original), shape(candidate)),
    "exact verification repair changed the committed files",
  );
}

// A failed check observes the worktree but cannot attest to its contents.
// Follow retry receipts back to the reviewed commit, including old receipts.
function reviewedCommitSource(context) {
  if (context?.operation === "commit-success") return context.source_sha256;
  if (!context) return null;
  const history = new Map();
  for (const name of fs.readdirSync(receipts)) {
    if (!name.endsWith(".json")) continue;
    const receipt = readJson(path.join(receipts, name));
    history.set(receipt.record_sha256, receipt);
  }
  let cursor = context;
  while (
    [
      "exact-verify-fail",
      "exact-verify-retry",
      "increment-review-metadata-failure",
      "exact-verify-pass",
      "ci-observe",
      "ci-retry-diagnosis",
    ].includes(cursor.operation)
  ) {
    const previous = history.get(cursor.record.predecessor_sha256);
    if (
      !previous ||
      previous.record.generation !== cursor.record.generation - 1
    )
      return null;
    if (cursor.operation === "exact-verify-retry")
      requireRepairTree(
        previous.record.snapshot.head_oid,
        cursor.record.snapshot.head_oid,
      );
    cursor = previous;
  }
  return cursor.operation === "commit-success" ? cursor.source_sha256 : null;
}

function verifyRemote(remote, ref, head) {
  requireThat(
    ref.startsWith("refs/heads/"),
    "push readback requires a full branch ref",
  );
  gitText("check-ref-format", ref);
  const lines = gitText("ls-remote", "--exit-code", "--", remote, ref).split(
    "\n",
  );
  requireThat(
    lines.length === 1 && lines[0] === `${head}\t${ref}`,
    "authoritative remote ref does not match verified commit",
  );
}

const evidenceKeys = ["command", "receipt_file"];
const specs = {
  initialize: ["mode", "causal_edit"],
  "begin-edit": [...evidenceKeys, "causal_edit"],
  "focused-check": ["argv"],
  "legacy-retest": [...evidenceKeys, "mode"],
  "edit-pass": evidenceKeys,
  "edit-fail": [...evidenceKeys, "failure_kind", "causal_repair"],
  "edit-invalid-test": [...evidenceKeys, "causal_repair"],
  "lightweight-review-pass": [...evidenceKeys, "route"],
  "lightweight-review-fail": [...evidenceKeys, "causal_repair"],
  "fast-gate-pass": evidenceKeys,
  "fast-gate-fail": [...evidenceKeys, "causal_repair"],
  "hook-failure": [...evidenceKeys, "causal_repair"],
  "commit-success": [...evidenceKeys, "mode"],
  "exact-verify-pass": evidenceKeys,
  "exact-verify-fail": evidenceKeys,
  "exact-verify-retry": evidenceKeys,
  "local-delivery": [],
  "local-snapshot-delivery": evidenceKeys,
  "push-readback": ["remote", "ref"],
  "ci-register": [
    ...evidenceKeys,
    "provider",
    "run_id",
    "commit_oid",
    "status",
  ],
  "ci-observe": [...evidenceKeys, "provider", "run_id", "commit_oid", "status"],
  "ci-recovery": [...evidenceKeys, "causal_repair"],
  "ci-retry-diagnosis": [
    ...evidenceKeys,
    "provider",
    "run_id",
    "commit_oid",
    "classification",
    "rationale",
  ],
  "increment-review-pass": evidenceKeys,
  "increment-review-metadata-failure": [
    ...evidenceKeys,
    "review_kind",
    "original_oid",
    "replacement_oid",
    "tree_oid",
    "parent_oid",
    "remote",
    "ref",
  ],
  "terminal-review-pass": evidenceKeys,
  "terminal-review-remediation": [...evidenceKeys, "causal_repair"],
};

function requireExactCandidate(candidate) {
  requireThat(
    git(
      "diff-index",
      "--cached",
      "--raw",
      "--ignore-submodules=none",
      candidate,
      "--",
    ).length === 0,
    "terminal review requires the candidate's exact index",
  );
  // Compare raw files and child HEADs to the committed tree even if Git's
  // clean filters or index flags would hide a worktree change.
  const expected = crypto.createHash("sha256");
  for (const entry of committedTree(git, candidate).sort((a, b) =>
    Buffer.compare(a.name, b.name),
  ))
    pathDigestUpdate(expected, entry.name, entry);
  const source = sourceIdentity(repositoryRoot, true);
  requireThat(
    source === expected.digest("hex"),
    "live source differs from the committed candidate",
  );
  return source;
}

function verifyCommit(oid) {
  const result = spawnSync(
    "git",
    ["--no-replace-objects", "verify-commit", oid],
    { cwd: repositoryRoot },
  );
  requireThat(
    result.status === 0,
    "commit policy: signature verification failed",
  );
  const message = git(
    "--no-replace-objects",
    "show",
    "-s",
    "--no-show-signature",
    "--format=%B",
    oid,
  ).toString("utf8");
  requireThat(
    /^[a-z][a-z0-9-]*(?:\([^()\r\n]+\))?!?: \S[^\r\n]*\r?\n\r?\n/u.test(
      message,
    ),
    "commit policy: expected Conventional Commit and blank line",
  );
  const body = message.split("\n").slice(2);
  requireThat(
    !/^\s*(?:co-authored-by|ai-(?:assisted|authored|generated)-by)\s*:/imu.test(
      message,
    ),
    "commit policy: attribution prohibited",
  );
  requireThat(
    body.some((line) => nonblank(line) && !/^\s*[\w-]+:\s/u.test(line)),
    "commit policy: missing rationale body",
  );
}

function needsLegacyRetest({ record, context }) {
  return (
    !context &&
    !record.delivery &&
    record.state === "passing-awaiting-gates-or-review" &&
    [
      "lightweight-review",
      "commit-through-pre-commit-hook",
      "fast-gate",
      "commit-or-record-local-snapshot",
    ].includes(record.next_action)
  );
}

function modelingTool() {
  const sibling = path.resolve(scriptRoot, "../../event-modeling/bin/teml");
  if (fs.existsSync(sibling)) return sibling;
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const installed = JSON.parse(
    execFileSync("codex", ["plugin", "list", "--json"], { encoding: "utf8" }),
  ).installed;
  const version = installed.find(
    (p) => p.pluginId === "event-modeling@ai-plugins" && p.enabled !== false,
  )?.version;
  requireThat(
    /^\d+\.\d+\.\d+$/.test(version),
    "Install event-modeling@ai-plugins",
  );
  return path.join(
    home,
    "plugins/cache/ai-plugins/event-modeling",
    version,
    "bin/teml",
  );
}

function checkModel(root, prior, selection) {
  const config = path.join(root, ".development-system.toml");
  const enabled =
    fs.existsSync(config) &&
    execFileSync(
      "python3",
      [
        "-I",
        "-c",
        'import sys,tomllib; value=tomllib.load(open(sys.argv[1],"rb")).get("features",{}).get("event_modeling",False); sys.exit("Invalid event_modeling") if type(value)!=bool else print(value)',
        config,
      ],
      { encoding: "utf8" },
    ).trim() === "True";
  if (!enabled && !prior) return;
  const binding = selection ?? prior?.binding;
  requireThat(
    nonblank(binding),
    "Event Modeling required: select --slice FILE#Name or --exempt category:reason",
  );
  if (
    /^(documentation|modeling|infrastructure|refactoring):\s*\S/.test(binding)
  )
    return { binding };
  const [file, keys, ...extra] = binding.split("#");
  requireThat(
    !extra.length &&
      file &&
      !path.isAbsolute(file) &&
      keys?.split(",").every(nonblank),
    "Expected FILE#Slice[,Slice]",
  );
  const result = JSON.parse(
    execFileSync(modelingTool(), ["inspect", file, ...keys.split(",")], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
  requireThat(
    /^[0-9a-f]{64}$/.test(result.sha256),
    "Invalid Event Modeling evidence",
  );
  requireThat(
    selection || !prior || prior.sha256 === result.sha256,
    "Event Modeling approval changed. Reconcile and renew approval before restarting.",
  );
  return { binding, sha256: result.sha256 };
}

function workflowStatus() {
  repositoryRoot = gitText("rev-parse", "--show-toplevel");
  const current = predecessor();
  requireThat(
    current && !fs.existsSync(pending),
    "missing checkpoint or pending publication",
  );
  const { record, context } = current;
  checkModel(repositoryRoot, context?.event_model);
  const snapshotNow = snapshot(repositoryRoot);
  const source = sourceIdentity(repositoryRoot);
  const unchanged =
    equal(snapshotNow, record.snapshot) && source === context?.source_sha256;
  const action = record.next_action.split(":")[0];
  const operations = {
    "causal-edit": [
      "focused-check",
      "edit-pass",
      "edit-fail",
      "edit-invalid-test",
    ],
    "rewrite-invalid-test": ["focused-check", "edit-invalid-test", "edit-fail"],
    "lightweight-review": [
      "lightweight-review-pass",
      "lightweight-review-fail",
    ],
    "fast-gate": ["fast-gate-pass", "fast-gate-fail"],
    "commit-through-pre-commit-hook": ["commit-success", "hook-failure"],
    "commit-or-record-local-snapshot": [
      "commit-success",
      "local-snapshot-delivery",
    ],
    "verify-exact-commit": ["exact-verify-pass", "exact-verify-fail"],
    "repair-exact-identity-verification": ["exact-verify-retry"],
    "record-local-delivery": ["local-delivery"],
    "increment-review": [
      "increment-review-pass",
      "terminal-review-remediation",
    ],
    push: ["push-readback", "terminal-review-remediation"],
    complete: ["begin-edit"],
    "register-exact-sha-ci-monitor": [
      "ci-register",
      "terminal-review-remediation",
    ],
    "monitor-exact-sha-ci": ["ci-register", "terminal-review-remediation"],
    "enter-ci-recovery": ["ci-recovery", "ci-retry-diagnosis"],
    "terminal-review": ["terminal-review-pass", "terminal-review-remediation"],
  };
  for (const gate of [
    "increment-review",
    "push",
    "register-exact-sha-ci-monitor",
    "monitor-exact-sha-ci",
    "terminal-review",
  ]) {
    operations[gate].push("begin-edit");
  }
  const mode = context?.delivery_mode ?? record.delivery?.mode;
  if (record.state === "committed" && mode === "direct-to-trunk") {
    if (
      action === "terminal-review" ||
      (action === "push" && !record.gates.increment_review_receipt)
    ) {
      operations[action] = operations["increment-review"];
    } else if (action === "increment-review") {
      operations[action].push("increment-review-metadata-failure");
    }
  } else if (action === "terminal-review" && mode !== "local-only") {
    operations[action].push("ci-register");
  }
  const latest = new Map();
  for (const run of record.ci.runs) {
    latest.set(JSON.stringify([run.provider, run.run_id]), run.status);
  }
  if (
    unchanged &&
    [...latest.values()].some((status) =>
      ["queued", "running"].includes(status),
    )
  ) {
    operations[action]?.push("ci-observe");
  }
  const editing = ["causal-edit", "rewrite-invalid-test"].includes(action);
  const committing =
    action.startsWith("commit-") ||
    action === "repair-exact-identity-verification";
  const legacyIncrement =
    !context &&
    operations[action] === operations["increment-review"] &&
    mode === "direct-to-trunk" &&
    equal(snapshotNow, record.snapshot);
  if (legacyIncrement)
    operations[action] = [
      "increment-review-pass",
      "terminal-review-remediation",
    ];
  const sameHead = snapshotNow.head_oid === record.snapshot.head_oid;
  const retest = sameHead && needsLegacyRetest(current);
  const hookRecovery =
    sameHead &&
    mode &&
    action === "commit-through-pre-commit-hook" &&
    context?.source_sha256 !== source;
  if (retest) operations[action] = ["legacy-retest"];
  if (hookRecovery) operations[action] = ["hook-failure"];
  const legacyVerification =
    mode &&
    equal(snapshotNow, record.snapshot) &&
    ((!context && action === "verify-exact-commit") ||
      (action === "repair-exact-identity-verification" &&
        context &&
        !reviewedCommitSource(context)));
  const blocked =
    !retest &&
    (!mode ||
      (!legacyVerification &&
        !hookRecovery &&
        !legacyIncrement &&
        !unchanged &&
        !(editing && snapshotNow.head_oid === record.snapshot.head_oid) &&
        !(
          (committing || action === "increment-review") &&
          context?.source_sha256 === source
        )));
  if (action === "increment-review" && !unchanged && !legacyIncrement) {
    operations[action] = ["increment-review-metadata-failure"];
  }
  const reviews = {};
  for (const scope of ["increment", "terminal"]) {
    const receipt = record.gates[scope + "_review_receipt"];
    reviews[scope] = !receipt
      ? "missing"
      : unchanged &&
          receipt.source_sha256 === source &&
          receipt.head_oid === snapshotNow.head_oid &&
          receipt.baseline_oid === record.baseline_oid &&
          (scope === "increment" || receipt.scope === "final-acceptance")
        ? "current"
        : "renew";
  }
  requireThat(
    !fs.existsSync(pending) &&
      digest(fs.readFileSync(target)) === current.digest,
    "checkpoint changed during inspection",
  );
  return {
    next_action: record.next_action,
    expected_generation: record.generation + 1,
    expected_predecessor: current.digest,
    source_current: unchanged,
    reviews,
    hold: blocked ? "reconcile source or legacy evidence" : null,
    available_operations: blocked ? [] : (operations[action] ?? []),
  };
}

// Keep the deadline active until close, including pipes inherited by descendants.
function focusedCheck(root, argv, timeout) {
  return new Promise((resolve, reject) => {
    const interrupted = () => stop("verification interrupted or unavailable");
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
    for (const signal of signals) process.on(signal, interrupted);
    const child = spawn(argv[0], argv.slice(1), {
      cwd: root,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [],
      stderr = [];
    let size = 0,
      done = false;
    const timer = setTimeout(() => stop("verification timed out"), timeout);
    function stop(message) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") message += ": " + error.message;
        }
      }
      child.stdout.destroy();
      child.stderr.destroy();
      reject(new Error(message));
    }
    child.on("error", interrupted);
    for (const [stream, chunks] of [
      [child.stdout, stdout],
      [child.stderr, stderr],
    ]) {
      stream.on("error", interrupted);
      stream.on("data", (chunk) => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) stop("verification output limit exceeded");
        else chunks.push(chunk);
      });
    }
    child.once("close", (status) => {
      for (const signal of signals) process.off(signal, interrupted);
      if (done) return;
      if (!Number.isInteger(status)) return interrupted();
      done = true;
      clearTimeout(timer);
      resolve({
        status,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      });
    });
  });
}

async function prepare(operationId, operation, inputFile) {
  requireThat(validId(operationId), "invalid operation id");
  const input = readJson(inputFile);
  requireThat(
    input && typeof input === "object" && !Array.isArray(input),
    "operation input must be an object",
  );
  const guardedReview =
    operation === "terminal-review-pass" &&
    (Object.hasOwn(input, "expected_ref") ||
      Object.hasOwn(input, "expected_source_sha256"));
  const keys =
    operation === "focused-check" && Object.hasOwn(input, "expect")
      ? ["argv", "expect"]
      : operation === "initialize" && input.mode !== "local-only"
        ? [...specs.initialize, "remote", "ref"]
        : guardedReview
          ? [...evidenceKeys, "expected_ref", "expected_source_sha256"]
          : specs[operation];
  requireThat(
    keys !== undefined || operation === "read",
    "unknown checkpoint operation",
  );
  if (operation === "read") {
    requireThat(Object.keys(input).length === 0, "read takes an empty object");
    return { replayed: true, receipt: readJson(receiptPath(operationId)) };
  }
  const expectedKeys = [
    ...(["initialize", "begin-edit"].includes(operation) &&
    Object.hasOwn(input, "event_model")
      ? ["event_model"]
      : []),
    ...keys,
    "expected_generation",
    "expected_predecessor",
  ].sort();
  requireThat(
    equal(Object.keys(input).sort(), expectedKeys),
    `invalid fields for ${operation}; expected ${expectedKeys.join(", ")}`,
  );
  const requestDigest = digest(JSON.stringify(canonical({ operation, input })));
  if (fs.existsSync(receiptPath(operationId))) {
    const receipt = readJson(receiptPath(operationId));
    requireThat(
      receipt.request_sha256 === requestDigest,
      "operation id already used for different input",
    );
    if (["initialize", "begin-edit"].includes(operation))
      checkModel(gitText("rev-parse", "--show-toplevel"), receipt.event_model);
    if (guardedReview) requireGuardedReviewReplay(input, operationId);
    return { replayed: true, receipt };
  }
  requireThat(
    Number.isSafeInteger(input.expected_generation) &&
      input.expected_generation >= 0,
    "invalid expected generation",
  );
  requireThat(
    input.expected_predecessor === null ||
      /^[0-9a-f]{64}$/u.test(input.expected_predecessor),
    "invalid expected predecessor",
  );
  for (const key of keys)
    if (key !== "argv")
      requireThat(nonblank(input[key]), `${key} must be nonblank`);
  const current = predecessor();
  requireThat(
    input.expected_generation ===
      (current ? current.record.generation + 1 : 0) &&
      input.expected_predecessor === (current?.digest ?? null),
    "stale checkpoint generation or predecessor",
  );
  requireThat(
    (operation === "initialize") === (current === null),
    "initialize requires a missing checkpoint; other operations require a predecessor",
  );
  const root = gitText("rev-parse", "--show-toplevel");
  repositoryRoot = root;
  if (operation === "begin-edit" && current?.context?.event_model)
    requireThat(
      nonblank(input.event_model),
      "Select the approved slices or justify an exemption for this increment",
    );
  const eventModel = checkModel(
    root,
    current?.context?.event_model,
    input.event_model,
  );
  const reviewFence = guardedReview
    ? { ref: input.expected_ref, source_sha256: input.expected_source_sha256 }
    : null;
  if (reviewFence)
    requireTerminalReviewFence(root, reviewFence, input.expected_predecessor);
  const identity = snapshot(root);
  const source = sourceIdentity(root);
  let evidence = null;
  let evidenceBytes = null;
  if (keys.includes("receipt_file")) {
    const receiptFile = fs.realpathSync(input.receipt_file);
    requireThat(
      receiptFile !== root && !receiptFile.startsWith(`${root}/`),
      "evidence must be outside the worktree",
    );
    requireThat(
      fs.statSync(receiptFile).isFile(),
      "evidence must be a regular file",
    );
    const bytes = fs.readFileSync(receiptFile);
    requireThat(bytes.length > 0, "evidence must be nonempty");
    evidenceBytes = bytes;
    evidence = `${receiptFile} sha256=${digest(bytes)}`;
  }
  const gates = {
    lightweight_review_receipt: null,
    fast_gate_receipt: null,
    exact_identity_verification_receipt: null,
  };
  let record = current
    ? structuredClone(current.record)
    : {
        baseline_oid: identity.head_oid,
        snapshot: identity,
        state: "pushed-or-delivery-mode-equivalent",
        test: null,
        gates,
        delivery: null,
        ci: { runs: [], terminal_success_run_id: null },
        next_action: null,
      };
  const action = current?.record.next_action;
  let metadataRecovery;
  const requireAction = (...actions) =>
    requireThat(
      actions.includes(action),
      `${operation} cannot perform predecessor next_action ${action}`,
    );
  const requireSnapshot = () =>
    requireThat(
      equal(identity, current.record.snapshot) &&
        (!current.context || current.context.source_sha256 === source),
      "source or HEAD changed since predecessor; recovery hold",
    );
  const requireHead = () =>
    requireThat(
      identity.head_oid === current.record.snapshot.head_oid,
      "HEAD changed since predecessor; recovery hold",
    );
  const failGate = (kind, invalidTest = false) => {
    record.state = "failing";
    record.test = {
      command: input.command,
      receipt_ref: evidence,
      outcome: invalidTest ? "pass" : "fail",
      failure_kind: kind,
    };
    record.gates = gates;
    record.delivery = null;
    record.ci.terminal_success_run_id = null;
    record.next_action = `${invalidTest ? "rewrite-invalid-test" : "causal-edit"}: ${input.causal_repair}`;
  };
  const mode =
    input.mode ??
    current?.context?.delivery_mode ??
    current?.record.delivery?.mode;
  if (input.mode)
    requireThat(
      ["local-only", "direct-to-trunk", "pull-request"].includes(input.mode),
      "invalid delivery mode",
    );
  const previousMode =
    current?.context?.delivery_mode ?? current?.record.delivery?.mode;
  requireThat(
    !current ||
      (operation === "legacy-retest" && needsLegacyRetest(current)) ||
      ["local-only", "direct-to-trunk", "pull-request"].includes(previousMode),
    "delivery mode is unknown; continue with the compatibility full-record workflow and explicitly reconcile legacy delivery and review evidence before typed continuation",
  );
  // Historical receipts may veto a conflicting migration, never grant credit.
  if (operation === "legacy-retest" && fs.existsSync(receipts)) {
    for (const entry of fs.readdirSync(receipts)) {
      if (!entry.endsWith(".json")) continue;
      const prior = readJson(path.join(receipts, entry));
      if (prior.record.baseline_oid !== current.record.baseline_oid) continue;
      if (!prior.delivery_mode) continue;
      requireThat(
        (prior.delivery_mode === "local-only") === (mode === "local-only"),
        "legacy retest conflicts with retained delivery family",
      );
    }
  }
  if (input.mode && previousMode)
    requireThat(
      input.mode === previousMode ||
        (operation === "commit-success" &&
          ["direct-to-trunk", "pull-request"].includes(previousMode) &&
          ["direct-to-trunk", "pull-request"].includes(input.mode)),
      "delivery mode rebind cannot cross local-only and remote delivery gates",
    );
  if (requiresCommittedGitlinks(operation, current?.record, input.status))
    requireCommittedGitlinks(root, identity.head_oid);
  switch (operation) {
    case "initialize":
      requireThat(
        identity.tracked_sha256 === emptyHash &&
          identity.untracked_sha256 === emptyHash,
        "initialization requires a clean baseline",
      );
      if (mode !== "local-only")
        verifyRemote(input.remote, input.ref, identity.head_oid);
      record.delivery = {
        mode,
        commit_oid: null,
        pushed_oid: mode === "local-only" ? null : identity.head_oid,
        local_snapshot: mode === "local-only" ? source : null,
      };
      record.next_action = `causal-edit: ${input.causal_edit}`;
      break;
    case "begin-edit":
      requireThat(
        action !== "enter-ci-recovery",
        "begin-edit cannot bypass failed CI; use ci-recovery with actual failure evidence",
      );
      requireAction(
        "register-exact-sha-ci-monitor",
        "monitor-exact-sha-ci",
        "terminal-review",
        "increment-review",
        "push",
        "complete",
      );
      requireSnapshot();
      requireThat(
        ["committed", "pushed-or-delivery-mode-equivalent"].includes(
          record.state,
        ) &&
          record.gates.exact_identity_verification_receipt?.outcome ===
            "pass" &&
          current.context?.source_sha256 === source &&
          (record.delivery?.commit_oid === identity.head_oid ||
            (mode === "local-only"
              ? record.delivery?.local_snapshot === source
              : record.delivery?.pushed_oid === identity.head_oid)),
        "begin-edit requires unchanged verified and delivered source",
      );
      record.state = "awaiting-causal-edit";
      record.test = null;
      record.gates = gates;
      record.delivery = null;
      record.ci.terminal_success_run_id = null;
      record.next_action = `causal-edit: ${input.causal_edit}`;
      break;
    case "focused-check":
    case "legacy-retest":
    case "edit-pass":
    case "edit-fail":
    case "edit-invalid-test":
      requireThat(
        operation === "legacy-retest"
          ? needsLegacyRetest(current)
          : /^(causal-edit|rewrite-invalid-test): \S/u.test(action ?? ""),
        "edit result requires a pending causal edit",
      );
      requireHead();
      if (operation === "focused-check") {
        requireThat(
          Array.isArray(input.argv) &&
            input.argv.length > 0 &&
            input.argv.every(nonblank),
          "expected explicit verification argv",
        );
        requireThat(
          input.expect === undefined || input.expect === "red",
          "expected red or omit expect",
        );
        fs.mkdirSync(receipts, { recursive: true, mode: 0o700 });
        const timeout = Number(
          process.env.DEVELOPMENT_SYSTEM_FOCUSED_TIMEOUT_MS ?? 600000,
        );
        requireThat(
          Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 600000,
          "invalid focused check timeout",
        );
        const log = path.join(receipts, operationId + ".check");
        // Reserve this attempt before executing. An interrupted check is ambiguous.
        fs.writeFileSync(
          log,
          JSON.stringify({ requestDigest, source }) + "\n",
          { flag: "wx", mode: 0o600 },
        );
        syncFile(log);
        syncFile(receipts);
        const check = await focusedCheck(root, input.argv, timeout);
        requireThat(
          equal(identity, snapshot(root)) && sourceIdentity(root) === source,
          "source changed during verification",
        );
        const bytes = Buffer.concat([
          Buffer.from(
            JSON.stringify({
              requestDigest,
              argv: input.argv,
              exit: check.status,
              source,
            }) + "\n",
          ),
          check.stdout,
          check.stderr,
        ]);
        fs.writeFileSync(log, bytes, { flag: "r+" });
        syncFile(log);
        evidence = log + " sha256=" + digest(bytes);
        input.command = JSON.stringify(input.argv);
        if (
          check.status !== 0 ||
          input.expect === "red" ||
          action.startsWith("rewrite-invalid-test:")
        ) {
          input.causal_repair =
            "inspect focused check evidence and correct the failing behavior";
          failGate(
            check.status === 0 ? "invalid-test" : "focused-check",
            check.status === 0,
          );
          break;
        }
      }
      if (!["legacy-retest", "edit-pass", "focused-check"].includes(operation))
        failGate(
          operation === "edit-invalid-test"
            ? "invalid-test"
            : input.failure_kind,
          operation === "edit-invalid-test",
        );
      else {
        record.state = "passing-awaiting-gates-or-review";
        record.test = {
          command: input.command,
          receipt_ref: evidence,
          outcome: "pass",
          failure_kind: null,
        };
        record.gates = gates;
        record.delivery = null;
        record.ci.terminal_success_run_id = null;
        record.next_action = "lightweight-review";
      }
      break;
    case "lightweight-review-pass":
      requireAction("lightweight-review");
      requireSnapshot();
      requireThat(
        ["commit", "local-snapshot"].includes(input.route),
        "invalid review route",
      );
      requireThat(
        input.route !== "local-snapshot" || mode === "local-only",
        "local snapshot requires local-only mode",
      );
      record.gates.lightweight_review_receipt = evidence;
      record.next_action =
        input.route === "commit"
          ? "commit-through-pre-commit-hook"
          : "fast-gate";
      break;
    case "lightweight-review-fail":
    case "fast-gate-fail":
    case "hook-failure": {
      const [required, kind] = {
        "lightweight-review-fail": ["lightweight-review", "lightweight-review"],
        "fast-gate-fail": ["fast-gate", "fast-gate"],
        "hook-failure": ["commit-through-pre-commit-hook", "pre-commit-hook"],
      }[operation];
      requireAction(required);
      requireHead();
      failGate(kind);
      break;
    }
    case "fast-gate-pass":
      requireAction("fast-gate");
      requireSnapshot();
      record.gates.fast_gate_receipt = evidence;
      record.next_action = "commit-or-record-local-snapshot";
      break;
    case "commit-success":
      requireAction(
        "commit-through-pre-commit-hook",
        "commit-or-record-local-snapshot",
      );
      requireThat(
        identity.head_oid !== current.record.snapshot.head_oid &&
          gitText(
            "-c",
            "log.showSignature=false",
            "show",
            "-s",
            "--format=%P",
            "HEAD",
          ) === current.record.snapshot.head_oid,
        "commit-success requires an actual direct successor commit",
      );
      requireThat(
        identity.tracked_sha256 === emptyHash &&
          identity.untracked_sha256 === emptyHash,
        "commit-success requires the complete reviewed source to be committed",
      );
      requireThat(
        current.context?.source_sha256 === source,
        "commit does not match retained reviewed source identity",
      );
      record.state = "committed";
      record.gates.fast_gate_receipt ??= evidence;
      record.delivery = {
        mode,
        commit_oid: identity.head_oid,
        pushed_oid: null,
        local_snapshot: null,
      };
      record.next_action = "verify-exact-commit";
      break;
    case "exact-verify-pass":
    case "exact-verify-fail":
      requireAction("verify-exact-commit");
      requireSnapshot();
      if (operation === "exact-verify-pass") {
        requireThat(
          record.delivery.commit_oid === identity.head_oid &&
            (reviewedCommitSource(current.context) ??
              requireExactCandidate(identity.head_oid)) === source,
          "exact verification requires matching commit evidence",
        );
        verifyCommit(identity.head_oid);
      }
      record.gates.exact_identity_verification_receipt = {
        receipt_ref: evidence,
        outcome: operation === "exact-verify-pass" ? "pass" : "fail",
      };
      record.next_action =
        operation === "exact-verify-fail"
          ? "repair-exact-identity-verification"
          : mode === "local-only"
            ? "record-local-delivery"
            : mode === "direct-to-trunk"
              ? "increment-review"
              : "push";
      break;
    case "exact-verify-retry":
      requireAction("repair-exact-identity-verification");
      requireThat(
        identity.tracked_sha256 === emptyHash &&
          identity.untracked_sha256 === emptyHash &&
          current.context &&
          (identity.head_oid === current.record.snapshot.head_oid ||
            current.context.source_sha256 === source) &&
          (reviewedCommitSource(current.context) ??
            requireExactCandidate(identity.head_oid)) === source,
        "exact verification repair changed source; recovery hold",
      );
      if (identity.head_oid !== current.record.snapshot.head_oid) {
        requireRepairTree(current.record.snapshot.head_oid, identity.head_oid);
        requireThat(
          gitText(
            "-c",
            "log.showSignature=false",
            "show",
            "-s",
            "--format=%P",
            "HEAD",
          ) ===
            gitText(
              "-c",
              "log.showSignature=false",
              "show",
              "-s",
              "--format=%P",
              current.record.snapshot.head_oid,
            ),
          "exact verification repair must preserve commit ancestry",
        );
      }
      record.delivery.commit_oid = identity.head_oid;
      delete record.gates.terminal_review_receipt;
      delete record.gates.increment_review_receipt;
      record.gates.exact_identity_verification_receipt = null;
      record.next_action = "verify-exact-commit";
      break;
    case "local-delivery":
      requireAction("record-local-delivery");
      requireSnapshot();
      record.state = "pushed-or-delivery-mode-equivalent";
      record.delivery.local_snapshot = source;
      record.next_action = "terminal-review";
      break;
    case "local-snapshot-delivery":
      requireAction("commit-or-record-local-snapshot");
      requireSnapshot();
      requireThat(
        mode === "local-only",
        "local snapshot requires local-only mode",
      );
      record.state = "pushed-or-delivery-mode-equivalent";
      record.gates.exact_identity_verification_receipt = {
        receipt_ref: evidence,
        outcome: "pass",
      };
      record.delivery = {
        mode,
        commit_oid: null,
        pushed_oid: null,
        local_snapshot: source,
      };
      record.next_action = "terminal-review";
      break;
    case "push-readback": {
      requireAction("push");
      requireSnapshot();
      requireThat(
        mode !== "direct-to-trunk" ||
          (record.gates.increment_review_receipt?.head_oid ===
            identity.head_oid &&
            record.gates.increment_review_receipt?.source_sha256 === source &&
            record.gates.increment_review_receipt?.baseline_oid ===
              record.baseline_oid),
        "trunk push requires current independent increment review evidence",
      );
      verifyCommit(identity.head_oid);
      verifyRemote(input.remote, input.ref, identity.head_oid);
      record.state = "pushed-or-delivery-mode-equivalent";
      record.delivery.pushed_oid = identity.head_oid;
      record.next_action = "register-exact-sha-ci-monitor";
      break;
    }
    case "ci-register":
    case "ci-observe": {
      requireSnapshot();
      if (operation === "ci-register") {
        requireAction(
          "register-exact-sha-ci-monitor",
          "monitor-exact-sha-ci",
          "terminal-review",
        );
        requireThat(
          record.delivery?.mode !== "local-only" &&
            input.commit_oid === record.delivery?.pushed_oid,
          "CI registration must identify the exact pushed commit; diagnose a failed hold before retry registration",
        );
      }
      requireThat(
        ["queued", "running", "success", "failure"].includes(input.status),
        "invalid CI status",
      );
      const history = record.ci.runs.filter(
        (run) => run.provider === input.provider && run.run_id === input.run_id,
      );
      requireThat(
        operation === "ci-register" ? history.length === 0 : history.length > 0,
        "CI register/observe does not match retained run history",
      );
      if (history.length > 0) {
        const last = history.at(-1);
        requireThat(
          last.commit_oid === input.commit_oid &&
            !["success", "failure"].includes(last.status),
          "terminal CI run is immutable; register a new run for a retry",
        );
        requireThat(
          !(last.status === "running" && input.status === "queued"),
          "CI status cannot regress",
        );
      }
      record.ci.runs.push({
        provider: input.provider,
        run_id: input.run_id,
        commit_oid: input.commit_oid,
        status: input.status,
      });
      const applicable = input.commit_oid === record.delivery?.pushed_oid;
      if (input.status === "failure") {
        record.ci.interrupted_action ??= action;
        record.ci.terminal_success_run_id = null;
        record.next_action = "enter-ci-recovery";
      } else if (applicable && action !== "enter-ci-recovery") {
        const failed = record.ci.runs.some(
          (run) =>
            run.status === "failure" &&
            !(record.ci.recoveries ?? []).some(
              (proof) =>
                proof.provider === run.provider &&
                proof.run_id === run.run_id &&
                proof.commit_oid === run.commit_oid &&
                (proof.classification !== "caused" ||
                  proof.commit_oid !== input.commit_oid),
            ),
        );
        record.ci.terminal_success_run_id =
          input.status === "success" && !failed ? input.run_id : null;
        record.next_action = failed
          ? "enter-ci-recovery"
          : input.status === "success"
            ? record.gates.terminal_review_receipt?.scope === "final-acceptance"
              ? "complete"
              : "terminal-review"
            : "monitor-exact-sha-ci";
      }
      break;
    }
    case "ci-retry-diagnosis": {
      requireAction("enter-ci-recovery");
      requireSnapshot();
      requireThat(
        ["transient", "unrelated"].includes(input.classification),
        "same-source retry requires transient/unrelated diagnosis; caused failures require ci-recovery",
      );
      requireThat(
        record.ci.runs.some(
          (run) =>
            run.provider === input.provider &&
            run.run_id === input.run_id &&
            run.commit_oid === input.commit_oid &&
            run.status === "failure",
        ),
        "diagnosis must bind a recorded failed run",
      );
      record.ci.recoveries ??= [];
      requireThat(
        !record.ci.recoveries.some(
          (proof) =>
            proof.provider === input.provider &&
            proof.run_id === input.run_id &&
            proof.commit_oid === input.commit_oid,
        ),
        "CI diagnosis is immutable",
      );
      record.ci.recoveries.push({
        provider: input.provider,
        run_id: input.run_id,
        commit_oid: input.commit_oid,
        classification: input.classification,
        rationale: input.rationale,
        receipt_ref: evidence,
      });
      const remaining = record.ci.runs.some(
        (run) =>
          run.status === "failure" &&
          !record.ci.recoveries.some(
            (proof) =>
              proof.provider === run.provider &&
              proof.run_id === run.run_id &&
              proof.commit_oid === run.commit_oid,
          ),
      );
      if (!remaining) {
        const currentRuns = record.ci.runs.filter(
          (run) => run.commit_oid === record.delivery?.pushed_oid,
        );
        record.next_action = [
          "register-exact-sha-ci-monitor",
          "terminal-review",
          "complete",
        ].includes(record.ci.interrupted_action)
          ? currentRuns.length === 0
            ? "register-exact-sha-ci-monitor"
            : "monitor-exact-sha-ci"
          : (record.ci.interrupted_action ?? "monitor-exact-sha-ci");

        delete record.ci.interrupted_action;
      }
      break;
    }
    case "ci-recovery":
      requireAction("enter-ci-recovery");
      requireSnapshot();
      record.ci.recoveries ??= [];
      for (const run of record.ci.runs.filter(
        (run) => run.status === "failure",
      )) {
        if (
          !record.ci.recoveries.some(
            (proof) =>
              proof.provider === run.provider &&
              proof.run_id === run.run_id &&
              proof.commit_oid === run.commit_oid,
          )
        ) {
          record.ci.recoveries.push({
            provider: run.provider,
            run_id: run.run_id,
            commit_oid: run.commit_oid,
            classification: "caused",
            rationale: input.causal_repair,
            receipt_ref: evidence,
          });
        }
      }
      delete record.ci.interrupted_action;
      failGate("ci");
      break;
    case "increment-review-metadata-failure": {
      requireAction("increment-review");
      requireThat(
        record.state === "committed" &&
          mode === "direct-to-trunk" &&
          record.delivery.pushed_oid === null &&
          record.gates.exact_identity_verification_receipt?.outcome === "pass",
        "metadata recovery requires an unpublished verified trunk candidate",
      );
      requireThat(
        input.original_oid === record.snapshot.head_oid &&
          input.original_oid === record.delivery.commit_oid &&
          input.replacement_oid === identity.head_oid,
        "metadata recovery original/replacement identity mismatch",
      );
      requireThat(
        identity.tracked_sha256 === emptyHash &&
          identity.untracked_sha256 === emptyHash &&
          current.context?.source_sha256 === source,
        "metadata recovery changed source; recovery hold",
      );
      requireThat(
        git(
          "diff-index",
          "--cached",
          "--raw",
          "--ignore-submodules=none",
          "HEAD",
          "--",
        ).length === 0,
        "metadata recovery requires a clean index",
      );
      for (const oid of [input.original_oid, input.replacement_oid]) {
        requireThat(
          /^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(input.parent_oid) &&
            gitText("rev-parse", `${oid}^{tree}`) === input.tree_oid &&
            gitText(
              "-c",
              "log.showSignature=false",
              "show",
              "-s",
              "--format=%P",
              oid,
            ) === input.parent_oid,
          "metadata recovery must preserve the exact tree and single parent",
        );
      }
      const review = JSON.parse(evidenceBytes.toString("utf8"));
      requireThat(
        input.review_kind === "independent-publication" &&
          review.verdict === "NEEDS_CHANGES" &&
          review.candidate === input.original_oid &&
          Array.isArray(review.findings) &&
          review.findings.length > 0 &&
          review.findings.every(
            (finding) =>
              finding?.scope === "commit metadata" && nonblank(finding.title),
          ),
        "metadata recovery requires a failed independent metadata review of the original candidate",
      );
      requireThat(
        !record.ci.runs.some((run) =>
          [input.original_oid, input.replacement_oid].includes(run.commit_oid),
        ),
        "metadata recovery candidate has retained publication CI history",
      );
      // Older typed receipts did not retain remote authority. Bind this narrow
      // recovery to the currently configured trunk upstream, never a caller's
      // arbitrary clean remote. Read the actual push destination, not a cache.
      const branch = gitText("symbolic-ref", "HEAD");
      const upstream = gitText(
        "for-each-ref",
        "--format=%(upstream:remotename)%00%(upstream:remoteref)",
        branch,
      );
      requireThat(
        branch === input.ref &&
          input.remote !== "." &&
          upstream === `${input.remote}\0${input.ref}`,
        "metadata recovery requires the configured trunk upstream",
      );
      const pushUrls = gitText(
        "remote",
        "get-url",
        "--push",
        "--all",
        input.remote,
      ).split("\n");
      requireThat(
        pushUrls.length === 1,
        "metadata recovery requires one push destination",
      );
      // Do not expose credentials in Git diagnostics or retained receipts.
      if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(pushUrls[0])) {
        const url = new URL(pushUrls[0]);
        requireThat(
          !url.password &&
            !url.search &&
            !url.hash &&
            (url.protocol === "ssh:" || !url.username),
          "metadata recovery push URL must not embed credentials",
        );
      }
      verifyRemote(pushUrls[0], input.ref, input.parent_oid);
      metadataRecovery = {
        original_oid: input.original_oid,
        replacement_oid: input.replacement_oid,
        tree_oid: input.tree_oid,
        parent_oid: input.parent_oid,
        remote: input.remote,
        ref: input.ref,
        push_url_sha256: digest(pushUrls[0]),
        observed_remote_oid: input.parent_oid,
        review_kind: input.review_kind,
      };
      record.delivery.commit_oid = identity.head_oid;
      delete record.gates.terminal_review_receipt;
      delete record.gates.increment_review_receipt;
      record.gates.exact_identity_verification_receipt = {
        receipt_ref: evidence,
        outcome: "fail",
      };
      record.ci.terminal_success_run_id = null;
      record.next_action = "repair-exact-identity-verification";
      break;
    }
    case "increment-review-pass":
      // A legacy committed terminal-review checkpoint can migrate explicitly.
      requireAction("increment-review", "terminal-review", "push");
      requireSnapshot();
      requireThat(
        record.state === "committed" && mode === "direct-to-trunk",
        "increment review requires a verified trunk publication candidate",
      );
      verifyCommit(identity.head_oid);
      delete record.gates.terminal_review_receipt;
      record.gates.increment_review_receipt = {
        receipt_ref: evidence,
        head_oid: identity.head_oid,
        baseline_oid: record.baseline_oid,
        source_sha256: source,
      };
      record.next_action = "push";
      break;
    case "terminal-review-pass":
      requireAction("terminal-review");
      requireSnapshot();
      requireThat(
        record.state === "pushed-or-delivery-mode-equivalent",
        "final acceptance requires delivered source; use increment-review-pass before trunk publication",
      );
      record.gates.terminal_review_receipt = {
        scope: "final-acceptance",
        receipt_ref: evidence,
        head_oid: identity.head_oid,
        baseline_oid: record.baseline_oid,
        source_sha256: source,
      };
      record.next_action = "complete";
      break;
    case "terminal-review-remediation":
      requireAction(
        "increment-review",
        "push",
        "register-exact-sha-ci-monitor",
        "monitor-exact-sha-ci",
        "terminal-review",
      );
      requireSnapshot();
      failGate("terminal-review");
      break;
    default:
      fail("unsupported operation");
  }
  record.generation = input.expected_generation;
  record.predecessor_sha256 = input.expected_predecessor;
  record.snapshot = identity;
  return {
    operation_id: operationId,
    operation,
    request_sha256: requestDigest,
    record,
    source_sha256: source,
    delivery_mode: mode,
    ...(eventModel ? { event_model: eventModel } : {}),
    evidence_ref: evidence,
    ...(metadataRecovery ? { metadata_recovery: metadataRecovery } : {}),
    ...(reviewFence ? { terminal_review_fence: reviewFence } : {}),
  };
}

// Bound the passive status reader independently of the authoritative writer.
const maxStatusRecordBytes = 1024 * 1024;

function readBoundedRegularFile(latest) {
  const fd = fs.openSync(
    latest,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  let opened;
  let bytes;
  try {
    opened = fs.fstatSync(fd);
    requireThat(opened.isFile(), "expected a regular checkpoint file");
    requireThat(opened.size <= maxStatusRecordBytes, "checkpoint is too large");
    bytes = Buffer.allocUnsafe(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    requireThat(
      offset === opened.size,
      "checkpoint size changed while reading",
    );
    bytes = bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
  return { bytes, opened };
}

function readStatusRecord(latest) {
  const { bytes, opened } = readBoundedRegularFile(latest);
  const parsed = parseCheckpoint(bytes, { strictEncoding: true });
  requireThat(
    parsed.record.generation === 0 ||
      /^[a-f0-9]{64}$/u.test(parsed.record.predecessor_sha256 ?? ""),
    "invalid checkpoint predecessor digest",
  );
  return { ...parsed, opened };
}

function unchangedStatusFile(latest, opened) {
  const current = fs.lstatSync(latest, { throwIfNoEntry: false });
  return (
    current !== undefined &&
    ["dev", "ino", "size", "mtimeMs", "ctimeMs"].every(
      (key) => opened[key] === current[key],
    )
  );
}

function checkoutGitEnvironment(project) {
  const env = { ...process.env };
  // The status command observes --project, not an inherited index or Git dir.
  const localNames = execFileSync("git", ["rev-parse", "--local-env-vars"], {
    cwd: project,
    encoding: "utf8",
  });
  for (const name of localNames.trim().split("\n")) delete env[name];
  delete env.GIT_CEILING_DIRECTORIES;
  return env;
}

function checkpointStatus(project, id) {
  const env = checkoutGitEnvironment(project);
  const statusGit = (cwd, ...argv) =>
    execFileSync("git", argv, { cwd, env, encoding: "utf8" });
  const checkout = statusGit(project, "rev-parse", "--show-toplevel").slice(
    0,
    -1,
  );
  const common = statusGit(
    checkout,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ).slice(0, -1);
  // Git resolves refs only: no diff, filters, remote calls, or writer locks.
  const readHead = () => {
    try {
      return statusGit(
        checkout,
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD",
      ).trim();
    } catch (error) {
      if (error.status !== 1) throw error;
      return null;
    }
  };
  const head = readHead();
  const base = {
    checkout,
    head_oid: head,
    checkpoint_id: id ?? null,
    status: "unbound",
    reason: null,
    generation: null,
    record_sha256: null,
    next_action: null,
    recorded_head_oid: null,
    live_reconciliation: "not_performed",
  };
  if (id === undefined) return base;
  requireThat(/^[A-Za-z0-9._-]+$/u.test(id), "invalid checkpoint id");
  const latest = path.join(
    common,
    "development-system",
    "checkpoints",
    `${id}.latest`,
  );
  const pendingPath = `${latest}.pending-operation`;
  const hold = (reason) => ({ ...base, status: "hold", reason });
  const hasPending = () =>
    fs.lstatSync(pendingPath, { throwIfNoEntry: false }) !== undefined;
  try {
    if (hasPending()) return hold("pending_publication");
    const { record, digest: recordDigest, opened } = readStatusRecord(latest);
    const currentHead = readHead();
    if (head !== currentHead)
      return { ...hold("head_changed"), head_oid: currentHead };
    if (hasPending()) return hold("pending_publication");
    // Check identity after Git completes in case publication replaced the file.
    if (!unchangedStatusFile(latest, opened)) return hold("checkpoint_changed");
    const legacyReview =
      record.state === "committed" &&
      record.delivery.mode === "direct-to-trunk" &&
      (record.next_action === "terminal-review" ||
        (record.next_action === "push" &&
          record.gates.increment_review_receipt == null));
    const reason =
      record.snapshot.head_oid !== currentHead
        ? "head_mismatch"
        : legacyReview
          ? "legacy_review"
          : null;
    return {
      ...base,
      status: reason === null ? "recorded" : "hold",
      reason,
      generation: record.generation,
      record_sha256: recordDigest,
      next_action: record.next_action,
      recorded_head_oid: record.snapshot.head_oid,
    };
  } catch (error) {
    return hold(
      error.code === "ENOENT" ? "missing_checkpoint" : "invalid_checkpoint",
    );
  }
}

// Local half of resumption. The production caller must obtain expectedRef
// from task/forge reconciliation, not by echoing the current branch. This
// probe neither grants review credit nor authorizes a transition.
function committedTree(readGit, head) {
  return splitPaths(readGit("ls-tree", "--full-tree", "-r", "-z", head)).map(
    (entry) => {
      const tab = entry.indexOf(9);
      requireThat(tab > 0, "malformed Git tree entry");
      const [mode, , oid] = entry.subarray(0, tab).toString("ascii").split(" ");
      return { name: entry.subarray(tab + 1), mode, oid };
    },
  );
}

function discoverPiReviewOperation(record) {
  if (record.next_action !== "complete") return undefined;
  const evidence = record.gates.terminal_review_receipt?.receipt_ref;
  const digest = / sha256=([a-f0-9]{64})$/u.exec(evidence ?? "");
  requireThat(digest, "checkpoint has no Pi terminal review operation");
  return `pi-terminal-${digest[1]}`;
}

function requireRepairPushStage(record, candidate) {
  requireThat(
    record.delivery?.mode === "pull-request" &&
      record.state === "committed" &&
      record.next_action === "push" &&
      record.delivery.commit_oid === candidate &&
      record.delivery.pushed_oid === null &&
      record.gates.exact_identity_verification_receipt?.outcome === "pass",
    "checkpoint is not at the exact verified repair push stage",
  );
}

function inspectTerminalReview(
  project,
  id,
  expectedRef,
  operationId,
  repair = false,
) {
  requireThat(validId(id), "invalid checkpoint id");
  requireThat(
    expectedRef?.startsWith("refs/heads/"),
    "expected full branch ref",
  );
  gitEnvironment = {
    ...checkoutGitEnvironment(project),
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  repositoryRoot = project;
  git("check-ref-format", expectedRef);
  repositoryRoot = git("rev-parse", "--show-toplevel").toString().slice(0, -1);
  objectFormat = gitText("rev-parse", "--show-object-format");
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir")
    .toString()
    .slice(0, -1);
  const latest = path.join(
    common,
    "development-system",
    "checkpoints",
    `${id}.latest`,
  );
  const requireNoPending = () =>
    requireThat(
      !fs.lstatSync(`${latest}.pending-operation`, { throwIfNoEntry: false }),
      "pending checkpoint publication; recovery hold",
    );
  requireNoPending();
  const { record, digest: recordDigest, opened } = readStatusRecord(latest);
  const candidate = record.snapshot.head_oid;
  const gate = record.gates.terminal_review_receipt;
  if (operationId === null) operationId = discoverPiReviewOperation(record);
  if (repair) requireRepairPushStage(record, candidate);
  else
    requireThat(
      record.delivery?.mode === "pull-request" &&
        record.delivery.pushed_oid === candidate &&
        (operationId === undefined
          ? record.next_action === "terminal-review" && gate == null
          : record.next_action === "complete" &&
            gate?.scope === "final-acceptance"),
      "checkpoint is not at the expected pull-request terminal review stage",
    );
  const requireCandidate = () => {
    let ref;
    try {
      ref = gitText("symbolic-ref", "--quiet", "HEAD");
    } catch (error) {
      if (error.status !== 1) throw error;
    }
    requireThat(
      ref === expectedRef,
      "wrong worktree branch for terminal review",
    );
    const branch = Buffer.from(`branch ${expectedRef}`);
    const worktrees = splitPaths(git("worktree", "list", "--porcelain", "-z"));
    requireThat(
      worktrees.filter((field) => field.equals(branch)).length === 1,
      "terminal review branch does not identify a unique worktree",
    );
    requireThat(
      gitText("rev-parse", "HEAD") === candidate,
      "checkpoint candidate differs from HEAD",
    );
  };
  requireCandidate();
  requireThat(
    record.snapshot.tracked_sha256 === emptyHash &&
      record.snapshot.untracked_sha256 === emptyHash,
    "terminal review requires a recorded clean candidate",
  );
  const source = requireExactCandidate(candidate);
  const completion =
    operationId === undefined
      ? null
      : completedTerminalReview({
          latest,
          operationId,
          record,
          recordDigest,
          expectedRef,
          source,
        });
  requireCandidate();
  requireNoPending();
  requireThat(
    unchangedStatusFile(latest, opened),
    "checkpoint changed during reconciliation",
  );
  return {
    checkout: repositoryRoot,
    checkpoint_id: id,
    generation: record.generation,
    record_sha256: recordDigest,
    candidate_oid: candidate,
    baseline_oid: record.baseline_oid,
    source_sha256: source,
    ref: expectedRef,
    ci: record.ci,
    ...(completion ? { completion } : {}),
  };
}

function completedTerminalReview({
  latest,
  operationId,
  record,
  recordDigest,
  expectedRef,
  source,
}) {
  requireThat(validId(operationId), "invalid terminal review operation id");
  const file = path.join(`${latest}.operations`, `${operationId}.json`);
  const { bytes, opened } = readBoundedRegularFile(file);
  const receipt = JSON.parse(bytes.toString("utf8"));
  const gate = record.gates.terminal_review_receipt;
  requireThat(
    receipt.operation_id === operationId &&
      receipt.operation === "terminal-review-pass" &&
      receipt.record_sha256 === recordDigest &&
      equal(receipt.record, record) &&
      receipt.terminal_review_fence?.ref === expectedRef &&
      receipt.terminal_review_fence.source_sha256 === source &&
      receipt.evidence_ref === gate.receipt_ref &&
      gate.source_sha256 === source &&
      gate.head_oid === record.snapshot.head_oid &&
      gate.baseline_oid === record.baseline_oid &&
      unchangedStatusFile(file, opened),
    "completed checkpoint does not match the guarded review operation",
  );
  return {
    operation_id: operationId,
    predecessor_sha256: record.predecessor_sha256,
    evidence_ref: gate.receipt_ref,
  };
}

function requireGuardedReviewReplay(input, operationId) {
  const completed = inspectTerminalReview(
    gitText("rev-parse", "--show-toplevel"),
    path.basename(target, ".latest"),
    input.expected_ref,
    operationId,
  );
  requireThat(
    completed.source_sha256 === input.expected_source_sha256 &&
      completed.generation === input.expected_generation &&
      completed.completion.predecessor_sha256 === input.expected_predecessor,
    "completed checkpoint does not match the guarded review input",
  );
}

function requireTerminalReviewFence(root, fence, predecessorDigest) {
  const latest = path.basename(target);
  requireThat(latest.endsWith(".latest"), "invalid terminal-review target");
  const saved = { repositoryRoot, gitEnvironment, objectFormat };
  try {
    const live = inspectTerminalReview(root, latest.slice(0, -7), fence.ref);
    requireThat(
      live.record_sha256 === predecessorDigest &&
        live.source_sha256 === fence.source_sha256,
      "terminal-review worktree fence changed",
    );
  } finally {
    ({ repositoryRoot, gitEnvironment, objectFormat } = saved);
  }
}

try {
  switch (command) {
    case "inspect-repair-push":
    case "inspect-terminal-review":
    case "inspect-terminal-review-resume":
    case "inspect-completed-terminal-review":
      requireThat(
        args.length ===
          (command === "inspect-completed-terminal-review" ? 3 : 2),
        "invalid terminal review probe arguments",
      );
      process.stdout.write(
        `${JSON.stringify(
          inspectTerminalReview(
            target,
            args[0],
            args[1],
            command === "inspect-terminal-review-resume" ? null : args[2],
            command === "inspect-repair-push",
          ),
        )}\n`,
      );
      break;
    case "workflow-status":
      process.stdout.write(JSON.stringify(workflowStatus()) + "\n");
      break;
    case "status":
      process.stdout.write(
        `${JSON.stringify(checkpointStatus(target, args[0]))}\n`,
      );
      break;
    case "snapshot":
      repositoryRoot = gitText("rev-parse", "--show-toplevel");
      process.stdout.write(`${JSON.stringify(snapshot(repositoryRoot))}\n`);
      break;
    case "compatibility-route": {
      const [predecessorDigest, operationId] = args;
      const candidates = fs.existsSync(receipts)
        ? fs
            .readdirSync(receipts)
            .filter((name) => name.endsWith(".json"))
            .map((name) => path.join(receipts, name))
        : [];
      if (fs.existsSync(pending)) candidates.push(pending);
      const typed = candidates.some((file) => {
        const receipt = readJson(file);
        return (
          receipt.operation_id === operationId ||
          receipt.record_sha256 === predecessorDigest
        );
      });
      process.stdout.write(typed ? "typed\n" : "legacy\n");
      break;
    }
    case "recover":
      recover();
      break;
    case "read":
      process.stdout.write(
        `${JSON.stringify(readJson(receiptPath(args[0])))}\n`,
      );
      break;
    case "prepare":
      process.stdout.write(`${JSON.stringify(await prepare(...args))}\n`);
      break;
    case "stage": {
      const receipt = JSON.parse(fs.readFileSync(0, "utf8"));
      const bytes = fs.readFileSync(args[0]);
      requireThat(
        equal(JSON.parse(bytes.subarray(14)), receipt.record),
        "candidate differs from operation result",
      );
      // The writer's checkpoint-v1 checks deliberately apply Git filters.
      // Recheck raw bytes at the publication boundary as well, before creating
      // a durable intent that could otherwise recover stale source credit.
      repositoryRoot = gitText("rev-parse", "--show-toplevel");
      requireThat(
        sourceIdentity(repositoryRoot) === receipt.source_sha256,
        "raw source changed while publishing checkpoint; recovery hold",
      );
      if (receipt.terminal_review_fence)
        requireTerminalReviewFence(
          repositoryRoot,
          receipt.terminal_review_fence,
          receipt.record.predecessor_sha256,
        );
      if (
        requiresCommittedGitlinks(
          receipt.operation,
          predecessor()?.record,
          receipt.record.ci.runs.at(-1)?.status,
        )
      )
        requireCommittedGitlinks(
          repositoryRoot,
          receipt.record.snapshot.head_oid,
        );
      receipt.record_sha256 = digest(bytes);
      // The writer serializes JSON through jq. Preserve those exact bytes for
      // interrupted-publication reconciliation, independent of key ordering.
      receipt.record = JSON.parse(bytes.subarray(14));
      fs.mkdirSync(receipts, { recursive: true, mode: 0o700 });
      atomicJson(pending, receipt);
      break;
    }
    default:
      fail("invalid internal checkpoint operation command");
  }
} catch (error) {
  process.stderr.write(`checkpoint operation: ${error.message}\n`);
  process.exitCode = 3;
}
