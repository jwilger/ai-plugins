import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  checkoutEnvironment,
  preflightRepairPush,
  requireRecoveryRepair,
} from "./terminal-review-preflight.mjs";

const exec = promisify(execFile);
const held = (reason) => new Error(`Delivery repair hold: ${reason}`);

async function openGit({ checkout, signal }) {
  const env = await checkoutEnvironment(checkout, signal);
  const git = async (args, timeout = 15_000) => {
    const { stdout } = await exec("git", args, {
      cwd: checkout,
      env,
      signal,
      encoding: "utf8",
      timeout,
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  };
  async function requireDestination(originUrl) {
    for (const mode of [[], ["--push"]]) {
      const configured = await git([
        "remote",
        "get-url",
        "--all",
        ...mode,
        "origin",
      ]);
      if (configured !== `${originUrl}\n`)
        throw held(
          "origin fetch or push destination is not unique and unchanged",
        );
    }
  }
  return {
    async verifyLocal({ originUrl, checkpoint }, previous) {
      await requireDestination(originUrl);
      const { candidate_oid: next } = checkpoint;
      if ((await git(["rev-parse", `${next}^@`])) !== `${previous}\n`)
        throw held(
          "repair must be a direct fast-forward from the exact old head",
        );
      try {
        await git(["verify-commit", next]);
      } catch {
        throw held(
          "replacement commit signature could not be verified locally",
        );
      }
    },
    async push({ originUrl, checkpoint }, previous) {
      await requireDestination(originUrl);
      const { ref, candidate_oid: next } = checkpoint;
      // The explicit lease is a compare-and-swap. verifyLocal has already
      // proved this exact refspec is a fast-forward from the leased old OID.
      await git(
        [
          "push",
          "--porcelain",
          "--no-follow-tags",
          "--recurse-submodules=no",
          `--force-with-lease=${ref}:${previous}`,
          "--",
          "origin",
          `${next}:${ref}`,
        ],
        90_000,
      );
    },
    async readHead({ originUrl, checkpoint }) {
      await requireDestination(originUrl);
      const { ref } = checkpoint;
      const stdout = await git([
        "ls-remote",
        "--exit-code",
        "--refs",
        "--",
        "origin",
        ref,
      ]);
      const [head, observed] = stdout.trimEnd().split("\t");
      if (observed !== ref || !/^[a-f0-9]{40}$/u.test(head))
        throw held("remote branch readback is ambiguous");
      return head;
    },
  };
}

// A bounded push only. The calling workflow still records canonical
// push-readback, registers replacement CI and obtains fresh terminal review.
export async function pushReviewedRepair(request, ports = {}) {
  if (request.recovery !== undefined)
    throw held("use the explicit CI recovery action");
  return pushRepair(request, ports);
}

export async function pushCiRecoveryRepair(request, ports = {}) {
  if (!request.recovery) throw held("missing CI recovery owner and epoch");
  return pushRepair(request, ports);
}

async function pushRepair(
  request,
  {
    preflight = preflightRepairPush,
    connect = openGit,
    assertRecovery = requireRecoveryRepair,
  } = {},
) {
  const { input, expected, oldHead } = request;
  const before = await preflight(request);
  const git = await connect(input);
  await git.verifyLocal(before, oldHead);
  const current = await preflight(request);
  if (!isDeepStrictEqual(current, before) || input.signal?.aborted)
    throw held("repair evidence changed before push");
  if (
    (await git.readHead(current).catch(() => null)) !== oldHead ||
    input.signal?.aborted
  )
    throw held("old remote head changed or is unconfirmed before push");
  if (request.recovery) await assertRecovery(request, current);
  if (input.signal?.aborted) throw held("cancelled before push");
  let pushFailed = false;
  try {
    await git.push(current, oldHead);
  } catch {
    pushFailed = true;
  }
  const remote = await git.readHead(current).catch(() => null);
  if (remote !== expected.candidate)
    throw held(
      "replacement push unconfirmed; reconcile the exact branch before retrying",
    );
  if (pushFailed)
    throw held(
      "replacement is visible but push or hook success is unconfirmed; reconcile the checkpoint without resending the push",
    );
  return { candidate: remote, ref: current.checkpoint.ref };
}
