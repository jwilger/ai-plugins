import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openReviewedReadyPull } from "../../plugins/development-system/scripts/delivery-ready-pull.mjs";
import { requestGitHubReadyPull } from "../../plugins/development-system/scripts/github-ready-creation.mjs";
import {
  pushCiRecoveryRepair,
  pushReviewedRepair,
} from "../../plugins/development-system/scripts/delivery-repair-push.mjs";
import test from "node:test";
import { closeReviewedDelivery } from "../../plugins/development-system/scripts/delivery-closure.mjs";

import {
  reconcileGitHubLandedDelivery,
  reconcileGitHubOpenDelivery,
  reconcileGitHubRepairProtection,
} from "../../plugins/development-system/scripts/github-delivery-policy.mjs";
import {
  armGitHubSquashAutoMerge,
  cleanAutoMergeRejection,
  requestGitHubDirectSquash,
} from "../../plugins/development-system/scripts/github-auto-merge.mjs";
import { restoreGitHubLegacyReadiness } from "../../plugins/development-system/scripts/github-legacy-readiness.mjs";
import {
  reconcileGitHubTerminalReview,
  reconcileGitHubUnlinkedCandidate,
} from "../../plugins/development-system/scripts/github-terminal-review.mjs";
import {
  observeGitHubLandedDelivery,
  observeGitHubOpenDelivery,
  observeGitHubRepairProtection,
  observeGitHubTerminalReview,
  observeGitHubUnlinkedCandidate,
  readCreatedReadyPull,
} from "../../plugins/development-system/scripts/github-review-readback.mjs";
import {
  observeTerminalReviewReceipt,
  preflightLandedDelivery,
  preflightOpenDelivery,
  preflightRepairPush,
  preflightPreOpenReview,
  preflightTerminalReview,
} from "../../plugins/development-system/scripts/terminal-review-preflight.mjs";
import { prepareTerminalReviewInput } from "../../plugins/development-system/scripts/terminal-review-input.mjs";
import { publishTerminalReceipt } from "../../plugins/development-system/scripts/terminal-receipt-publication.mjs";

const candidate = "093f011955de75e48503d302ed6d08851c0ef2fd";
const superseded = "a".repeat(40);
const repo = "fixture/paper-kite";
const url = `https://github.com/${repo}/pull/307`;

test("unlinked review uses exact signed push CI without crediting PR CI", () => {
  const linked = fixture();
  const input = {
    ...linked,
    checkpoint: {
      ...linked.checkpoint,
      ci: {
        terminal_success_run_id: "101",
        runs: [linked.checkpoint.ci.runs[0]],
      },
    },
    task: { ...linked.task, pr_mr_url: null },
    requiredRuns: [linked.requiredRuns[0]],
    openPulls: [],
  };
  assert.deepEqual(reconcileGitHubUnlinkedCandidate(input), {
    pullNumber: null,
    candidate,
    runs: [{ event: "push", workflowId: 12, id: 101, attempt: 1 }],
  });
  for (const [patch, reason] of [
    [{ task: linked.task }, /active unlinked task/],
    [{ openPulls: [linked.pull] }, /absence of open pull requests/],
    [{ openPulls: undefined }, /absence of open pull requests/],
    [{ requiredRuns: linked.requiredRuns }, /push-only CI/],
    [{ checkpoint: linked.checkpoint }, /terminal CI run/],
    [
      { commit: { sha: candidate, verification: { verified: false } } },
      /signature/,
    ],
  ])
    assert.throws(
      () => reconcileGitHubUnlinkedCandidate({ ...input, ...patch }),
      reason,
    );
});

test("unlinked GitHub readback holds if a PR appears or the remote branch moves", async () => {
  const linked = fixture();
  const branch = linked.pull.head.ref;
  const { checkpoint } = linked;
  const input = {
    ...linked,
    id: checkpoint.checkpoint_id,
    checkout: checkpoint.checkout,
    expectedRef: checkpoint.ref,
    task: { ...linked.task, pr_mr_url: null },
    requiredRuns: [linked.requiredRuns[0]],
  };
  const local = {
    ...checkpoint,
    ci: { terminal_success_run_id: "101", runs: [checkpoint.ci.runs[0]] },
  };
  for (const race of [null, "pull", "branch"]) {
    let refs = 0;
    let pulls = 0;
    const observation = observeGitHubUnlinkedCandidate(input, {
      probeCheckout: async (root, id, ref) => {
        assert.deepEqual(
          [root, id, ref],
          [input.checkout, input.id, input.expectedRef],
        );
        return local;
      },
      get: async (endpoint, { paginate }) => {
        if (
          endpoint ===
          `repos/${repo}/pulls?state=open&head=${encodeURIComponent(`fixture:${branch}`)}&per_page=100`
        ) {
          assert.equal(paginate, true);
          return [++pulls === 2 && race === "pull" ? [linked.pull] : []];
        }
        if (endpoint === `repos/${repo}/git/ref/heads/${branch}`) {
          return {
            ref: checkpoint.ref,
            object: {
              type: "commit",
              sha: ++refs === 2 && race === "branch" ? superseded : candidate,
            },
          };
        }
        if (endpoint === `repos/${repo}/git/commits/${candidate}`)
          return linked.commit;
        if (
          endpoint ===
          `repos/${repo}/actions/runs?head_sha=${candidate}&per_page=100`
        ) {
          assert.equal(paginate, true);
          return [{ total_count: 1, workflow_runs: [linked.workflowRuns[0]] }];
        }
        throw new Error(`Unexpected read: ${endpoint}`);
      },
    });
    if (race)
      await assert.rejects(
        observation,
        /absence of an open pull request|branch moved/,
      );
    else assert.equal((await observation).pullNumber, null);
  }
});

test("ready creation reconciles a lost response without issuing a duplicate request", async (t) => {
  const linked = fixture();
  const journal = await mkdtemp(join(tmpdir(), "ready-create-"));
  t.after(() => rm(journal, { force: true, recursive: true }));
  const request = {
    input: {
      id: linked.task.id,
      origin: repo,
      baseRef: "main",
      expectedRef: linked.checkpoint.ref,
    },
    expected: { candidate, generation: linked.checkpoint.generation },
    title: "Paper kite fixture",
    body: "Synthetic review fixture",
    journal,
  };
  let writes = 0;
  let authorizations = 0;
  let pull = null;
  const ports = {
    authorize: async () => {
      authorizations++;
      return { exactEvidence: "fixture" };
    },
    checkLocal: async () => {},
    read: async (input, target) =>
      readCreatedReadyPull(input, target, async (endpoint) => {
        if (endpoint.includes("/pulls?")) return [pull ? [pull] : []];
        if (endpoint.endsWith("/pulls/307")) return pull;
        if (endpoint.includes("/git/ref/heads/"))
          return {
            ref: input.expectedRef,
            object: { type: "commit", sha: candidate },
          };
        throw new Error(`Unexpected read: ${endpoint}`);
      }),
    write: async () => {
      writes++;
      pull = {
        ...linked.pull,
        draft: false,
        title: request.title,
        body: request.body,
      };
      throw new Error("fixture lost write response");
    },
  };
  await assert.rejects(
    requestGitHubReadyPull(request, { ...ports, authorize: async () => null }),
    /complete independent/,
  );
  assert.equal(writes, 0);
  assert.deepEqual(await requestGitHubReadyPull(request, ports), {
    pullNumber: 307,
    url,
  });
  assert.deepEqual(await requestGitHubReadyPull(request, ports), {
    pullNumber: 307,
    url,
  });
  assert.equal(authorizations, 2);
  await assert.rejects(
    requestGitHubReadyPull({ ...request, title: "Conflicting title" }, ports),
    /conflicting creation intent/,
  );
  pull = { ...pull, draft: true };
  await assert.rejects(
    requestGitHubReadyPull(request, ports),
    /not the expected ready/,
  );
  pull = null;
  await assert.rejects(requestGitHubReadyPull(request, ports), /unconfirmed/);
  assert.equal(writes, 1);
});

