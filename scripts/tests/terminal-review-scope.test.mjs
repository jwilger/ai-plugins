import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readReviewSourceEvidence } from "../../plugins/development-system/scripts/review-source-evidence.mjs";
import { materializeTerminalReviewScope } from "../../plugins/development-system/scripts/terminal-review-scope.mjs";

const hasher = fileURLToPath(
  new URL(
    "../../plugins/development-system/components/development-discipline/scripts/final-review-scope-hash.sh",
    import.meta.url,
  ),
);

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "terminal-review-fixture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const checkout = join(dir, "repo");
  const git = (...argv) =>
    execFileSync("git", ["-C", dir, ...argv], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "review", checkout);
  const inRepo = (...argv) => git("-C", checkout, ...argv);
  inRepo("config", "user.email", "fixture@example.invalid");
  inRepo("config", "user.name", "Fixture");
  inRepo("config", "commit.gpgsign", "false");
  const original = "old name";
  const destination = "new\nname";
  await writeFile(join(checkout, original), "line one\nline two\n");
  inRepo("add", "--all");
  inRepo("commit", "-qm", "baseline");
  const baseline = inRepo("rev-parse", "HEAD");
  await rename(join(checkout, original), join(checkout, destination));
  inRepo("add", "--all");
  inRepo("commit", "-qm", "rename");
  const candidate = inRepo("rev-parse", "HEAD");
  const checkpoint = {
    checkout,
    checkpoint_id: "20300418-k7q2",
    generation: 41,
    record_sha256: "a".repeat(64),
    source_sha256: "b".repeat(64),
    candidate_oid: candidate,
    baseline_oid: baseline,
    ref: "refs/heads/review",
  };
  return { dir, checkpoint, original, destination, inRepo };
}

test("captures both rename endpoints and hashes them with the shared stage-aware helper", async (t) => {
  const { dir, checkpoint, original, destination } = await fixture(t);
  const file = join(dir, "inventory");
  await writeFile(file, `${original}\0${destination}\0`);
  const expectedHash = execFileSync(
    "bash",
    [
      hasher,
      "--project-root",
      checkpoint.checkout,
      "--scope",
      "base",
      "--baseline-commit",
      checkpoint.baseline_oid,
      "--changed-files-from",
      file,
    ],
    { encoding: "utf8" },
  ).trim();
  let reads = 0;
  const scope = await materializeTerminalReviewScope(checkpoint, {
    async probeCheckout(...args) {
      assert.deepEqual(args, [
        checkpoint.checkout,
        checkpoint.checkpoint_id,
        checkpoint.ref,
      ]);
      reads++;
      return checkpoint;
    },
  });
  assert.equal(reads, 2);
  assert.deepEqual(scope.changedFiles, [destination, original]);
  assert.equal(scope.diffHash, expectedHash);
  assert.match(scope.candidatePatch, /new file mode/);
  assert.match(scope.candidatePatch, /deleted file mode/);
});

test("rejects a changed checkpoint rather than handing off captured evidence", async (t) => {
  const { checkpoint } = await fixture(t);
  let reads = 0;
  await assert.rejects(
    materializeTerminalReviewScope(checkpoint, {
      async probeCheckout() {
        return ++reads === 1 ? checkpoint : { ...checkpoint, generation: 42 };
      },
    }),
    /checkpoint or checkout changed/,
  );
});

test("reads complete baseline, deletion and dependency blobs using literal committed paths", async (t) => {
  const { checkpoint, original, inRepo } = await fixture(t);
  const path = "nested/[dependency]*";
  await mkdir(join(checkpoint.checkout, "nested"));
  await writeFile(join(checkpoint.checkout, path), "pinned dependency\n");
  inRepo("add", "--all");
  inRepo("commit", "-qm", "committed dependency");
  checkpoint.candidate_oid = inRepo("rev-parse", "HEAD");
  const deletedOid = inRepo(
    "rev-parse",
    `${checkpoint.baseline_oid}:${original}`,
  );
  const addedOid = inRepo("rev-parse", `${checkpoint.candidate_oid}:${path}`);
  await writeFile(
    join(checkpoint.checkout, path),
    "mutable checkout content\n",
  );
  const source = await readReviewSourceEvidence(checkpoint, [original, path], {
    probeCheckout: async () => checkpoint,
  });
  assert.equal(source.checkpoint.candidate_oid, checkpoint.candidate_oid);
  assert.deepEqual(source.files, [
    {
      path: original,
      before: {
        identity: `100644:${deletedOid}`,
        text: "line one\nline two\n",
      },
      after: { identity: "absent" },
    },
    {
      path,
      before: { identity: "absent" },
      after: { identity: `100644:${addedOid}`, text: "pinned dependency\n" },
    },
  ]);
});

test("refuses symlinks, unknown dependencies, unsafe paths and stale observed source", async (t) => {
  const { checkpoint, original, inRepo } = await fixture(t);
  await symlink("../../outside", join(checkpoint.checkout, "pointer"));
  inRepo("add", "pointer");
  inRepo("commit", "-qm", "symlink");
  checkpoint.candidate_oid = inRepo("rev-parse", "HEAD");
  const probeCheckout = async () => checkpoint;
  for (const [path, reason] of [
    ["pointer", /regular Git blob/],
    ["untracked", /absent from both/],
    [".git/config", /path inventory/],
  ]) {
    await assert.rejects(
      readReviewSourceEvidence(checkpoint, [path], { probeCheckout }),
      reason,
    );
  }
  let reads = 0;
  await assert.rejects(
    readReviewSourceEvidence(checkpoint, [original], {
      probeCheckout: async () =>
        ++reads === 1 ? checkpoint : { ...checkpoint, generation: 42 },
    }),
    /checkpoint or checkout changed/,
  );
});

test("holds instead of truncating an oversized immutable candidate patch", async (t) => {
  const { checkpoint, inRepo } = await fixture(t);
  await writeFile(
    join(checkpoint.checkout, "large"),
    `${"x".repeat(100)}\n`.repeat(2400),
  );
  inRepo("add", "large");
  inRepo("commit", "-qm", "large diff");
  checkpoint.candidate_oid = inRepo("rev-parse", "HEAD");
  await assert.rejects(
    materializeTerminalReviewScope(checkpoint, {
      async probeCheckout() {
        return checkpoint;
      },
    }),
    /exceeded the configured capture bound/,
  );
});
