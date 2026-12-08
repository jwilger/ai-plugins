import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { observeReviewedLandedDelivery } from "./delivery-open-review.mjs";
import {
  checkoutEnvironment,
  verifyTerminalCheckout,
} from "./terminal-review-preflight.mjs";

const exec = promisify(execFile);
const held = (reason) => new Error(`Delivery held: ${reason}`);
const oid = (value) => /^[a-f0-9]{40}$/u.test(value ?? "");

async function nativeClosure(input, observation, publication, reconcile) {
  const { checkpoint, landed } = observation;
  const { checkout } = checkpoint;
  const { native, signal } = input;
  if (typeof native !== "string" || !isAbsolute(native))
    throw held("invalid installed native executable");
  const options = {
    cwd: checkout,
    env: await checkoutEnvironment(checkout, signal),
    signal,
    timeout: 60_000,
    maxBuffer: 64 * 1024,
  };
  // Import the exact already-verified object, not a movable branch or its
  // tracking ref. A fetch must not change the review worktree or submodules.
  await exec(
    "git",
    [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--no-auto-maintenance",
      "--refmap=",
      "--",
      publication.origin,
      landed,
    ],
    options,
  );
  await reconcile();
  await verifyTerminalCheckout({ ...input, allowCompleted: true }, checkpoint);
  const child = exec(native, ["--publish-delivery-closure"], options);
  child.child.stdin?.on("error", () => {});
  child.child.stdin?.end(JSON.stringify(publication));
  await child;
}

function stableIdentity({
  taskRevision: _revision,
  taskStatus: _status,
  taskCompletion: _completion,
  trunk: _trunk,
  ...stable
}) {
  return stable;
}

function completed(observed) {
  if (observed.taskStatus === "in-progress" && observed.taskCompletion === null)
    return false;
  if (
    observed.taskStatus === "done" &&
    observed.taskCompletion?.commit_oid === observed.landed &&
    observed.taskCompletion?.tree_oid === observed.landedTree
  )
    return true;
  throw held("task status or completion does not match the verified landing");
}

export async function closeReviewedDelivery(
  request,
  { observe = observeReviewedLandedDelivery, publish = nativeClosure } = {},
) {
  const before = await observe(request);
  if (before.pending)
    throw held("landing or required trunk CI is still pending");
  if (
    request.input.signal?.aborted ||
    !oid(before.candidate) ||
    !oid(before.landed) ||
    !oid(before.landedTree)
  )
    throw held("missing exact landing evidence");
  if (completed(before))
    return { outcome: "already-closed", landed: before.landed };
  try {
    await publish(
      request.input,
      before,
      {
        task_id: request.input.id,
        task_stem: before.taskStem,
        revision: before.taskRevision,
        origin: before.originUrl,
        pr_url: before.taskPrUrl,
        candidate: before.candidate,
        landed: before.landed,
      },
      async () => {
        const current = await observe(request);
        if (
          request.input.signal?.aborted ||
          !isDeepStrictEqual(current, before)
        )
          throw held("landing or task changed before closure publication");
      },
    );
  } catch {
    // A transport failure cannot distinguish a rejected write from a published
    // one. The native fenced store holds ambiguous operations for readback.
  }
  const after = await observe(request);
  if (
    !isDeepStrictEqual(stableIdentity(before), stableIdentity(after)) ||
    !completed(after)
  )
    throw held("task closure unconfirmed; reconcile before retrying");
  return { outcome: "closed", landed: after.landed };
}
