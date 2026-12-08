import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { requestGitHubReadyPull } from "./github-ready-creation.mjs";
import { readCreatedReadyPull } from "./github-review-readback.mjs";
import {
  checkoutEnvironment,
  observeReadyPullLink,
} from "./terminal-review-preflight.mjs";
import { runTerminalReview } from "./terminal-review-run.mjs";

const exec = promisify(execFile);
const held = (reason) => new Error(`Ready pull delivery held: ${reason}`);

async function publishNativeLink({ checkout, native, signal }, payload) {
  if (typeof native !== "string" || !isAbsolute(native))
    throw held("invalid installed native executable");
  const child = exec(native, ["--publish-delivery-pull-link"], {
    cwd: checkout,
    env: await checkoutEnvironment(checkout, signal),
    signal,
    timeout: 60_000,
    maxBuffer: 64 * 1024,
  });
  child.child.stdin?.on("error", () => {});
  child.child.stdin?.end(JSON.stringify(payload));
  await child;
}

export async function openReviewedReadyPull(
  request,
  {
    collect = (input) =>
      runTerminalReview({ ...input, action: "pre-open-evidence" }),
    create = requestGitHubReadyPull,
    readPull = readCreatedReadyPull,
    observe = observeReadyPullLink,
    publish = publishNativeLink,
  } = {},
) {
  const { input } = request;
  let before;
  let reconcile;
  const pull = await create(request, {
    authorize: async () => {
      const evidence = await collect(request);
      return {
        ...evidence,
        binding: {
          checkpoint: evidence.checkpoint,
          taskStem: evidence.taskStem,
          originUrl: evidence.originUrl,
        },
      };
    },
    read: readPull,
    checkLocal: async (target, binding) => {
      reconcile = async () => {
        const current = await observe(input, target, () =>
          readPull(input, target),
        );
        if (
          !isDeepStrictEqual(binding, {
            checkpoint: current.checkpoint,
            taskStem: current.task.stem,
            originUrl: current.originUrl,
          })
        )
          throw held("checkout or task does not match the pre-open review");
        return current;
      };
      before = await reconcile();
    },
  });
  if (
    !before ||
    !reconcile ||
    !isDeepStrictEqual(pull, before.pull) ||
    input.signal?.aborted
  )
    throw held("pull or task changed before linking");
  if (before.task.pr_url === pull.url)
    return { outcome: "already-linked", ...pull };
  if (before.task.pr_url !== null)
    throw held("Tiber task already links a different pull request");
  try {
    await publish(input, {
      task_id: input.id,
      task_stem: before.task.stem,
      revision: before.task.revision,
      origin: before.originUrl,
      pr_url: pull.url,
    });
  } catch {
    // Reconcile the exact task and PR after an ambiguous native write.
  }
  const after = await reconcile();
  if (
    after.task.pr_url !== pull.url ||
    after.task.stem !== before.task.stem ||
    !isDeepStrictEqual(after.pull, pull) ||
    after.originUrl !== before.originUrl ||
    !isDeepStrictEqual(after.checkpoint, before.checkpoint)
  )
    throw held("ready pull link unconfirmed; reconcile before retrying");
  return { outcome: "linked", ...pull };
}
