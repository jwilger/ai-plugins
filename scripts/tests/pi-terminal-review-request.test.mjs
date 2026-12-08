import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  readTerminalReviewRequest,
  terminalReviewCredentials,
} from "../../plugins/development-system/pi/terminal-review-request.mjs";
import { runTerminalReview } from "../../plugins/development-system/scripts/terminal-review-run.mjs";

const request = {
  checkpointId: "20300418-k7q2",
  generation: 41,
  candidate: "093f011955de75e48503d302ed6d08851c0ef2fd",
  origin: "example/fixture",
  baseRef: "main",
  requiredRuns: [
    { event: "push", workflowId: 301 },
    { event: "pull_request", workflowId: 302 },
  ],
  intent: {
    userRequest: "Resume synthetic review",
    acceptanceCriteria: ["Candidate only"],
    verificationPaths: ["ci.yml"],
  },
  routes: [{ role: "lead", provider: "openai", model: "fixture-model" }],
};

async function prepare(t) {
  const directory = await mkdtemp(join(tmpdir(), "pi-review-request-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const checkout = join(directory, "checkout");
  await mkdir(checkout);
  const file = join(directory, "request.json");
  await writeFile(file, JSON.stringify(request), { mode: 0o600 });
  return { checkout, file, id: request.checkpointId };
}

test("operator request binds the configured candidate and routes without credentials on disk", async (t) => {
  const option = await readTerminalReviewRequest(await prepare(t));
  assert.equal(option.input.id, request.checkpointId);
  assert.deepEqual(option.expected, {
    generation: 41,
    candidate: request.candidate,
  });
  assert.equal(option.routes.get("lead").credential, undefined);
  assert.throws(
    () => terminalReviewCredentials(option.routes, {}),
    /credential unavailable/,
  );
  const routes = terminalReviewCredentials(option.routes, {
    OPENAI_API_KEY: "test-only",
  });
  assert.equal(routes.get("lead").credential, "test-only");
  assert.equal(option.routes.get("lead").credential, undefined);
});

test("loads an explicit eligible reviewer policy and rejects duplicate identities", async (t) => {
  const args = await prepare(t);
  const eligible = ["fixture-reviewer-node"];
  await writeFile(
    args.file,
    JSON.stringify({ ...request, eligibleReviewerIds: eligible }),
  );
  assert.deepEqual(
    (await readTerminalReviewRequest(args)).input.eligibleReviewerIds,
    new Set(eligible),
  );
  await writeFile(
    args.file,
    JSON.stringify({
      ...request,
      eligibleReviewerIds: [...eligible, ...eligible],
    }),
  );
  await assert.rejects(
    readTerminalReviewRequest(args),
    /invalid eligible GitHub reviewer IDs/,
  );
});

test("ready creation uses explicit branch and metadata and never accepts draft input", async (t) => {
  const args = await prepare(t);
  const readyPull = {
    branch: "fixture/review",
    title: "Synthetic title",
    body: "",
  };
  await writeFile(args.file, JSON.stringify({ ...request, readyPull }));
  const observed = await readTerminalReviewRequest(args);
  assert.equal(observed.input.expectedRef, "refs/heads/fixture/review");
  assert.equal(observed.title, readyPull.title);
  assert.equal(observed.body, readyPull.body);
  for (const invalid of [
    { ...readyPull, draft: true },
    { ...readyPull, branch: "main" },
    { ...readyPull, branch: "refs/heads/review" },
  ]) {
    await writeFile(
      args.file,
      JSON.stringify({ ...request, readyPull: invalid }),
    );
    await assert.rejects(
      readTerminalReviewRequest(args),
      /invalid ready pull request metadata/,
    );
  }
});

test("repair request pins the old head and cannot target trunk or mix with creation", async (t) => {
  const args = await prepare(t);
  const repair = {
    branch: "fixture/review",
    oldHead: "b".repeat(40),
    checks: request.requiredRuns.map((run) => ({
      ...run,
      context: `ci: ${run.event}`,
      appId: 41,
    })),
  };
  await writeFile(args.file, JSON.stringify({ ...request, repair }));
  const observed = await readTerminalReviewRequest(args);
  assert.equal(observed.input.expectedRef, "refs/heads/fixture/review");
  assert.equal(observed.oldHead, repair.oldHead);
  for (const change of [
    { repair: { ...repair, branch: "main" } },
    { repair: { ...repair, oldHead: request.candidate } },
    { readyPull: { branch: repair.branch, title: "Fixture", body: "" } },
  ]) {
    await writeFile(
      args.file,
      JSON.stringify({ ...request, repair, ...change }),
    );
    await assert.rejects(
      readTerminalReviewRequest(args),
      /invalid linked repair identity/,
    );
  }
});

test("landing uses an explicit main CI policy, not candidate workflow defaults", async (t) => {
  const args = await prepare(t);
  assert.equal(
    (await readTerminalReviewRequest(args)).input.requiredMainWorkflows,
    undefined,
  );
  for (const requiredMainWorkflows of [[701, 702], [], [701, 701], ["701"]]) {
    await writeFile(
      args.file,
      JSON.stringify({ ...request, requiredMainWorkflows }),
    );
    if (
      requiredMainWorkflows.length === 2 &&
      requiredMainWorkflows[1] === 702
    ) {
      assert.deepEqual(
        (await readTerminalReviewRequest(args)).input.requiredMainWorkflows,
        [701, 702],
      );
    } else {
      await assert.rejects(
        readTerminalReviewRequest(args),
        /invalid required main workflow IDs/,
      );
    }
  }
});

test("rejects a mismatched checkpoint, ambiguous paths and nonprivate request files", async (t) => {
  const args = await prepare(t);
  await assert.rejects(
    readTerminalReviewRequest({ ...args, id: "20261126-jk45" }),
    /checkpoint binding/,
  );
  const local = join(args.checkout, "request.json");
  await writeFile(local, JSON.stringify(request), { mode: 0o600 });
  await assert.rejects(
    readTerminalReviewRequest({ ...args, file: local }),
    /outside the checkout/,
  );
  const alias = `${args.file}.alias`;
  await symlink(args.file, alias);
  await assert.rejects(
    readTerminalReviewRequest({ ...args, file: alias }),
    /non-symlink/,
  );
  await chmod(args.file, 0o640);
  await assert.rejects(readTerminalReviewRequest(args), /private regular file/);
});

test("rejects an exact candidate or generation mismatch before materialization and dispatch", async (t) => {
  const option = await readTerminalReviewRequest(await prepare(t));
  for (const checkpoint of [
    { generation: 40, candidate_oid: request.candidate },
    { generation: 41, candidate_oid: "a".repeat(40) },
  ]) {
    await assert.rejects(
      runTerminalReview(
        { ...option, action: "review" },
        {
          preflight: async () => ({ checkpoint }),
          materializeScope: () =>
            assert.fail("must not materialize stale scope"),
          dispatch: () => assert.fail("must not dispatch stale checkpoint"),
        },
      ),
      /selected generation and candidate/,
    );
  }
});