test("ready delivery links after an ambiguous write and refuses changed checkpoint on restart", async (t) => {
  const linked = fixture();
  const journal = await mkdtemp(join(tmpdir(), "ready-link-"));
  t.after(() => rm(journal, { force: true, recursive: true }));
  const input = {
    id: linked.task.id,
    origin: repo,
    baseRef: "main",
    expectedRef: linked.checkpoint.ref,
  };
  const request = {
    input,
    expected: { candidate, generation: linked.checkpoint.generation },
    title: "Fixture",
    body: "",
    journal,
  };
  let checkpoint = linked.checkpoint;
  const task = {
    stem: `${input.id}-fixture`,
    revision: "initial",
    pr_url: null,
  };
  const originUrl = `https://github.com/${repo}.git`;
  let pull = null;
  let creations = 0;
  let publications = 0;
  const ports = {
    collect: async () => ({ checkpoint, taskStem: task.stem, originUrl }),
    create: (entry, ports) =>
      requestGitHubReadyPull(entry, {
        ...ports,
        write: async () => {
          creations++;
          pull = { pullNumber: 307, url };
        },
      }),
    readPull: async () => pull,
    observe: async (_input, _target, read) => ({
      checkpoint,
      task: { ...task },
      originUrl,
      pull: await read(),
    }),
    publish: async (_input, payload) => {
      publications++;
      assert.equal(payload.revision, "initial");
      task.pr_url = payload.pr_url;
      task.revision = "linked";
      throw new Error("lost publication response");
    },
  };
  assert.deepEqual(await openReviewedReadyPull(request, ports), {
    outcome: "linked",
    pullNumber: 307,
    url,
  });
  assert.deepEqual(await openReviewedReadyPull(request, ports), {
    outcome: "already-linked",
    pullNumber: 307,
    url,
  });
  checkpoint = { ...checkpoint, record_sha256: "changed" };
  await assert.rejects(
    openReviewedReadyPull(request, ports),
    /does not match the pre-open review/,
  );
  assert.equal(creations, 1);
  assert.equal(publications, 1);
});

test("closure reconciles an ambiguous write and never writes again after exact readback", async () => {
  const proof = reconcileGitHubLandedDelivery(landedFixture());
  const request = { input: { id: "20300418-k7q2" } };
  let state = {
    ...proof,
    taskStatus: "in-progress",
    taskCompletion: null,
    taskRevision: "1".repeat(40),
    originUrl: `git@github.com:${repo}.git`,
    taskStem: "20300418-k7q2-fixture",
    taskPrUrl: url,
  };
  let writes = 0;
  const ports = {
    observe: async () => state,
    publish: async (_input, _observation, intent) => {
      writes++;
      assert.equal(intent.revision, "1".repeat(40));
      assert.equal(intent.landed, proof.landed);
      state = {
        ...state,
        taskStatus: "done",
        taskRevision: "2".repeat(40),
        taskCompletion: {
          commit_oid: proof.landed,
          tree_oid: proof.landedTree,
        },
      };
      throw new Error("fixture lost response");
    },
  };
  assert.equal((await closeReviewedDelivery(request, ports)).outcome, "closed");
  assert.equal(
    (await closeReviewedDelivery(request, ports)).outcome,
    "already-closed",
  );
  state = {
    ...state,
    taskCompletion: { ...state.taskCompletion, commit_oid: superseded },
  };
  await assert.rejects(
    closeReviewedDelivery(request, ports),
    /completion does not match/,
  );
  assert.equal(writes, 1);
});

test("closure does not publish after the verified CI changes before the write", async () => {
  const proof = reconcileGitHubLandedDelivery(landedFixture());
  let state = { ...proof, taskStatus: "in-progress", taskCompletion: null };
  let writes = 0;
  await assert.rejects(
    closeReviewedDelivery(
      { input: {} },
      {
        observe: async () => state,
        publish: async (_input, _before, _intent, reconcile) => {
          state = { ...state, runs: [] };
          await reconcile();
          writes++;
        },
      },
    ),
    /closure unconfirmed/,
  );
  assert.equal(writes, 0);
});

function fixture() {
  const branch = "work/paper-kite";
  const run = (id, event) => ({
    id,
    workflow_id: 12,
    event,
    head_sha: candidate,
    head_branch: branch,
    repository: { full_name: repo },
    head_repository: { full_name: repo },
    run_attempt: 1,
    created_at: "2030-04-18T10:00:00Z",
    pull_requests: event === "pull_request" ? [{ number: 307 }] : [],
    status: "completed",
    conclusion: "success",
  });
  return {
    checkpoint: {
      checkout: "/fixture",
      checkpoint_id: "20300418-k7q2",
      generation: 41,
      candidate_oid: candidate,
      baseline_oid: "b".repeat(40),
      record_sha256: "a".repeat(64),
      source_sha256: "b".repeat(64),
      ref: `refs/heads/${branch}`,
      ci: {
        terminal_success_run_id: "102",
        runs: ["101", "102"].map((run_id) => ({
          provider: "github",
          run_id,
          commit_oid: candidate,
          status: "success",
        })),
      },
    },
    task: { id: "20300418-k7q2", status: "in-progress", pr_mr_url: url },
    ciRecoveryHold: false,
    origin: repo,
    baseRef: "main",
    requiredRuns: [
      { event: "push", workflowId: 12 },
      { event: "pull_request", workflowId: 12 },
    ],
    pull: {
      number: 307,
      html_url: url,
      state: "open",
      draft: true,
      auto_merge: null,
      head: { ref: branch, sha: candidate, repo: { full_name: repo } },
      base: { ref: "main", repo: { full_name: repo } },
    },
    commit: {
      sha: candidate,
      verification: { verified: true, reason: "valid" },
    },
    workflowRuns: [run(101, "push"), run(102, "pull_request")],
  };
}

test("cannot omit recorded exact candidate CI by narrowing the operator policy", () => {
  const input = fixture();
  input.requiredRuns.shift();
  assert.throws(
    () => reconcileGitHubTerminalReview(input),
    /omits a recorded exact-candidate success/,
  );
});

function deliveryFixture(draft = false) {
  const input = fixture();
  input.checkpoint.generation++;
  input.checkpoint.completion = {
    operation_id: `pi-terminal-${"f".repeat(64)}`,
  };
  input.pull.node_id = "fixture-PR-node";
  input.pull.base.sha = "b".repeat(40);
  input.pull.draft = draft;
  const connection = (...nodes) => ({
    nodes,
    totalCount: nodes.length,
    pageInfo: { hasNextPage: false, hasPreviousPage: false },
  });
  const review = {
    id: "fixture-review",
    author: { id: "eligible" },
    state: "APPROVED",
    commit: { oid: candidate },
  };
  const live = {
    id: input.pull.node_id,
    number: 307,
    state: "OPEN",
    isDraft: draft,
    isCrossRepository: false,
    baseRefName: "main",
    headRefName: input.pull.head.ref,
    headRefOid: candidate,
    baseRefOid: input.pull.base.sha,
    isInMergeQueue: false,
    isMergeQueueEnabled: false,
    autoMergeRequest: null,
    author: { id: "author" },
    reviewDecision: "APPROVED",
    latestOpinionatedReviews: connection(review),
    reviewThreads: connection({ id: "fixture-thread", isResolved: true }),
    commits: {
      nodes: [
        { commit: { oid: candidate, statusCheckRollup: { state: "SUCCESS" } } },
      ],
    },
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
  };
  const policy = {
    repository: {
      nameWithOwner: repo,
      autoMergeAllowed: true,
      squashMergeAllowed: true,
      pullRequest: live,
    },
    eligibleReviewerIds: new Set(["eligible", "author"]),
  };
  return {
    input,
    policy,
    live,
    review,
    observe: () => reconcileGitHubOpenDelivery(input, policy),
  };
}

const repairChecks = fixture().requiredRuns.map((run) => ({
  ...run,
  context: `fixture: ${run.event}`,
  appId: 41,
}));

function classicRepairProtection() {
  return {
    enforce_admins: { enabled: true },
    required_pull_request_reviews: {
      dismiss_stale_reviews: true,
      require_last_push_approval: true,
      required_approving_review_count: 1,
      bypass_pull_request_allowances: { users: [], teams: [], apps: [] },
    },
    required_status_checks: {
      strict: true,
      contexts: repairChecks.map(({ context }) => context),
      checks: repairChecks.map(({ context, appId }) => ({
        context,
        app_id: appId,
      })),
    },
  };
}

