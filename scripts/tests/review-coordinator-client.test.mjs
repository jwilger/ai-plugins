import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  piReviewerInputDigest,
  runPiReviewer,
} from "../../plugins/development-system/pi/reviewer-process.mjs";
import { runTerminalReviewAssignment } from "../../plugins/development-system/pi/terminal-review-assignment.mjs";
import { readJournaledAssignment } from "../../plugins/development-system/scripts/review-assignment-journal.mjs";
import { readReviewSourceEvidence } from "../../plugins/development-system/scripts/review-source-evidence.mjs";
import { withTerminalReviewCoordinator } from "../../plugins/development-system/scripts/review-coordinator-client.mjs";
import { observeReviewedOpenDelivery } from "../../plugins/development-system/scripts/delivery-open-review.mjs";
import { collectTerminalCleanEvidence } from "../../plugins/development-system/scripts/terminal-clean-evidence.mjs";
import { finalizeTerminalReview } from "../../plugins/development-system/scripts/terminal-review-finalize.mjs";
import {
  prepareTerminalReceipts,
  requireTerminalReceiptReadback,
} from "../../plugins/development-system/scripts/terminal-review-receipts.mjs";
import { runTerminalReview } from "../../plugins/development-system/scripts/terminal-review-run.mjs";
import { stepTerminalReview } from "../../plugins/development-system/scripts/terminal-review-step.mjs";
import { prepareTerminalReviewInput } from "../../plugins/development-system/scripts/terminal-review-input.mjs";
import { materializeTerminalReviewScope } from "../../plugins/development-system/scripts/terminal-review-scope.mjs";

async function checkoutFixture(t) {
  const checkout = await realpath(
    await mkdtemp(join(tmpdir(), "review-coordinator-")),
  );
  t.after(() => rm(checkout, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: checkout });
  return checkout;
}

async function fakeCoordinator(t, mode = "healthy") {
  const checkout = await checkoutFixture(t);
  const native = join(checkout, "coordinator");
  await writeFile(
    native,
    `#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const readline = require("node:readline");
assert.deepEqual(process.argv.slice(2), ["--service", "plugin-advisory", "--harness", "pi"]);
const mode = ${JSON.stringify(mode)};
let initialized = false;
let statusObserved = false;
const emit = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
(async () => {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") {
      emit(id, { protocolVersion: params.protocolVersion, serverInfo: { name: "development-discipline" }, capabilities: {} });
    } else if (method === "notifications/initialized") initialized = true;
    else {
      assert.equal(method, "tools/call");
      assert.equal(initialized, true);
      assert.equal(params.arguments.project_root, process.cwd());
      if (params.name === "workspace-reader.status") {
        statusObserved = true;
        emit(id, { structuredContent: { configuration: "configured", authority: "advisory", final_review_protocol: {
          contract_version: mode === "stale" ? 2 : 3, minimum_clean_iterations: 1,
          scoped_coverage: true, explicit_policy_migration: true, durable_pending_assignment_recovery: true,
        } } });
      } else {
        assert.equal(statusObserved, true);
        fs.appendFileSync("calls", params.name + "\\n");
        if (mode === "lost") process.exit(1);
        if (mode === "hang") continue;
        if (mode === "committed-error") {
          if (params.name === "final_review.plan") {
            fs.writeFileSync("planned", JSON.stringify({ ...params.arguments, state_fingerprint: "planned" }), {flag:"wx"});
            console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "response too large" } }));
            continue;
          }
          return emit(id, { structuredContent: { state_ref: JSON.parse(fs.readFileSync("planned", "utf8")) } });
        }
        emit(id, { content: [{ type: "text", text: JSON.stringify({ assigned: params.name }) }] });
      }
    }
  }
})();
`,
    { mode: 0o700 },
  );
  return {
    checkout,
    native,
    timeout: 1000,
    session: {
      project_root: checkout,
      session_id: "synthetic-session",
      work_item_id: "20300418-k7q2",
    },
  };
}

