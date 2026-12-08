import { readDeliveryArm } from "./review-assignment-journal.mjs";
import { readTerminalReviewHandoff } from "./terminal-review-finalize.mjs";
import {
  observeTerminalReviewReceipt,
  preflightLandedDelivery,
  preflightOpenDelivery,
} from "./terminal-review-preflight.mjs";

// Read the open PR and the exact committed review receipts as one decision.
// No GitHub mutation is authorized by this readback alone.
export function observeReviewedOpenDelivery(
  request,
  {
    preflight = preflightOpenDelivery,
    readReceipt = observeTerminalReviewReceipt,
  } = {},
) {
  return observeReviewedDelivery(request, preflight, readReceipt);
}

export function observeReviewedLandedDelivery(
  request,
  {
    preflight = preflightLandedDelivery,
    readReceipt = observeTerminalReviewReceipt,
    readArm = readDeliveryArm,
  } = {},
) {
  return observeReviewedDelivery(
    request,
    (input) =>
      preflight(input, (operation) => readArm(request.journal, operation)),
    (input) => readReceipt({ ...input, allowClosed: true }),
  );
}

async function observeReviewedDelivery(
  { input, expected, journal },
  preflight,
  readReceipt,
) {
  async function reconcile() {
    if (input.signal?.aborted) throw new Error("Delivery held: cancelled");
    const observation = await preflight(input);
    const { checkpoint } = observation;
    if (
      !Number.isSafeInteger(expected?.generation) ||
      expected.generation < 1 ||
      !/^[a-f0-9]{40}$/u.test(expected?.candidate ?? "") ||
      checkpoint?.generation !== expected.generation + 1 ||
      checkpoint.candidate_oid !== expected.candidate ||
      observation.candidate !== expected.candidate
    )
      throw new Error(
        "Delivery held: reviewed generation or candidate changed",
      );
    return observation;
  }
  const observation = await reconcile();
  await readTerminalReviewHandoff(
    { observation, journal },
    {
      reconcile,
      readReview: (reviewId) => readReceipt({ ...input, reviewId }),
    },
  );
  return observation;
}