test("linked repair needs enforced fresh approval, CI and no merge or bypass route", () => {
  const { input, policy } = deliveryFixture();
  input.repairChecks = repairChecks;
  const protection = classicRepairProtection();
  assert.deepEqual(
    reconcileGitHubRepairProtection(input, { ...policy, protection }),
    {
      pullNumber: input.pull.number,
      branch: input.pull.head.ref,
      baseOid: input.pull.base.sha,
      remoteHead: candidate,
      checks: [
        { context: "fixture: pull_request", appId: 41 },
        { context: "fixture: push", appId: 41 },
      ],
    },
  );
  for (const weaken of [
    ({ enforce_admins }) => {
      enforce_admins.enabled = false;
    },
    ({ required_pull_request_reviews: reviews }) => {
      reviews.dismiss_stale_reviews = false;
    },
    ({ required_pull_request_reviews: reviews }) => {
      delete reviews.require_last_push_approval;
    },
    ({ required_pull_request_reviews: reviews }) => {
      reviews.bypass_pull_request_allowances.apps.push({ id: 17 });
    },
    ({ required_pull_request_reviews: reviews }) => {
      delete reviews.bypass_pull_request_allowances;
    },
    ({ required_status_checks: statuses }) => {
      statuses.checks[0].app_id = -1;
    },
    ({ required_status_checks: statuses }) => {
      statuses.strict = false;
    },
  ]) {
    const weaker = structuredClone(protection);
    weaken(weaker);
    assert.throws(
      () =>
        reconcileGitHubRepairProtection(input, {
          ...policy,
          protection: weaker,
        }),
      /unverified/,
    );
  }
  for (const checks of [
    undefined,
    repairChecks.slice(0, 1),
    repairChecks.map((check) => ({ ...check, context: "unrelated" })),
    repairChecks.map((check) => ({ ...check, appId: 57 })),
  ]) {
    assert.throws(
      () =>
        reconcileGitHubRepairProtection(
          { ...input, repairChecks: checks },
          { ...policy, protection },
        ),
      /binding|enforced/,
    );
  }
  policy.repository.pullRequest.autoMergeRequest = { mergeMethod: "SQUASH" };
  assert.throws(
    () => reconcileGitHubRepairProtection(input, { ...policy, protection }),
    /inconsistent/,
  );
  input.pull.auto_merge = { merge_method: "squash" };
  assert.throws(
    () => reconcileGitHubRepairProtection(input, { ...policy, protection }),
    /auto-merge off/,
  );
});

test("repair protection brackets exact branch, linked PR, and effective policy", async () => {
  const { input, policy } = deliveryFixture();
  input.repairChecks = repairChecks;
  let protectionReads = 0;
  let drift;
  const get = (endpoint) => {
    if (endpoint.endsWith(`/pulls/${input.pull.number}`)) return input.pull;
    if (endpoint.endsWith("/branches/main/protection")) {
      protectionReads++;
      const protection = classicRepairProtection();
      if (protectionReads === 2 && drift === "checks")
        protection.required_status_checks.checks[0].app_id++;
      return protection;
    }
    assert.match(endpoint, /\/git\/ref\/heads\//);
    return {
      ref: input.checkpoint.ref,
      object: {
        type: "commit",
        sha: protectionReads && drift === "head" ? "9".repeat(40) : candidate,
      },
    };
  };
  const observe = () =>
    observeGitHubRepairProtection(input, {
      get,
      getOpen: () => policy.repository,
    });
  assert.equal((await observe()).remoteHead, candidate);
  for (const [change, reason] of [
    ["checks", /not enforced by the specified check and app/],
    ["head", /branch moved/],
  ]) {
    drift = change;
    protectionReads = 0;
    await assert.rejects(observe(), reason);
  }
});

test("repair preflight binds exact replacement to the old remote head and active task", async () => {
  const original = fixture();
  const originalHead = original.checkpoint.candidate_oid;
  const checkout = "/fixture/checkout";
  const replacement = "c".repeat(40);
  const checkpoint = {
    ...original.checkpoint,
    checkout,
    candidate_oid: replacement,
  };
  const request = {
    input: {
      checkout,
      origin: original.origin,
      id: checkpoint.checkpoint_id,
      expectedRef: checkpoint.ref,
    },
    expected: { candidate: replacement, generation: checkpoint.generation },
    oldHead: originalHead,
  };
  const board = {
    stem: `${request.input.id}-synthetic`,
    status: "in-progress",
    ci_recovery_hold: false,
    pr_url: original.task.pr_mr_url,
    revision: "7".repeat(40),
    minimum_clean_reviews: 1,
  };
  let observed = 0;
  let changed = false;
  const ports = {
    openLocal: ({ repair }) => {
      assert.equal(repair, true);
      return {
        readOrigin: () => `https://github.com/${original.origin}.git`,
        readTask: () => ({ ...board }),
        probeCheckout: () =>
          changed ? { ...checkpoint, candidate_oid: originalHead } : checkpoint,
      };
    },
    observe: ({ checkpoint: remote, task }) => {
      observed++;
      assert.equal(remote.candidate_oid, originalHead);
      assert.equal(task.pr_mr_url, board.pr_url);
      return { remoteHead: originalHead };
    },
  };
  assert.equal(
    (await preflightRepairPush(request, ports)).checkpoint.candidate_oid,
    replacement,
  );
  board.ci_recovery_hold = true;
  await assert.rejects(preflightRepairPush(request, ports), /held Tiber task/);
  assert.equal(observed, 1);
  board.ci_recovery_hold = false;
  await assert.rejects(
    preflightRepairPush(request, {
      ...ports,
      observe: () => {
        changed = true;
        return {};
      },
    }),
    /checkpoint or checkout changed/,
  );
});

test("protected repair uses normal signed Git push hooks and an exact old-head lease", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-synthetic-repair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "repo");
  const bare = join(root, "origin.git");
  const key = join(root, "fixture-key");
  const signers = join(root, "allowed-signers");
  const ref = "refs/heads/synthetic-repair";
  const shell = (cmd, args) =>
    execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const git = (...args) => shell("git", ["-C", checkout, ...args]);
  const remote = (...args) => shell("git", ["--git-dir", bare, ...args]);
  shell("git", ["init", "--initial-branch=synthetic-repair", checkout]);
  shell("git", ["init", "--bare", bare]);
  shell("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
  await writeFile(
    signers,
    `fixture@example.invalid ${shell("ssh-keygen", ["-y", "-f", key])}\n`,
  );
  for (const [keyName, value] of Object.entries({
    "user.name": "Fixture",
    "user.email": "fixture@example.invalid",
    "gpg.format": "ssh",
    "gpg.ssh.allowedSignersFile": signers,
    "user.signingkey": key,
    "commit.gpgsign": "true",
    "core.hooksPath": ".git/hooks",
  }))
    git("config", keyName, value);
  git("remote", "add", "origin", bare);
  git("commit", "--allow-empty", "-m", "Initial signed candidate");
  const oldHead = git("rev-parse", "HEAD");
  git("push", "origin", `HEAD:${ref}`);
  await writeFile(
    join(checkout, ".git", "hooks", "pre-push"),
    "#!/bin/sh\necho seen >> .git/repair-hook\n",
    { mode: 0o700 },
  );
  git("commit", "--allow-empty", "-m", "Signed replacement");
  const candidate = git("rev-parse", "HEAD");
  const request = { oldHead, input: { checkout }, expected: { candidate } };
  const observation = {
    originUrl: bare,
    checkpoint: { ref, candidate_oid: candidate },
  };
  await assert.rejects(
    pushReviewedRepair(request, {
      preflight: () => {
        throw new Error("unproven protection");
      },
    }),
    /unproven protection/,
  );
  assert.equal(remote("rev-parse", ref), oldHead);
  git("remote", "set-url", "--push", "origin", join(root, "wrong.git"));
  await assert.rejects(
    pushReviewedRepair(request, { preflight: () => observation }),
    /push destination/,
  );
  git("remote", "set-url", "--push", "origin", bare);
  let proofs = 0;
  await assert.rejects(
    pushReviewedRepair(request, {
      preflight: () => {
        if (++proofs === 2) return { ...observation, taskRevision: "changed" };
        return observation;
      },
    }),
    /evidence changed before push/,
  );
  const hookLog = join(checkout, ".git", "repair-hook");
  await assert.rejects(readFile(hookLog), { code: "ENOENT" });
  assert.deepEqual(
    await pushReviewedRepair(request, { preflight: () => observation }),
    { candidate, ref },
  );
  assert.equal(remote("rev-parse", ref), candidate);
  assert.equal(await readFile(hookLog, "utf8"), "seen\n");
  // Stale forge and task observations cannot override the direct Git head.
  await assert.rejects(
    pushReviewedRepair(request, { preflight: () => observation }),
    /old remote head changed/,
  );
  assert.equal(remote("rev-parse", ref), candidate);
  assert.equal(await readFile(hookLog, "utf8"), "seen\n");
});

test("lost repair push reply holds and does not resend a published replacement", async () => {
  const before = { checkpoint: { ref: "refs/heads/fixture" } };
  let remote = "old";
  let sends = 0;
  const ports = {
    preflight: () => before,
    connect: () => ({
      verifyLocal: async () => {},
      readHead: async () => remote,
      push: async () => {
        sends++;
        remote = "replacement";
        throw new Error("lost synthetic response");
      },
    }),
  };
  const request = {
    input: {},
    expected: { candidate: "replacement" },
    oldHead: "old",
  };
  await assert.rejects(
    pushReviewedRepair(request, ports),
    /replacement is visible but push or hook success is unconfirmed/,
  );
  await assert.rejects(
    pushReviewedRepair(request, ports),
    /old remote head changed/,
  );
  assert.equal(sends, 1);
});

