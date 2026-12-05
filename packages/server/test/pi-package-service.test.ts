import { parseConfigDocumentText } from "@aicr/core";
import { describe, expect, it } from "vitest";
import { piPackageJobs } from "../src/pi-package-service.js";

describe("Pi package service jobs", () => {
  it("retains workspace package update policy for the built-in agent", () => {
    const base = parseConfigDocumentText(`
agent:
  default: builtin
  packages:
    "@example/review": { source: "npm:@example/review", version: "^1.0.0", auto_update: true }
  plugins:
    "@example/review": { enabled: true, phases: [complex_review] }
workspaces:
  defaults:
    agent:
      default: builtin
  instances:
    payments:
      agent:
        default: builtin
        packages:
          "@example/review": { auto_update: false }
    docs: {}
`).config;
    const config = { ...base, routing: { rules: [
      { id: "builtin-payments", enabled: true, priority: 0, workspace: "payments", analysis: { agent: { default: "builtin" } } },
      { id: "disabled-docs", enabled: false, priority: 0, workspace: "docs", analysis: { agent: { default: "builtin" } } },
      { id: "missing", enabled: true, priority: 0, workspace: "missing", analysis: { agent: { default: "builtin" } } },
    ] } };
    const jobs = piPackageJobs(config);
    expect(new Set(jobs.map(job => job.selection.owner))).toEqual(new Set(["global", "workspace:payments"]));
    for (const job of jobs) expect(job.selection.autoUpdate).toBe(job.selection.owner === "global");
  });
});
