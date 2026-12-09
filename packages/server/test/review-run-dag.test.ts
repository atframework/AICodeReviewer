import { describe, expect, it } from "vitest";
import type { DispatchResult } from "@aicr/outputs";
import type { ReviewOrchestrationResult } from "../src/review-orchestrator.js";
import { reviewRunDeliveryOutcome } from "../src/review-run-dag.js";

function dispatch(channel: string, status: DispatchResult["status"], raw: unknown = {}): DispatchResult {
  return { channel, status, raw };
}
function result(status: ReviewOrchestrationResult["status"], dispatchResults: readonly DispatchResult[]) {
  return { status, dispatchResults } as unknown as ReviewOrchestrationResult;
}

describe("reviewRunDeliveryOutcome", () => {
  it("settles a buffered problem when the same channel publishes its summary", () => {
    expect(reviewRunDeliveryOutcome(result("published", [
      dispatch("github-pr", "buffered", { buffered: true }),
      dispatch("github-pr", "published", { action: "created", externalId: "1" }),
    ]))).toBe("succeeded");
  });

  it("keeps an unflushed buffer unknown and does not treat local collection as delivery", () => {
    expect(reviewRunDeliveryOutcome(result("published", [dispatch("github-pr", "buffered")]))).toBe("publication_unknown");
    expect(reviewRunDeliveryOutcome(result("published", [
      dispatch("github-pr", "buffered"), dispatch("github-pr", "published", { collected: true }),
    ]))).toBe("publication_unknown");
  });

  it("preserves earlier failures instead of hiding them behind a later summary", () => {
    expect(reviewRunDeliveryOutcome(result("published", [
      dispatch("github-pr", "failed", { status: 422 }),
      dispatch("github-pr", "published", { action: "created" }),
    ]))).toBe("publication_partial");
    expect(reviewRunDeliveryOutcome(result("failed", [dispatch("github-pr", "failed", { status: 422 })])))
      .toBe("publication_rejected");
  });

  it("keeps transport outcomes unknown and recipient partial writes partial", () => {
    expect(reviewRunDeliveryOutcome(result("failed", [dispatch("github-pr", "failed", { status: 503 })])))
      .toBe("publication_unknown");
    expect(reviewRunDeliveryOutcome(result("published", [
      dispatch("github-pr", "published", { kind: "partial" }),
    ]))).toBe("publication_partial");
  });

  it("preserves skipped reviews", () => {
    expect(reviewRunDeliveryOutcome(result("skipped", []))).toBe("skipped");
  });
});