test("CI recovery checks the pinned owner after the remote old head and before publishing", async () => {
  const before = {
    checkpoint: { ref: "refs/heads/fixture" },
    taskRevision: "observed",
  };
  const request = {
    input: {},
    expected: { candidate: "replacement" },
    oldHead: "old",
    recovery: { incidentId: "fixture", epoch: 3 },
  };
  let remote = "old";
  let authorized = false;
  const trace = [];
  const ports = {
    preflight: () => before,
    connect: () => ({
      verifyLocal: async () => {},
      readHead: async () => {
        trace.push("read");
        return remote;
      },
      push: async () => {
        trace.push("push");
        remote = "replacement";
      },
    }),
    assertRecovery: async (received, observed) => {
      assert.equal(received, request);
      assert.equal(observed, before);
      trace.push("owner");
      if (!authorized) throw new Error("stale epoch");
    },
  };
  await assert.rejects(
    pushReviewedRepair(request, ports),
    /explicit CI recovery/,
  );
  await assert.rejects(pushCiRecoveryRepair(request, ports), /stale epoch/);
  assert.deepEqual(trace, ["read", "owner"]);
  authorized = true;
  await pushCiRecoveryRepair(request, ports);
  assert.deepEqual(trace, ["read", "owner", "read", "owner", "push", "read"]);
});

test("legacy draft is eligible for a readiness toggle, not for auto-merge", () => {
  assert.equal(deliveryFixture(true).observe().next, "mark-legacy-ready");
});

test("legacy readiness reconciles a lost response and does not write again on restart", async () => {
  const draft = deliveryFixture(true);
  const ready = deliveryFixture();
  let live = draft;
  let writes = 0;
  const ports = {
    observe: async () => ({
      ...live.observe(),
      checkpoint: live.input.checkpoint,
    }),
    write: async ({ pullId }) => {
      assert.equal(pullId, draft.input.pull.node_id);
      writes++;
      live = ready;
      throw new Error("response lost");
    },
  };
  const request = { input: {} };
  assert.deepEqual(await restoreGitHubLegacyReadiness(request, ports), {
    outcome: "ready",
  });
  assert.deepEqual(await restoreGitHubLegacyReadiness(request, ports), {
    outcome: "already-ready",
  });
  assert.equal(writes, 1);
});

test("legacy readiness does not authorize delivery after a head race or unconfirmed write", async () => {
  const draft = deliveryFixture(true).observe();
  const ready = deliveryFixture().observe();
  for (const [observed, reason] of [
    [{ ...ready, candidate: superseded }, /candidate changed/],
    [draft, /readiness not confirmed/],
  ]) {
    let reads = 0;
    let writes = 0;
    await assert.rejects(
      restoreGitHubLegacyReadiness(
        { input: {} },
        {
          observe: async () => (++reads === 1 ? draft : observed),
          write: async () => {
            writes++;
          },
        },
      ),
      reason,
    );
    assert.equal(reads, 2);
    assert.equal(writes, 1);
  }
});

test("squash auto-merge sends only the reviewed head and reconciles an ambiguous arm", async () => {
  const { input, observe, live } = deliveryFixture();
  input.requiredMainWorkflows = [77];
  let stored;
  let writes = 0;
  const request = { input, journal: "/synthetic" };
  const ports = {
    observe: async () => ({ ...observe(), checkpoint: input.checkpoint }),
    claim: async (_directory, _operation, arm) => {
      if (stored) return false;
      stored = arm;
      return true;
    },
    readArm: async () => stored,
    readRejection: async () => undefined,
    write: async ({ arm }) => {
      writes++;
      assert.equal(arm.candidate, candidate);
      input.pull.auto_merge = { merge_method: "squash" };
      live.autoMergeRequest = { mergeMethod: "SQUASH" };
      throw new Error("response lost after the forge armed auto-merge");
    },
  };
  assert.equal(
    (await armGitHubSquashAutoMerge(request, ports)).outcome,
    "armed",
  );
  assert.equal(
    (await armGitHubSquashAutoMerge(request, ports)).outcome,
    "already-armed",
  );
  input.pull.auto_merge = null;
  live.autoMergeRequest = null;
  await assert.rejects(
    armGitHubSquashAutoMerge(request, ports),
    /prior arm attempt/,
  );
  assert.equal(writes, 1);
});

test("squash auto-merge does not write when evidence changes after the durable claim", async () => {
  const { input, observe } = deliveryFixture();
  const initial = { ...observe(), checkpoint: input.checkpoint };
  let claimed = false;
  await assert.rejects(
    armGitHubSquashAutoMerge(
      { input, journal: "/synthetic" },
      {
        observe: async () => initial,
        claim: () => assert.fail("no CI policy"),
      },
    ),
    /missing or unsupported trunk CI policy/,
  );
  input.requiredMainWorkflows = [77];
  await assert.rejects(
    armGitHubSquashAutoMerge(
      { input, journal: "/synthetic" },
      {
        observe: async () =>
          claimed ? { ...initial, next: "await-review" } : initial,
        claim: async () => (claimed = true),
        write: () => assert.fail("must not arm with changed evidence"),
      },
    ),
    /evidence changed before arming/,
  );
  assert.equal(claimed, true);
});

test("only a single structured clean-status rejection qualifies for a squash offer", () => {
  const response = {
    data: { enablePullRequestAutoMerge: null },
    errors: [
      {
        type: "UNPROCESSABLE",
        message: "Pull request is in clean status",
        path: ["enablePullRequestAutoMerge"],
      },
    ],
  };
  assert.equal(cleanAutoMergeRejection(JSON.stringify(response)), true);
  for (const bad of [
    {
      ...response,
      errors: [...response.errors, { message: "another failure" }],
    },
    { ...response, errors: [{ ...response.errors[0], type: "FORBIDDEN" }] },
    {
      ...response,
      errors: [{ ...response.errors[0], path: ["mergePullRequest"] }],
    },
    { ...response, data: null },
    "Pull request is in clean status",
  ])
    assert.equal(cleanAutoMergeRejection(JSON.stringify(bad)), false);
});

test("a clean rejection offers a separately requested squash with no ambiguous retry", async () => {
  const { input, observe } = deliveryFixture();
  const read = async () => ({ ...observe(), checkpoint: input.checkpoint });
  const request = {
    input: { ...input, requiredMainWorkflows: [77] },
    journal: "/synthetic",
  };
  let rejected,
    sent = 0,
    claimed = false;
  const ports = {
    observe: read,
    recordRejection: async (_dir, _op, arm) => {
      rejected = arm;
    },
    readRejection: async () => rejected,
  };
  const direct = {
    ...ports,
    claim: async () => (claimed ? false : (claimed = true)),
    write: async ({ arm }) => {
      sent++;
      assert.equal(arm.candidate, candidate);
      throw new Error("lost response");
    },
    verifyLanded: async () => ({ landed: "c".repeat(40) }),
  };
  await assert.rejects(
    requestGitHubDirectSquash(request, direct),
    /requires a matching clean auto-merge rejection/,
  );
  const result = await armGitHubSquashAutoMerge(request, {
    ...ports,
    claim: async () => true,
    write: async () => "clean-rejection",
  });
  assert.equal(result.outcome, "offer-direct-squash");
  assert.equal(sent, 0);
  await assert.rejects(
    requestGitHubDirectSquash(request, {
      ...direct,
      observe: async () => ({ ...(await read()), next: "await-review" }),
    }),
    /not eligible/,
  );
  assert.equal(
    (await requestGitHubDirectSquash(request, direct)).outcome,
    "landed",
  );
  await assert.rejects(
    requestGitHubDirectSquash(request, direct),
    /prior direct squash attempt/,
  );
  assert.equal(sent, 1);
});

test("delivery reuses a ready PR and awaits exact eligible approval before arming", () => {
  const { observe, live, review, policy } = deliveryFixture();
  assert.equal(observe().next, "enable-auto-merge");
  assert.equal(observe().pullNumber, 307);
  assert.equal(observe().approval, review.id);
  for (const change of [
    () => {
      review.commit.oid = superseded;
    },
    () => {
      review.author.id = "author";
    },
    () => {
      policy.eligibleReviewerIds.clear();
    },
    () => {
      live.reviewDecision = "REVIEW_REQUIRED";
    },
    () => {
      live.reviewThreads.nodes[0].isResolved = false;
    },
  ]) {
    change();
    assert.equal(observe().next, "await-review");
    review.commit.oid = candidate;
    review.author.id = "eligible";
    policy.eligibleReviewerIds.add("eligible");
    live.reviewDecision = "APPROVED";
    live.reviewThreads.nodes[0].isResolved = true;
  }
});

