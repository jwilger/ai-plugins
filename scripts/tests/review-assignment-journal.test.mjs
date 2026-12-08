import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { piReviewerInputDigest } from "../../plugins/development-system/pi/reviewer-process.mjs";
import {
  claimDeliveryArm,
  claimDirectSquash,
  readCleanAutoMergeRejection,
  readDeliveryArm,
  recordCleanAutoMergeRejection,
  readJournaledAssignment,
  reviewerExchangeDigest,
  runJournaledAssignment,
} from "../../plugins/development-system/scripts/review-assignment-journal.mjs";

const exec = promisify(execFile);
const intent = {
  sessionId: "coordinator-session-exact-candidate",
  assignmentKey: "lens-42",
  modelRole: "pi-reviewer",
  provider: "openai",
  model: "fixture-model",
  packet: "Exact pending assignment and candidate evidence",
};
const assignment = { ...intent, inputDigest: piReviewerInputDigest(intent) };
const exchange = {
  provider: assignment.provider,
  model: assignment.model,
  inputDigest: assignment.inputDigest,
  api: "fixture-api",
  sessionId: "independent-child",
  text: '{"finding":"synthetic"}',
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "review-journal-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "private-journal");
}

async function child(directory, crash = false) {
  const module = new URL(
    "../../plugins/development-system/scripts/review-assignment-journal.mjs",
    import.meta.url,
  );
  return exec(process.execPath, [
    "--input-type=module",
    "--eval",
    `
    import { runJournaledAssignment } from ${JSON.stringify(module.href)};
    const result = await runJournaledAssignment(${JSON.stringify(directory)}, ${JSON.stringify(assignment)}, () => {
      ${crash ? "process.exit(75);" : "throw new Error('must not redispatch');"}
    });
    console.log(JSON.stringify(result));
  `,
  ]);
}

test("a delivery arm claim survives a restart and cannot be replaced", async (t) => {
  const directory = await fixture(t);
  const operation = `pi-terminal-${"a".repeat(64)}`;
  const arm = { candidate: "b".repeat(40), pullNumber: 307 };
  const module = new URL(
    "../../plugins/development-system/scripts/review-assignment-journal.mjs",
    import.meta.url,
  );
  await exec(process.execPath, [
    "--input-type=module",
    "--eval",
    `
    import { claimDeliveryArm } from ${JSON.stringify(module.href)};
    if (!(await claimDeliveryArm(...${JSON.stringify([directory, operation, arm])}))) process.exit(1);
  `,
  ]);
  assert.deepEqual(await readDeliveryArm(directory, operation), arm);
  assert.equal(await claimDeliveryArm(directory, operation, arm), false);
  await assert.rejects(
    claimDeliveryArm(directory, operation, { ...arm, pullNumber: 308 }),
    /conflicting delivery arm intent/,
  );
});

test("separate processes share an exact one-shot direct squash claim", async (t) => {
  const directory = await fixture(t);
  const operation = `pi-terminal-${"9".repeat(64)}`;
  const arm = { candidate: "b".repeat(40), pullNumber: 307 };
  const args = [directory, operation, arm];
  await claimDeliveryArm(...args);
  await assert.rejects(
    claimDirectSquash(...args),
    /matching auto-merge rejection/,
  );
  await assert.rejects(
    recordCleanAutoMergeRejection(directory, operation, {
      ...arm,
      pullNumber: 308,
    }),
    /does not match recorded intent/,
  );
  await recordCleanAutoMergeRejection(...args);
  assert.deepEqual(
    await readCleanAutoMergeRejection(directory, operation),
    arm,
  );
  const module = new URL(
    "../../plugins/development-system/scripts/review-assignment-journal.mjs",
    import.meta.url,
  );
  await exec(process.execPath, [
    "--input-type=module",
    "--eval",
    `
    import { claimDirectSquash } from ${JSON.stringify(module.href)};
    if (!(await claimDirectSquash(...${JSON.stringify(args)}))) process.exit(1);
  `,
  ]);
  assert.equal(await claimDirectSquash(...args), false);
});

test("a second process recovers the exact completed response without dispatch", async (t) => {
  const directory = await fixture(t);
  const recorded = await runJournaledAssignment(
    directory,
    assignment,
    async () => exchange,
  );
  assert.deepEqual(recorded, {
    ...exchange,
    completedAt: recorded.completedAt,
  });
  assert.equal(
    new Date(recorded.completedAt).toISOString(),
    recorded.completedAt,
  );
  assert.deepEqual(JSON.parse((await child(directory)).stdout), recorded);
  const changed = { ...intent, packet: "mutated scope" };
  await assert.rejects(
    runJournaledAssignment(
      directory,
      { ...changed, inputDigest: piReviewerInputDigest(changed) },
      assert.fail,
    ),
    /conflicting assignment intent/,
  );
});

test("persisted coordinator correlation recovers only the exact assignment response", async (t) => {
  const directory = await fixture(t);
  const saved = await runJournaledAssignment(
    directory,
    assignment,
    async () => exchange,
  );
  const correlation = {
    sessionId: assignment.sessionId,
    assignmentKey: assignment.assignmentKey,
    exchangeDigest: reviewerExchangeDigest(saved),
  };
  assert.deepEqual(
    await readJournaledAssignment(directory, correlation),
    saved,
  );
  await assert.rejects(
    readJournaledAssignment(directory, {
      ...correlation,
      exchangeDigest: "a".repeat(64),
    }),
    /does not match journaled response/,
  );
  await assert.rejects(
    readJournaledAssignment(directory, {
      ...correlation,
      sessionId: "superseded-candidate",
    }),
    /missing dispatch intent/,
  );
});

test("a process dying after intent publication holds on restart", async (t) => {
  const directory = await fixture(t);
  await assert.rejects(child(directory, true), { code: 75 });
  await assert.rejects(child(directory), (error) =>
    /outcome unknown/.test(error.stderr),
  );
  assert.equal((await readdir(directory)).length, 1);
});

test("concurrent dispatch cannot launch a second reviewer", async (t) => {
  const directory = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const first = runJournaledAssignment(directory, assignment, () => {
    started.resolve();
    return finish.promise;
  });
  await started.promise;
  try {
    await assert.rejects(
      runJournaledAssignment(directory, assignment, assert.fail),
      /outcome unknown/,
    );
  } finally {
    finish.resolve(exchange);
    await first;
  }
});

test("untrusted journal storage and mismatched host provenance hold", async (t) => {
  const directory = await fixture(t);
  await assert.rejects(
    runJournaledAssignment(directory, assignment, async () => ({
      ...exchange,
      inputDigest: "wrong",
    })),
    /matching host provenance/,
  );
  await assert.rejects(
    runJournaledAssignment(directory, assignment, assert.fail),
    /outcome unknown/,
  );
  const intentFile = (await readdir(directory))[0];
  const resultFile = join(
    directory,
    intentFile.replace(".intent.json", ".result.json"),
  );
  const forged = join(directory, "forged");
  await writeFile(forged, "{}", { mode: 0o600 });
  await symlink(forged, resultFile);
  await assert.rejects(
    runJournaledAssignment(directory, assignment, assert.fail),
    /safely open journal record/,
  );
});