test("attests and calls tools on the same project-bound Pi advisory connection", async (t) => {
  const args = await fakeCoordinator(t);
  const result = await withTerminalReviewCoordinator(
    args,
    async ({ policy, call }) => {
      assert.equal(policy.contract_version, 3);
      await assert.rejects(
        call("setup.apply", { project_root: args.checkout }),
        /outside/,
      );
      await assert.rejects(
        call("final_review.advance", { state_ref: { project_root: "/other" } }),
        /outside/,
      );
      await assert.rejects(
        call("final_review.plan", { ...args.session, config_path: "/other" }),
        /outside/,
      );
      await assert.rejects(
        call("final_review.plan", {
          ...args.session,
          model_roles: { lens_review: "override" },
        }),
        /outside/,
      );
      await assert.rejects(
        call("final_review.advance", {
          state_ref: { ...args.session, session_id: "other-in-same-repo" },
        }),
        /outside/,
      );
      return call("final_review.assess_risk", {
        project_root: args.checkout,
        session_id: args.session.session_id,
      });
    },
  );
  assert.equal(result.assigned, "final_review.assess_risk");
  assert.equal(
    await readFile(join(args.checkout, "calls"), "utf8"),
    "final_review.assess_risk\n",
  );
});

test("stale protocol never invokes the review callback", async (t) => {
  const args = await fakeCoordinator(t, "stale");
  await assert.rejects(
    withTerminalReviewCoordinator(args, () => assert.fail()),
    /protocol is incompatible/,
  );
});

for (const mode of ["lost", "hang"]) {
  test(`${mode} coordinator response holds without repeating the write`, async (t) => {
    const args = await fakeCoordinator(t, mode);
    await assert.rejects(
      withTerminalReviewCoordinator(args, ({ call }) =>
        call("final_review.plan", args.session),
      ),
      /outcome unknown; reconcile before retry/,
    );
    assert.equal(
      await readFile(join(args.checkout, "calls"), "utf8"),
      "final_review.plan\n",
    );
  });
}

test("RPC error after a committed write requires readback on a new connection", async (t) => {
  const args = await fakeCoordinator(t, "committed-error");
  await assert.rejects(
    withTerminalReviewCoordinator(args, ({ call }) =>
      call("final_review.plan", args.session),
    ),
    /reconcile before retry/,
  );
  const resumed = await withTerminalReviewCoordinator(args, ({ call }) =>
    call("final_review.resume_latest", args.session),
  );
  assert.deepEqual(resumed.state_ref, {
    ...args.session,
    state_fingerprint: "planned",
  });
  assert.equal(
    await readFile(join(args.checkout, "calls"), "utf8"),
    "final_review.plan\nfinal_review.resume_latest\n",
  );
});

async function wireReviewFixture(t, reply) {
  const calls = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      calls.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices) =>
        response.write(
          `data: ${JSON.stringify({
            id: "fixture-coordinator-exchange",
            object: "chat.completion.chunk",
            created: 1,
            model: "exact-fixture",
            choices,
          })}\n\n`,
        );
      send([
        {
          index: 0,
          delta: { role: "assistant", content: JSON.stringify(reply) },
          finish_reason: null,
        },
      ]);
      send([{ index: 0, delta: {}, finish_reason: "stop" }]);
      response.end("data: [DONE]\n\n");
    } catch {
      response.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(), "pi-native-review-wire-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, "fixture.mjs");
  const config = {
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        api: "openai-completions",
        apiKey: "fixture",
        models: [{ id: "exact-fixture", name: "Fixture" }],
      },
    },
  };
  await writeFile(
    cli,
    `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const args = process.argv;
writeFileSync(join(args[args.indexOf("--agent-dir") + 1], "models.json"), ${JSON.stringify(JSON.stringify(config))});
args[1] = ${JSON.stringify(process.env.PI_REVIEW_TEST_ENTRY)};
await import(pathToFileURL(args[1]));
`,
  );
  return {
    calls,
    invoke: (input) => runPiReviewer({ ...input, cli, timeout: 12_000 }),
  };
}