test("delivery refuses a missing review handoff, divergent forge reads and incomplete review pages", () => {
  const changes = [
    [
      ({ input }) => {
        delete input.checkpoint.completion;
      },
      /canonical completed/,
    ],
    [
      ({ live }) => {
        live.headRefOid = superseded;
      },
      /changed during delivery/,
    ],
    [
      ({ live }) => {
        live.baseRefOid = superseded;
      },
      /changed during delivery/,
    ],
    [
      ({ live }) => {
        live.isDraft = true;
      },
      /changed during delivery/,
    ],
    [
      ({ live }) => {
        live.isMergeQueueEnabled = true;
      },
      /merge queue/,
    ],
    [
      ({ live }) => {
        live.latestOpinionatedReviews.pageInfo.hasNextPage = true;
      },
      /incomplete/,
    ],
    [
      ({ live }) => {
        live.reviewThreads.nodes.length = 0;
      },
      /incomplete/,
    ],
    [
      ({ input }) => {
        input.workflowRuns[0].conclusion = "failure";
      },
      /did not succeed/,
    ],
    [
      ({ live }) => {
        live.commits.nodes[0].commit.oid = superseded;
      },
      /rollup is not bound/,
    ],
  ];
  for (const [change, message] of changes) {
    const fixture = deliveryFixture();
    change(fixture);
    assert.throws(fixture.observe, message);
  }
});

test("pending extra forge checks allow exact auto-merge but not direct squash", async () => {
  const { input, live, observe } = deliveryFixture();
  const request = {
    input: { origin: repo, baseRef: "main", requiredMainWorkflows: [33] },
  };
  live.mergeStateStatus = "BLOCKED";
  const rollup = live.commits.nodes[0].commit.statusCheckRollup;
  rollup.state = "PENDING";
  assert.equal(observe().next, "enable-auto-merge");
  assert.equal(observe().immediatelyMergeable, false);
  await assert.rejects(
    requestGitHubDirectSquash(request, { observe }),
    /not eligible/,
  );
  await assert.rejects(
    armGitHubSquashAutoMerge(request, {
      observe: () => ({ ...observe(), checkpoint: input.checkpoint }),
      claim: () => true,
      write: () => "clean-rejection",
      recordRejection: () =>
        assert.fail("inconsistent rejection must not authorize squash"),
    }),
    /arming unconfirmed/,
  );
  rollup.state = "FAILURE";
  assert.equal(observe().next, "await-mergeability");
});

test("delivery waits for mergeability and monitors only the already armed squash request", () => {
  const { input, live, review, observe } = deliveryFixture();
  live.mergeStateStatus = "BEHIND";
  assert.equal(observe().next, "await-mergeability");
  live.mergeStateStatus = "CLEAN";
  live.commits.nodes[0].commit.statusCheckRollup.state = "PENDING";
  assert.equal(observe().next, "await-mergeability");
  live.autoMergeRequest = { mergeMethod: "SQUASH" };
  assert.throws(observe, /inconsistent/);
  input.pull.auto_merge = { merge_method: "squash" };
  assert.equal(observe().next, "monitor");
  live.commits.nodes[0].commit.statusCheckRollup.state = "FAILURE";
  assert.throws(observe, /failing check rollup/);
  review.commit.oid = superseded;
  assert.throws(observe, /lost its exact approval/);
});

test("open delivery rereads both the PR and the branch and holds on a late head change", async () => {
  for (const race of [null, "pull", "branch"]) {
    const { input, policy } = deliveryFixture();
    const order = [];
    let pullReads = 0;
    let branchReads = 0;
    const read = observeGitHubOpenDelivery(
      {
        ...input,
        checkout: input.checkpoint.checkout,
        id: input.checkpoint.checkpoint_id,
        eligibleReviewerIds: policy.eligibleReviewerIds,
      },
      {
        probeCheckout: async () => {
          order.push("local");
          return input.checkpoint;
        },
        getDelivery: async ({ origin, number }) => {
          assert.equal(origin, repo);
          assert.equal(number, 307);
          order.push("graphql");
          return policy.repository;
        },
        get: async (endpoint) => {
          if (endpoint.endsWith("/pulls/307")) {
            order.push("rest");
            if (++pullReads === 3 && race === "pull")
              return {
                ...input.pull,
                head: { ...input.pull.head, sha: superseded },
              };
            return input.pull;
          }
          if (endpoint.includes("/actions/runs?"))
            return [
              {
                total_count: input.workflowRuns.length,
                workflow_runs: input.workflowRuns,
              },
            ];
          if (endpoint.includes("/git/commits/")) return input.commit;
          assert.match(endpoint, /\/git\/ref\/heads\/work\/paper-kite$/u);
          order.push("branch");
          const sha =
            ++branchReads === 2 && race === "branch" ? superseded : candidate;
          return {
            ref: input.checkpoint.ref,
            object: { type: "commit", sha },
          };
        },
      },
    );
    if (race === "pull")
      await assert.rejects(read, /does not match.*exact candidate/);
    else if (race === "branch") await assert.rejects(read, /branch moved/);
    else assert.equal((await read).next, "enable-auto-merge");
    assert.deepEqual(order, [
      "rest",
      "local",
      "rest",
      "branch",
      "graphql",
      "rest",
      ...(race === "pull" ? [] : ["branch"]),
      ...(race ? [] : ["local"]),
    ]);
  }
});

function landedFixture() {
  const { input, policy, live } = deliveryFixture();
  const landed = "c".repeat(40);
  const tree = "d".repeat(40);
  input.pull = {
    ...input.pull,
    state: "closed",
    merged: true,
    merge_commit_sha: landed,
  };
  Object.assign(live, {
    state: "MERGED",
    merged: true,
    mergeCommit: { oid: landed },
  });
  return {
    arm: {
      origin: repo,
      pullId: live.id,
      pullNumber: 307,
      candidate,
      baseOid: live.baseRefOid,
      baseRef: live.baseRefName,
      headRef: live.headRefName,
    },
    pull: input.pull,
    repository: policy.repository,
    candidateCommit: { sha: candidate, tree: { sha: tree } },
    landedCommit: {
      sha: landed,
      tree: { sha: tree },
      parents: [{ sha: live.baseRefOid }],
      verification: { verified: true, reason: "valid" },
    },
    trunkRef: {
      ref: "refs/heads/main",
      object: { type: "commit", sha: landed },
    },
    requiredMainWorkflows: [24],
    workflowRuns: [
      {
        ...input.workflowRuns[0],
        workflow_id: 24,
        head_sha: landed,
        head_branch: "main",
        id: 201,
        run_attempt: 2,
      },
    ],
  };
}

test("landed proof verifies the signed squash tree and exact main CI on the landed SHA", () => {
  const input = landedFixture();
  const landed = input.landedCommit.sha;
  const expected = {
    pullNumber: 307,
    candidate,
    landed,
    landedTree: input.landedCommit.tree.sha,
    trunk: landed,
    runs: [{ workflowId: 24, id: 201, attempt: 2 }],
  };
  assert.deepEqual(reconcileGitHubLandedDelivery(input), expected);
  const tip = "e".repeat(40);
  input.trunkRef.object.sha = tip;
  assert.throws(
    () => reconcileGitHubLandedDelivery(input),
    /not proven on the observed trunk/,
  );
  input.ancestry = {
    tip,
    comparison: {
      status: "ahead",
      base_commit: { sha: landed },
      merge_base_commit: { sha: landed },
    },
  };
  assert.deepEqual(reconcileGitHubLandedDelivery(input), {
    ...expected,
    trunk: tip,
  });
  input.ancestry.tip = superseded;
  assert.throws(
    () => reconcileGitHubLandedDelivery(input),
    /not proven on the observed trunk/,
  );
});

test("landed proof refuses wrong PR, tree, parent, signature and stale or failed trunk CI", () => {
  for (const [mutate, error] of [
    [
      (input) => {
        input.pull.head.sha = superseded;
      },
      /does not match the armed delivery/,
    ],
    [
      (input) => {
        input.repository.pullRequest.mergeCommit.oid = superseded;
      },
      /does not match the armed delivery/,
    ],
    [
      (input) => {
        input.landedCommit.tree.sha = superseded;
      },
      /not the signed squash/,
    ],
    [
      (input) => {
        input.landedCommit.parents.push({ sha: candidate });
      },
      /not the signed squash/,
    ],
    [
      (input) => {
        input.landedCommit.parents[0].sha = superseded;
      },
      /not the signed squash/,
    ],
    [
      (input) => {
        input.landedCommit.verification.verified = false;
      },
      /not the signed squash/,
    ],
    [
      (input) => {
        input.workflowRuns.push({
          ...input.workflowRuns[0],
          id: 202,
          created_at: "2030-04-18T11:00:00Z",
          conclusion: "failure",
        });
      },
      /required trunk CI has not succeeded/,
    ],
    [
      (input) => {
        input.requiredMainWorkflows = [];
      },
      /missing or unsupported trunk CI policy/,
    ],
  ]) {
    const input = landedFixture();
    mutate(input);
    assert.throws(() => reconcileGitHubLandedDelivery(input), error);
  }
});

