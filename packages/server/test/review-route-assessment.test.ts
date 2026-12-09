import { describe, expect, it } from "vitest";
import { loadReviewRouteAssessmentInstruction } from "../src/review-route-assessment.js";

describe("review route assessment prompt", () => {
  it("loads model instructions from the packaged template", async () => {
    const instruction = await loadReviewRouteAssessmentInstruction();
    expect(instruction).toContain("Use one to four signals");
    expect(instruction).toContain("never context-only lines");
    expect(instruction).toContain('"uncertain"');
  });
});