async function nativeReviewFixture(t, modern) {
  const checkout = await checkoutFixture(t);
  const native = process.env.PI_REVIEW_NATIVE_ENTRY;
  const git = (...args) =>
    execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  const commit = (message) =>
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      message,
    );
  await writeFile(
    join(checkout, ".development-system.toml"),
    "schema_version = 3\n[scopes.source]\ncategory = 'source'\ninclude = ['README.md']\n[commands.test]\nargv = ['true']\ncapability = 'tests'\nnetwork = 'denied'\n",
  );
  git("add", ".development-system.toml");
  commit("Baseline");
  const baseline = git("rev-parse", "HEAD");
  await writeFile(join(checkout, "README.md"), "Synthetic review candidate\n");
  git("add", "README.md");
  commit("Candidate");
  const candidate = git("rev-parse", "HEAD");
  const checkpoint = {
    checkout,
    candidate_oid: candidate,
    baseline_oid: baseline,
    checkpoint_id: "20300418-k7q2",
    generation: 41,
    ref: "refs/heads/fixture",
    source_sha256: "d".repeat(64),
    record_sha256: "a".repeat(64),
  };
  const materialized = await materializeTerminalReviewScope(checkpoint, {
    probeCheckout: async () => checkpoint,
  });
  const prepared = prepareTerminalReviewInput({
    observation: {
      checkpoint,
      candidate,
      origin: "fixture/synthetic",
      taskRevision: "e".repeat(40),
      taskStem: "20300418-k7q2-fixture",
      taskPrUrl: "https://github.com/fixture/synthetic/pull/307",
      originUrl: "https://github.com/fixture/synthetic.git",
      minimumCleanReceipts: 1,
      pullNumber: 307,
      runs: [{ event: "push", workflowId: 5, id: 11, attempt: 1 }],
    },
    scope: materialized,
    intent: {
      userRequest: "Review synthetic documentation.",
      acceptanceCriteria: ["Describe the synthetic candidate."],
      verificationPaths: ["README.md"],
    },
  });
  const { session, scope } = prepared;
  const bind = { checkout, native, session };
  const planned = await withTerminalReviewCoordinator(
    bind,
    async ({ call }) => {
      assert.equal(await call("final_review.resume_latest", session), null);
      const risk = await call("final_review.assess_risk", scope);
      assert.equal(risk.assignments.length, 1);
      const [scout] = risk.assignments;
      assert.equal(
        scout.shared_test_evidence.id,
        scope.shared_test_evidence.id,
      );
      // A deterministic scout stub exercises persistence, not independent review credit.
      return call("final_review.plan", {
        ...scope,
        work_item_id: session.work_item_id,
        unrelated_finding_policy: { default: "report" },
        risk_assessment: {
          assignment_id: scout.assignment_id,
          subagent_key: scout.subagent_key,
          overall_risk: "medium",
          dimensions: scout.review_dimensions.map((lens) => ({
            lens,
            risk: lens === "correctness-behavior" ? "medium" : "none",
            evidence: "Synthetic review scope.",
            plausible_failure: "A documentation claim can be inaccurate.",
            material_impact: "User may follow inaccurate guidance.",
            uncertain: false,
          })),
          exceptional_triggers: [],
          split_required: false,
          plan_assumptions: [],
          findings: [],
          shared_test_evidence_id: scout.shared_test_evidence.id,
          ...(modern && {
            coverage_policy: {
              artifact_kind: "code",
              freshness_identity: scope.shared_test_evidence.id,
              requirements: [
                {
                  lens: "correctness-behavior",
                  scope_paths: ["README.md"],
                  required_samples: 1,
                  escalation: null,
                },
              ],
            },
          }),
          caller_attestation: {
            model_role: scout.model_role,
            fresh_context: true,
            closed_after_result: true,
          },
        },
      });
    },
  );
  const recover = (expected) =>
    withTerminalReviewCoordinator(bind, async ({ call }) => {
      const resumed = await call("final_review.resume_latest", session);
      assert.deepEqual(resumed.state_ref, expected);
      assert.equal(resumed.complete, false);
      const { assignments } = await call("final_review.pending_assignments", {
        state_ref: resumed.state_ref,
      });
      assert.ok(
        assignments.some(({ lens }) => lens === "correctness-behavior"),
      );
      const recovered = [];
      for (const reference of assignments) {
        assert.ok(reference.subagent_key);
        const { assignment } = await call("final_review.pending_assignments", {
          state_ref: resumed.state_ref,
          subagent_key: reference.subagent_key,
        });
        assert.equal(assignment.model_role, reference.model_role);
        assert.equal(
          assignment.shared_test_evidence.id,
          scope.shared_test_evidence.id,
        );
        assert.equal(typeof assignment.prompt, "string");
        assert.equal(typeof assignment.result_schema, "object");
        recovered.push(assignment);
      }
      return recovered;
    });
  const first = await recover(planned.state_ref);
  assert.deepEqual(first, await recover(planned.state_ref));
  let scopedStep;
  let wire;
  let reviewerSession;
  if (modern) {
    assert.equal(first.length, 1);
    const [assignment] = first;
    const source = await readReviewSourceEvidence(checkpoint, ["README.md"], {
      probeCheckout: async () => checkpoint,
    });
    const routes = new Map([
      [assignment.model_role, { provider: "fixture", model: "exact-fixture" }],
    ]);
    const result = {
      lens: assignment.lens,
      subagent_key: assignment.subagent_key,
      status: "clean",
      shared_test_evidence_id: scope.shared_test_evidence.id,
      additional_broad_test_run: false,
      coverage_evidence: {
        dependency_blobs: { "README.md": source.files[0].after.identity },
      },
    };
    const dispatch = {
      assignment,
      prepared,
      source,
      routes,
      journal: join(checkout, ".git", "test-journal"),
    };
    await assert.rejects(
      runTerminalReviewAssignment(
        { ...dispatch, routes: new Map() },
        assert.fail,
      ),
      /no exact Pi route/,
    );
    await assert.rejects(
      runTerminalReviewAssignment(
        { ...dispatch, source: { ...source, files: [] } },
        assert.fail,
      ),
      /source evidence is incomplete/,
    );
    await assert.rejects(
      runTerminalReviewAssignment(
        {
          ...dispatch,
          source: {
            ...source,
            checkpoint: { ...source.checkpoint, candidate_oid: baseline },
          },
        },
        assert.fail,
      ),
      /not bound to the current checkpoint/,
    );
    if (process.env.PI_REVIEW_TEST_ENTRY)
      wire = await wireReviewFixture(t, result);
    const returned = await runTerminalReviewAssignment(
      dispatch,
      async (input) => {
        assert.ok(input.packet.includes("Synthetic review candidate"));
        const envelope = JSON.parse(input.packet.split("\n\n")[2]);
        assert.deepEqual(envelope.identifiers, {
          lens: assignment.lens,
          subagent_key: assignment.subagent_key,
          shared_test_evidence_id: scope.shared_test_evidence.id,
        });
        if (wire) {
          const response = await wire.invoke(input);
          reviewerSession = response.sessionId;
          return response;
        }
        reviewerSession = "test-only-stub";
        return {
          provider: input.provider,
          model: input.model,
          inputDigest: piReviewerInputDigest(input),
          sessionId: "test-only-stub",
          api: "fixture",
          text: JSON.stringify(result),
        };
      },
    );
    const { exchange_sha256, ...lifecycle } =
      returned.result.caller_attestation;
    assert.match(exchange_sha256, /^[0-9a-f]{64}$/u);
    assert.deepEqual(
      { ...returned.result, caller_attestation: lifecycle },
      {
        ...result,
        caller_attestation: {
          model_role: assignment.model_role,
          fresh_context: true,
          closed_after_result: true,
        },
      },
    );
    assert.deepEqual(
      returned,
      await runTerminalReviewAssignment(dispatch, assert.fail),
    );
    scopedStep = {
      reconcile: async () => prepared,
      dispatch: (current) =>
        runTerminalReviewAssignment(
          { ...dispatch, assignment: current },
          assert.fail,
        ),
    };
    await assert.rejects(
      stepTerminalReview(
        { prepared, native },
        {
          ...scopedStep,
          dispatch: assert.fail,
          reconcile: async () => ({
            ...prepared,
            taskRevision: "changed-board",
          }),
        },
      ),
      /evidence changed/,
    );
  }
  let advanced = planned;
  const requiredRounds = modern ? 1 : 3;
  for (let attempt = 0; attempt < requiredRounds; attempt++) {
    assert.notEqual(
      advanced.complete,
      true,
      "required rounds must not be skipped",
    );
    const previous = advanced.state_ref;
    const lenses = attempt === 0 ? first : await recover(previous);
    if (scopedStep) {
      let observedAfterDispatch = false;
      await assert.rejects(
        stepTerminalReview(
          { prepared, native },
          {
            reconcile: async () =>
              observedAfterDispatch
                ? { ...prepared, taskRevision: "changed-after-review" }
                : prepared,
            async dispatch(assignment) {
              const exchange = await scopedStep.dispatch(assignment);
              observedAfterDispatch = true;
              return exchange;
            },
          },
        ),
        /evidence changed/,
      );
      await recover(previous);
      const round = await stepTerminalReview({ prepared, native }, scopedStep);
      assert.equal(round.phase, "round-submitted");
      assert.notDeepEqual(round.stateRef, previous);
      advanced = await withTerminalReviewCoordinator(bind, ({ call }) =>
        call("final_review.resume_latest", session),
      );
      assert.deepEqual(advanced.state_ref, round.stateRef);
      const replay = await stepTerminalReview(
        { prepared, native },
        { ...scopedStep, dispatch: assert.fail },
      );
      assert.deepEqual(replay, {
        phase: "advisory-complete",
        stateRef: round.stateRef,
      });
      continue;
    }
    advanced = await withTerminalReviewCoordinator(bind, ({ call }) =>
      call("final_review.advance", {
        state_ref: previous,
        current_diff_hash: scope.diff_hash,
        lens_results: lenses.map((lens) => ({
          lens: lens.lens,
          subagent_key: lens.subagent_key,
          status: "clean",
          shared_test_evidence_id: scope.shared_test_evidence.id,
          additional_broad_test_run: false,
          caller_attestation: {
            model_role: lens.model_role,
            fresh_context: true,
            closed_after_result: true,
            exchange_sha256: "a".repeat(64),
          },
        })),
      }),
    );
    assert.notDeepEqual(advanced.state_ref, previous);
  }
  assert.equal(advanced.complete, true);
  const completed = await withTerminalReviewCoordinator(bind, ({ call }) =>
    call("final_review.resume_latest", session),
  );
  assert.equal(completed.complete, true);
  assert.equal(completed.terminal, true);
  assert.equal(completed.next_tool, null);
  assert.deepEqual(completed.state_ref, advanced.state_ref);
  assert.notDeepEqual(completed.state_ref, planned.state_ref);
  await withTerminalReviewCoordinator(bind, async ({ call }) => {
    const state_ref = completed.state_ref;
    if (modern) {
      const input = {
        prepared,
        journal: join(checkout, ".git", "test-journal"),
      };
      const clean = await collectTerminalCleanEvidence(input, call);
      assert.equal(clean.reviews.length, 1);
      assert.deepEqual(clean.stateRef, state_ref);
      const [receipt] = prepareTerminalReceipts({ prepared, collected: clean });
      assert.match(receipt.review_id, /^pi-[a-f0-9]{64}$/u);
      assert.match(receipt.reviewer_identity, /^pi-session-[a-f0-9]{64}$/u);
      assert.equal(
        receipt.commit_range,
        `${prepared.checkpoint.baseline_oid}..${prepared.checkpoint.candidate_oid}`,
      );
      assert.deepEqual(receipt.requested_verification_scope, [
        ":(literal)README.md",
      ]);
      assert.equal(
        JSON.parse(receipt.evidence).exchange,
        clean.reviews[0].exchangeDigest,
      );
      const observed = {
        in_current_clean_streak: true,
        receipt: {
          ...receipt,
          reviewer_type: "independent-final-review",
          scope: { paths: ["README.md"] },
          verification_scope: { paths: ["README.md"] },
          source_fingerprint: `sha256:v5:${"a".repeat(64)}`,
          verification_fingerprint: `sha256:v5:${"b".repeat(64)}`,
        },
      };
      assert.equal(requireTerminalReceiptReadback(receipt, observed), true);
      assert.equal(
        requireTerminalReceiptReadback(receipt, {
          receipt: null,
          in_current_clean_streak: false,
        }),
        false,
      );
      assert.throws(
        () =>
          requireTerminalReceiptReadback(receipt, {
            ...observed,
            in_current_clean_streak: false,
          }),
        /no longer clean/,
      );
      assert.throws(
        () =>
          requireTerminalReceiptReadback(receipt, {
            ...observed,
            receipt: { ...observed.receipt, evidence: "previous candidate" },
          }),
        /conflicting/,
      );
      const handoffDirectory = await realpath(
        await mkdtemp(join(tmpdir(), "pi-handoff-test-")),
      );
      t.after(() => rm(handoffDirectory, { recursive: true, force: true }));
      let checkpointWrites = 0;
      let expectedEvidence;
      let savedRequest;
      let savedBundle;
      const ports = {
        reconcile: async () => prepared,
        readReview: async (id) => {
          assert.equal(id, receipt.review_id);
          return {
            ...structuredClone(observed),
            task: {
              stem: prepared.taskStem,
              status: "in-progress",
              pr_url: prepared.taskPrUrl,
              ci_recovery_hold: false,
              revision: prepared.taskRevision,
              minimum_clean_reviews: prepared.minimumCleanReceipts,
            },
          };
        },
        publish: async () =>
          assert.fail("an existing exact receipt must never be rewritten"),
        writeCheckpoint: async (_prior, op, request) => {
          checkpointWrites++;
          savedRequest = JSON.parse(await readFile(request, "utf8"));
          savedBundle = JSON.parse(
            await readFile(savedRequest.receipt_file, "utf8"),
          );
          expectedEvidence = `${savedRequest.receipt_file} sha256=${op.slice("pi-terminal-".length)}`;
          throw new Error(
            "fixture clock interrupted after checkpoint publication",
          );
        },
        readCheckpoint: async (prior, op) => ({
          ...prior,
          generation: prior.generation + 1,
          record_sha256: "c".repeat(64),
          completion: {
            operation_id: op,
            predecessor_sha256: prior.record_sha256,
            evidence_ref: expectedEvidence,
          },
        }),
      };
      const handoff = { prepared, collected: clean, journal: handoffDirectory };
      await assert.rejects(
        finalizeTerminalReview(
          { ...handoff, prepared: { ...prepared, minimumCleanReceipts: 2 } },
          ports,
        ),
        /Tiber minimum/,
      );
      assert.equal(checkpointWrites, 0);
      const finished = await finalizeTerminalReview(handoff, ports);
      assert.equal(finished.generation, 42);
      assert.equal(checkpointWrites, 1);
      const replayInput = {
        input: { native },
        expected: {
          generation: 41,
          candidate: prepared.checkpoint.candidate_oid,
        },
        journal: handoffDirectory,
        action: "finalize",
      };
      const replayPorts = {
        preflight: async ({ allowCompleted }) => {
          assert.equal(allowCompleted, true);
          return { ...prepared, checkpoint: finished };
        },
        readReceipt: async ({ reviewId }) => ports.readReview(reviewId),
        connect: assert.fail,
        finalize: assert.fail,
        materializeScope: assert.fail,
      };
      assert.deepEqual(
        await runTerminalReview(replayInput, replayPorts),
        finished,
      );
      await assert.rejects(
        runTerminalReview(replayInput, {
          ...replayPorts,
          readReceipt: async (input) => ({
            ...(await replayPorts.readReceipt(input)),
            in_current_clean_streak: false,
          }),
        }),
        /no longer clean/,
      );
      await assert.rejects(
        runTerminalReview(
          {
            ...replayInput,
            expected: { ...replayInput.expected, generation: 40 },
          },
          replayPorts,
        ),
        /selected generation and candidate/,
      );
      const checkedDelivery = {
        ...prepared,
        checkpoint: finished,
        candidate: finished.candidate_oid,
        next: "mark-legacy-ready",
      };
      const deliveryPorts = {
        preflight: async () => checkedDelivery,
        readReceipt: replayPorts.readReceipt,
      };
      assert.deepEqual(
        await observeReviewedOpenDelivery(replayInput, deliveryPorts),
        checkedDelivery,
      );
      await assert.rejects(
        observeReviewedOpenDelivery(replayInput, {
          ...deliveryPorts,
          readReceipt: async (input) => ({
            ...(await replayPorts.readReceipt(input)),
            in_current_clean_streak: false,
          }),
        }),
        /no longer clean/,
      );
      let observations = 0;
      await assert.rejects(
        observeReviewedOpenDelivery(replayInput, {
          ...deliveryPorts,
          preflight: async () =>
            ++observations === 1
              ? checkedDelivery
              : { ...checkedDelivery, taskRevision: "f".repeat(40) },
        }),
        /evidence changed while confirming completion/,
      );
      assert.equal(observations, 2);
      assert.equal(checkpointWrites, 1);
      assert.equal(
        savedRequest.expected_generation,
        prepared.checkpoint.generation + 1,
      );
      assert.equal(
        savedRequest.expected_predecessor,
        prepared.checkpoint.record_sha256,
      );
      assert.deepEqual(savedBundle.receipts, [
        JSON.parse(JSON.stringify(observed.receipt)),
      ]);
      const replay = await collectTerminalCleanEvidence(input, call);
      assert.deepEqual(
        prepareTerminalReceipts({ prepared, collected: replay }),
        [receipt],
      );
      assert.throws(
        () =>
          prepareTerminalReceipts({
            prepared,
            collected: {
              ...clean,
              reviews: [...clean.reviews, ...clean.reviews],
            },
          }),
        /repeated independent reviewer/,
      );
      await assert.rejects(
        collectTerminalCleanEvidence(
          {
            ...input,
            prepared: {
              ...prepared,
              checkpoint: {
                ...prepared.checkpoint,
                candidate_oid: prepared.checkpoint.baseline_oid,
              },
            },
          },
          call,
        ),
        /scope does not match this candidate/,
      );
      await assert.rejects(
        collectTerminalCleanEvidence(input, async (name, args) => {
          const response = await call(name, args);
          if (name === "final_review.yield_report")
            response.rounds[0].clean = false;
          return response;
        }),
        /unsupported finding/,
      );
    }
    const report = await call("final_review.yield_report", { state_ref });
    assert.equal(report.rounds.length, requiredRounds);
    for (const round of report.rounds) {
      const evidence = await call("final_review.evidence", {
        state_ref,
        evidence_ref: round.evidence_ref,
      });
      const attempts = evidence.round_evidence.review_attempts;
      assert.ok(attempts.length);
      for (const attempt of attempts) {
        const exchangeDigest = attempt.caller_attestation.exchange_sha256;
        if (modern) {
          const recovered = await readJournaledAssignment(
            join(checkout, ".git", "test-journal"),
            {
              sessionId: session.session_id,
              assignmentKey: attempt.subagent_key,
              exchangeDigest,
            },
          );
          assert.equal(recovered.sessionId, reviewerSession);
          if (wire) {
            assert.equal(recovered.responseId, "fixture-coordinator-exchange");
            assert.equal(recovered.api, "openai-completions");
            assert.equal(
              wire.calls.length,
              1,
              "the isolated reviewer was not rerun",
            );
            assert.ok(!wire.calls[0].tools?.length);
          }
          assert.equal(
            JSON.parse(recovered.text).subagent_key,
            attempt.subagent_key,
          );
        } else {
          assert.equal(exchangeDigest, "a".repeat(64));
        }
        assert.equal(attempt.actual_model, null);
      }
    }
  });
}

for (const modern of [false, true]) {
  test(
    `native Pi service recovers ${modern ? "scoped v3" : "legacy"} review across processes without workflow handoff`,
    { skip: !process.env.PI_REVIEW_NATIVE_ENTRY },
    (t) => nativeReviewFixture(t, modern),
  );
}