test("landed proof distinguishes waiting for exact CI from a failed run", () => {
  for (const mutation of [
    ({ workflowRuns }) => {
      workflowRuns[0].head_sha = candidate;
    },
    ({ workflowRuns }) => {
      workflowRuns[0].head_branch = "feature";
    },
    ({ workflowRuns }) =>
      Object.assign(workflowRuns[0], {
        status: "in_progress",
        conclusion: null,
      }),
  ]) {
    const input = landedFixture();
    mutation(input);
    assert.equal(reconcileGitHubLandedDelivery(input).pending, "trunk-ci");
  }
});

test("landed readback queries immutable SHA ancestry and refuses a racing trunk ref", async () => {
  for (const race of [false, true]) {
    const input = landedFixture();
    const { checkpoint, task } = fixture();
    const { arm, landedCommit } = input;
    arm.operationId = `pi-terminal-${"a".repeat(64)}`;
    checkpoint.completion = { operation_id: arm.operationId };
    const tip = "e".repeat(40);
    const landed = landedCommit.sha;
    input.trunkRef.object.sha = tip;
    let trunkReads = 0;
    const observations = [];
    const observe = observeGitHubLandedDelivery(
      {
        checkout: checkpoint.checkout,
        id: checkpoint.checkpoint_id,
        arm,
        task,
        ciRecoveryHold: false,
        requiredMainWorkflows: input.requiredMainWorkflows,
      },
      {
        probeCheckout: async (_checkout, _id, ref) => {
          assert.equal(ref, checkpoint.ref);
          return checkpoint;
        },
        getLanded: async ({ number }) => {
          assert.equal(number, 307);
          return input.repository;
        },
        get: async (endpoint, { paginate }) => {
          observations.push(endpoint);
          if (endpoint.endsWith("/pulls/307")) return input.pull;
          if (endpoint.endsWith("/git/ref/heads/main")) {
            if (++trunkReads === 2 && race)
              return {
                ...input.trunkRef,
                object: { type: "commit", sha: superseded },
              };
            return input.trunkRef;
          }
          if (endpoint.endsWith(`/git/commits/${candidate}`))
            return input.candidateCommit;
          if (endpoint.endsWith(`/git/commits/${landed}`)) return landedCommit;
          if (endpoint.endsWith(`/compare/${landed}...${tip}`))
            return {
              status: "ahead",
              base_commit: { sha: landed },
              merge_base_commit: { sha: landed },
            };
          assert.ok(
            endpoint.endsWith(`/actions/runs?head_sha=${landed}&per_page=100`),
          );
          assert.equal(paginate, true);
          return [
            {
              total_count: input.workflowRuns.length,
              workflow_runs: input.workflowRuns,
            },
          ];
        },
      },
    );
    if (race) await assert.rejects(observe, /not proven on the observed trunk/);
    else assert.equal((await observe).landed, landed);
    assert.equal(trunkReads, 2);
    assert.equal(
      observations.filter((endpoint) => endpoint.endsWith("/pulls/307")).length,
      2,
    );
  }
});

function publicationFixture() {
  const { checkpoint, task } = fixture();
  const prepared = {
    checkpoint,
    session: { work_item_id: task.id },
    originUrl: `https://github.com/${repo}.git`,
    taskPrUrl: url,
    taskStem: `${task.id}-fixture`,
    taskRevision: "d".repeat(40),
    minimumCleanReceipts: 1,
  };
  const intent = {
    review_id: `pi-${"0".repeat(64)}`,
    reviewer_identity: "fixture-reviewer",
    commit_range: `${checkpoint.baseline_oid}..${checkpoint.candidate_oid}`,
    outcome: "clean",
    timestamp: "2030-04-18T12:00:00.000Z",
    evidence: "fixture exchange",
    requested_scope: [":(literal)README.md"],
    requested_verification_scope: [":(literal)README.md"],
  };
  let current = structuredClone(prepared);
  let receipt = null;
  let writes = 0;
  const change = (extra) => {
    current = { ...current, ...extra };
  };
  const readReview = async (id) => {
    assert.equal(id, intent.review_id);
    return {
      task: {
        stem: current.taskStem,
        revision: current.taskRevision,
        status: "in-progress",
        pr_url: url,
        ci_recovery_hold: false,
        minimum_clean_reviews: 1,
      },
      receipt,
      in_current_clean_streak: receipt !== null,
    };
  };
  const ports = {
    reconcile: async () => current,
    readReview,
    publish: async (context, payload) => {
      writes++;
      assert.deepEqual(context.checkpoint, checkpoint);
      assert.deepEqual(payload, {
        task_id: task.id,
        task_stem: prepared.taskStem,
        revision: current.taskRevision,
        origin: prepared.originUrl,
        pr_url: url,
        intent,
      });
      receipt = {
        ...intent,
        reviewer_type: "independent-final-review",
        source_fingerprint: `sha256:v5:${"a".repeat(64)}`,
        verification_fingerprint: `sha256:v5:${"b".repeat(64)}`,
      };
      change({ taskRevision: "e".repeat(40) });
      throw new Error("lost transport reply");
    },
  };
  const run = (overrides) =>
    publishTerminalReceipt({ prepared, intent }, { ...ports, ...overrides });
  return { run, change, checkpoint, readReview, writes: () => writes };
}

test("confirms a lost receipt publication reply and never repeats a matching receipt", async () => {
  const { run, writes } = publicationFixture();
  const observed = await run();
  assert.deepEqual(await run(), observed);
  assert.equal(writes(), 1);
});

test("holds on changed candidate or mismatched Tiber fence before writing", async () => {
  const wrongHead = publicationFixture();
  wrongHead.change({
    checkpoint: { ...wrongHead.checkpoint, candidate_oid: superseded },
  });
  await assert.rejects(wrongHead.run(), /evidence changed/);
  assert.equal(wrongHead.writes(), 0);
  const movedBoard = publicationFixture();
  await assert.rejects(
    movedBoard.run({
      readReview: async (...args) => {
        const result = await movedBoard.readReview(...args);
        result.task.revision = "c".repeat(40);
        return result;
      },
    }),
    /revision or task state changed/,
  );
  assert.equal(movedBoard.writes(), 0);
});

test("holds on an unconfirmed receipt write without trying again", async () => {
  let attempts = 0;
  const { run } = publicationFixture();
  await assert.rejects(
    run({
      publish: async () => {
        attempts++;
        throw new Error("failed");
      },
    }),
    /write unconfirmed/,
  );
  assert.equal(attempts, 1);
});

test("binds advisory review to the exact synthetic candidate, task, diff and verification set", () => {
  const input = fixture();
  const observation = {
    ...reconcileGitHubTerminalReview(input),
    checkpoint: input.checkpoint,
    origin: repo,
    taskRevision: "e".repeat(40),
    taskStem: "20300418-k7q2-paper-kite-fixture",
  };
  const scope = {
    checkpoint: input.checkpoint,
    changedFiles: ["README.md"],
    diffHash: "c".repeat(40),
    candidatePatch: "synthetic patch",
  };
  const intent = {
    userRequest: "Review the fixture",
    acceptanceCriteria: ["Check the fixture"],
  };
  const build = (
    readback = observation,
    materialized = scope,
    request = intent,
  ) =>
    prepareTerminalReviewInput({
      observation: readback,
      scope: materialized,
      intent: request,
    });
  const prepared = build();
  assert.equal(prepared.session.work_item_id, "20300418-k7q2");
  assert.equal(prepared.scope.session_id, prepared.session.session_id);
  assert.equal(prepared.scope.base, input.checkpoint.baseline_oid);
  assert.equal(prepared.scope.shared_test_evidence.diff_hash, scope.diffHash);
  assert.equal(prepared.scope.shared_test_evidence.commands.length, 2);
  const preOpen = (changed = {}) =>
    prepareTerminalReviewInput({
      observation: {
        ...observation,
        pullNumber: null,
        taskPrUrl: null,
        runs: [observation.runs.find(({ event }) => event === "push")],
        ...changed,
      },
      scope,
      intent,
      purpose: "pre-open",
    });
  const preview = preOpen();
  assert.notEqual(preview.session.session_id, prepared.session.session_id);
  assert.match(preview.scope.shared_test_evidence.summary, /PR CI has not run/);
  assert.match(
    preview.scope.shared_test_evidence.artifact_reference,
    /actions\/runs\/101$/,
  );
  assert.throws(() => preOpen({ runs: observation.runs }), /push-only CI/);
  assert.throws(() => preOpen({ taskPrUrl: url }), /binding/);
  assert.deepEqual(
    build({ ...observation, runs: [...observation.runs].reverse() }),
    prepared,
  );
  for (const changed of [
    build({
      ...observation,
      checkpoint: { ...observation.checkpoint, generation: 42 },
    }),
    build(
      {
        ...observation,
        candidate: superseded,
        checkpoint: { ...observation.checkpoint, candidate_oid: superseded },
      },
      {
        ...scope,
        checkpoint: { ...scope.checkpoint, candidate_oid: superseded },
      },
    ),
    build({
      ...observation,
      runs: observation.runs.map((run) => ({ ...run, id: run.id + 100 })),
    }),
    build(observation, { ...scope, diffHash: "d".repeat(40) }),
    build(observation, { ...scope, candidatePatch: "changed patch" }),
    build(observation, scope, { ...intent, acceptanceCriteria: ["New work"] }),
  ])
    assert.notEqual(changed.session.session_id, prepared.session.session_id);
  assert.throws(
    () => build({ ...observation, candidate: superseded }),
    /binding/,
  );
  assert.throws(
    () =>
      build(observation, {
        ...scope,
        checkpoint: { ...scope.checkpoint, candidate_oid: superseded },
      }),
    /different checkpoint observation/,
  );
  const newerTaskRead = build({ ...observation, taskRevision: "f".repeat(40) });
  assert.deepEqual(newerTaskRead.session, prepared.session);
  assert.notEqual(newerTaskRead.taskRevision, prepared.taskRevision);
  assert.throws(
    () =>
      build({
        ...observation,
        runs: [observation.runs[0], observation.runs[0]],
      }),
    /duplicate/,
  );
});

function readbackFixture() {
  const input = fixture();
  input.id = input.task.id;
  input.checkout = "/fixture";
  const pulls = `repos/${repo}/pulls/307`;
  const actions = `repos/${repo}/actions/runs?head_sha=${candidate}&per_page=100`;
  const refs = `repos/${repo}/git/ref/heads/work/paper-kite`;
  const requests = new Map([
    [pulls, input.pull],
    [`repos/${repo}/git/commits/${candidate}`, input.commit],
    [
      refs,
      { ref: input.checkpoint.ref, object: { type: "commit", sha: candidate } },
    ],
    [
      actions,
      input.workflowRuns.map((run) => ({
        total_count: 2,
        workflow_runs: [run],
      })),
    ],
  ]);
  const observed = [];
  const ports = {
    get: async (endpoint, options) => {
      assert.equal(options.checkout, input.checkout);
      assert.equal(options.paginate, endpoint === actions);
      observed.push(endpoint);
      assert.ok(requests.has(endpoint), `unexpected request: ${endpoint}`);
      return requests.get(endpoint);
    },
    probeCheckout: async (checkout, id, ref) => {
      assert.deepEqual(
        [checkout, id, ref],
        [input.checkout, input.id, input.checkpoint.ref],
      );
      observed.push("probe");
      return input.checkpoint;
    },
  };
  return { input, ports, requests, observed, pulls, refs, actions };
}

test("observes the single task PR and exact branch with a fresh local readback", async () => {
  const { input, ports, observed, pulls } = readbackFixture();
  const result = await observeGitHubTerminalReview(input, ports);
  assert.equal(result.pullNumber, 307);
  assert.equal(result.checkpoint.generation, 41);
  assert.deepEqual(observed.slice(0, 2), [pulls, "probe"]);
  assert.equal(observed.filter((entry) => entry === pulls).length, 2);
  assert.equal(observed.at(-1), "probe");
});

test("refuses incomplete pagination and changed branch or checkpoint", async () => {
  const incomplete = readbackFixture();
  incomplete.requests.get(incomplete.actions).pop();
  await assert.rejects(
    observeGitHubTerminalReview(incomplete.input, incomplete.ports),
    /incomplete GitHub Actions/,
  );
  const moved = readbackFixture();
  moved.requests.get(moved.refs).object.sha = superseded;
  await assert.rejects(
    observeGitHubTerminalReview(moved.input, moved.ports),
    /branch moved/,
  );
  const replaced = readbackFixture();
  const probe = replaced.ports.probeCheckout;
  let count = 0;
  replaced.ports.probeCheckout = async (...args) => {
    const checkpoint = await probe(...args);
    return ++count === 1
      ? checkpoint
      : { ...checkpoint, record_sha256: "c".repeat(64) };
  };
  await assert.rejects(
    observeGitHubTerminalReview(replaced.input, replaced.ports),
    /checkpoint or source changed/,
  );
});

function preflightFixture() {
  const { input, ports, observed } = readbackFixture();
  const originUrl = `git@github.com:${repo}.git`;
  const task = {
    stem: `${input.id}-fixture`,
    revision: "d".repeat(40),
    pr_url: url,
    status: "in-progress",
    ci_recovery_hold: false,
    minimum_clean_reviews: 1,
  };
  const local = {
    async readOrigin() {
      observed.push("origin");
      return originUrl;
    },
    async readTask(id, origin) {
      assert.deepEqual([id, origin], [input.id, originUrl]);
      observed.push("task");
      return { ...task };
    },
    probeCheckout: ports.probeCheckout,
  };
  return {
    input,
    run: () =>
      preflightTerminalReview(input, {
        openLocal: async () => local,
        observe: (request, { probeCheckout }) =>
          observeGitHubTerminalReview(request, {
            probeCheckout,
            get: ports.get,
          }),
      }),
    observed,
    local,
    task,
  };
}

test("delivery reuses the Git and Tiber fences and requires the completed checkpoint", async () => {
  const setup = preflightFixture();
  const reviewerIds = new Set(["eligible"]);
  const { input: completed } = deliveryFixture();
  const checkout = completed.checkpoint;
  setup.local.probeCheckout = async () => checkout;
  let allowCompleted;
  const run = () =>
    preflightOpenDelivery(
      { ...setup.input, eligibleReviewerIds: reviewerIds },
      {
        openLocal: async (input) => {
          allowCompleted = input.allowCompleted;
          return setup.local;
        },
        observe: async (input) => {
          assert.deepEqual(input.eligibleReviewerIds, new Set(["eligible"]));
          assert.notEqual(input.eligibleReviewerIds, reviewerIds);
          assert.equal(input.task.pr_mr_url, url);
          return { checkpoint: checkout, next: "await-review" };
        },
      },
    );
  const live = await run();
  assert.equal(allowCompleted, true);
  assert.equal(live.next, "await-review");
  assert.equal(live.taskRevision, setup.task.revision);
  delete checkout.completion;
  await assert.rejects(run, /missing completed terminal review/);
});

test("landed preflight joins the recorded arm, completed worktree and stable active task", async () => {
  const setup = preflightFixture();
  const {
    input: { checkpoint },
  } = deliveryFixture();
  const { arm } = landedFixture();
  arm.mainWorkflows = [77];
  const { operation_id: operation } = checkpoint.completion;
  setup.local.readBranch = async () => checkpoint.ref;
  setup.local.probeCheckout = async () => checkpoint;
  const input = { ...setup.input, requiredMainWorkflows: [77] };
  const ports = {
    openLocal: async ({ allowCompleted }) => {
      assert.equal(allowCompleted, true);
      return setup.local;
    },
    observe: async (request) => {
      assert.equal(request.arm.operationId, operation);
      assert.equal(request.task.pr_mr_url, url);
      assert.deepEqual(request.requiredMainWorkflows, [77]);
      return { checkpoint, candidate, landed: "c".repeat(40) };
    },
  };
  assert.equal(
    (
      await preflightLandedDelivery(
        input,
        async (key) => {
          assert.equal(key, operation);
          return arm;
        },
        ports,
      )
    ).taskRevision,
    setup.task.revision,
  );
  setup.task.status = "done";
  setup.task.completion = {
    commit_oid: "c".repeat(40),
    tree_oid: "d".repeat(40),
  };
  const closed = await preflightLandedDelivery(input, async () => arm, ports);
  assert.equal(closed.taskStatus, "done");
  assert.deepEqual(closed.taskCompletion, setup.task.completion);
  await assert.rejects(
    preflightLandedDelivery(
      { ...input, requiredMainWorkflows: [78] },
      async () => arm,
      { ...ports, observe: () => assert.fail("changed CI policy") },
    ),
    /trunk CI policy differs/,
  );
  await assert.rejects(
    preflightLandedDelivery(
      input,
      async () => ({ ...arm, candidate: superseded }),
      {
        ...ports,
        observe: () =>
          assert.fail("stale intent must not select a landed revision"),
      },
    ),
    /no matching recorded delivery intent/,
  );
  await assert.rejects(
    preflightLandedDelivery(input, async () => arm, {
      ...ports,
      observe: async (request) => {
        setup.task.revision = "f".repeat(40);
        return ports.observe(request);
      },
    }),
    /observed Tiber revision changed/,
  );
});

test("exact receipt reconciliation never substitutes an older review ID", async () => {
  const setup = preflightFixture();
  const reviewId = "pi-review-exact";
  const snapshot = {
    task: setup.task,
    receipt: null,
    in_current_clean_streak: false,
  };
  setup.local.readReview = async (...args) => {
    assert.deepEqual(args, [
      setup.input.id,
      `git@github.com:${repo}.git`,
      reviewId,
    ]);
    return snapshot;
  };
  const run = () =>
    observeTerminalReviewReceipt(
      { ...setup.input, reviewId },
      { openLocal: async () => setup.local },
    );
  assert.equal((await run()).receipt, null);
  snapshot.receipt = { review_id: "old-superseded-review" };
  await assert.rejects(run, /unbound terminal receipt readback/);
  snapshot.receipt.review_id = reviewId;
  assert.equal((await run()).in_current_clean_streak, false);
  setup.task.ci_recovery_hold = true;
  await assert.rejects(run, /held Tiber task/);
});

test("joins pinned Tiber reads with fresh Git and forge observations of the synthetic fixture", async () => {
  const setup = preflightFixture();
  const evidence = await setup.run();
  assert.equal(evidence.pullNumber, 307);
  assert.equal(evidence.checkpoint.generation, 41);
  assert.equal(evidence.candidate, candidate);
  assert.equal(evidence.taskRevision, setup.task.revision);
  assert.deepEqual(setup.observed.slice(0, 2), ["origin", "task"]);
  assert.deepEqual(setup.observed.slice(-4), [
    "probe",
    "task",
    "origin",
    "probe",
  ]);
});

test("pre-open Tiber reconciliation requires an explicitly unlinked and unchanged active task", async () => {
  const setup = preflightFixture();
  const expectedRef = fixture().checkpoint.ref;
  let observes = 0;
  const run = () =>
    preflightPreOpenReview(
      { ...setup.input, expectedRef },
      {
        openLocal: async () => setup.local,
        observe: async (input, { probeCheckout }) => {
          observes++;
          assert.equal(input.expectedRef, expectedRef);
          assert.equal(input.task.pr_mr_url, null);
          return {
            checkpoint: await probeCheckout(
              input.checkout,
              input.id,
              expectedRef,
            ),
            pullNumber: null,
            candidate,
          };
        },
      },
    );
  await assert.rejects(run, /held Tiber task/);
  assert.equal(observes, 0);
  setup.task.pr_url = null;
  const result = await run();
  assert.equal(result.taskPrUrl, null);
  assert.equal(result.taskRevision, setup.task.revision);
  const read = setup.local.readTask;
  let reads = 0;
  setup.local.readTask = async (...args) => {
    const current = await read(...args);
    return ++reads === 2 ? { ...current, pr_url: url } : current;
  };
  await assert.rejects(run, /held Tiber task/);
});

test("refuses to contact the forge for mismatched origin or known task hold", async () => {
  const wrong = preflightFixture();
  wrong.local.readOrigin = async () => "git@github.com:fixture/other.git";
  await assert.rejects(wrong.run, /Git origin does not match/);
  assert.deepEqual(wrong.observed, []);
  const held = preflightFixture();
  held.task.ci_recovery_hold = true;
  await assert.rejects(held.run, /held Tiber task/);
  assert.deepEqual(held.observed, ["origin", "task"]);
});

test("holds if the Tiber revision changes during GitHub observation", async () => {
  const setup = preflightFixture();
  const read = setup.local.readTask;
  let count = 0;
  setup.local.readTask = async (...args) => {
    const task = await read(...args);
    return ++count === 1 ? task : { ...task, revision: "e".repeat(40) };
  };
  await assert.rejects(setup.run, /Tiber revision changed/);
});

test("rechecks for a checkpoint publication hold after the last Tiber read", async () => {
  const setup = preflightFixture();
  const readTask = setup.local.readTask;
  let reads = 0;
  setup.local.readTask = async (...args) => {
    const task = await readTask(...args);
    if (++reads === 2)
      setup.local.probeCheckout = async () => {
        throw new Error("pending checkpoint publication; recovery hold");
      };
    return task;
  };
  await assert.rejects(setup.run, /pending checkpoint publication/);
});

test("joins the existing draft to the active task and both exact candidate CI runs", () => {
  const input = fixture();
  const result = reconcileGitHubTerminalReview(input);
  assert.equal(result.pullNumber, 307);
  assert.equal(result.candidate, candidate);
  assert.deepEqual(
    result.runs.map(({ id, attempt }) => [id, attempt]),
    [
      [101, 1],
      [102, 1],
    ],
  );
  assert.equal(input.pull.draft, true);
});

test("reconciles a ready PR only while auto-merge is confirmed off", () => {
  const input = fixture();
  input.pull.draft = false;
  assert.equal(reconcileGitHubTerminalReview(input).candidate, candidate);
  delete input.pull.auto_merge;
  assert.throws(() => reconcileGitHubTerminalReview(input), /pull request/);
});

test("credits an exact terminal CI retry only with its own durable receipt", () => {
  const input = fixture();
  const baseline = input.checkpoint.ci.runs[1];
  input.workflowRuns[1].run_attempt = 2;
  input.checkpoint.ci.runs[1] = { ...baseline, status: "failure" };
  input.checkpoint.ci.recoveries = [
    {
      ...input.checkpoint.ci.runs[1],
      classification: "transient",
    },
  ];
  assert.throws(() => reconcileGitHubTerminalReview(input), /CI/);
  const runId = `${baseline.run_id}/attempts/2`;
  input.checkpoint.ci.runs.push({ ...baseline, run_id: runId });
  input.checkpoint.ci.terminal_success_run_id = runId;
  assert.equal(reconcileGitHubTerminalReview(input).runs[1].attempt, 2);
  input.ciRecoveryHold = true;
  assert.throws(() => reconcileGitHubTerminalReview(input), /recovery/);
});

for (const [name, change, reason] of [
  ["wrong task", (f) => (f.task.id = "other"), /task/],
  ["closed task", (f) => (f.task.status = "done"), /task/],
  ["CI recovery hold", (f) => (f.ciRecoveryHold = true), /recovery/],
  ["unknown CI recovery", (f) => delete f.ciRecoveryHold, /recovery/],
  ["different PR", (f) => (f.pull.number = 309), /pull request/],
  ["changed head", (f) => (f.pull.head.sha = superseded), /pull request/],
  ["wrong base", (f) => (f.pull.base.ref = "other"), /pull request/],
  ["wrong branch", (f) => (f.pull.head.ref = "other"), /pull request/],
  ["unknown readiness", (f) => delete f.pull.draft, /pull request/],
  [
    "auto-merge armed",
    (f) => (f.pull.auto_merge = { enabled: true }),
    /pull request/,
  ],
  [
    "invalid signature",
    (f) => (f.commit.verification.verified = false),
    /signature/,
  ],
  ["unrelated workflow", (f) => (f.workflowRuns[1].workflow_id = 13), /CI/],
  ["superseded SHA", (f) => (f.workflowRuns[1].head_sha = superseded), /CI/],
  ["unrecorded run", (f) => (f.workflowRuns[1].id = 103), /CI/],
  ["rerun pending", (f) => (f.workflowRuns[1].status = "in_progress"), /CI/],
  [
    "successful rerun of legacy recorded run",
    (f) => (f.workflowRuns[1].run_attempt = 2),
    /CI/,
  ],
  ["missing event", (f) => f.workflowRuns.pop(), /CI/],
  [
    "different PR's run",
    (f) => (f.workflowRuns[1].pull_requests = [{ number: 309 }]),
    /CI/,
  ],
  [
    "newer failed run",
    (f) =>
      f.workflowRuns.push({
        ...f.workflowRuns[1],
        id: 103,
        created_at: "2030-04-18T10:00:01Z",
        conclusion: "failure",
      }),
    /CI/,
  ],
]) {
  test(`holds terminal review for ${name}`, () => {
    const input = fixture();
    change(input);
    assert.throws(() => reconcileGitHubTerminalReview(input), reason);
  });
}
