import { parseConfigDocumentText } from "@aicr/core";
import { describe, expect, it } from "vitest";
import { piPackageJobs } from "../src/pi-package-service.js";

describe("Pi package service jobs", () => {
  it("prepares packages for an enabled route-only builtin workspace without widening other scopes", () => {
    const base = parseConfigDocumentText(`
agent:
  default: native-llm
  packages:
    "@example/review": { source: "npm:@example/review", version: "^1.0.0", auto_update: true }
  plugins:
    "@example/review": { enabled: true, phases: [complex_review] }
workspaces:
  defaults:
    agent:
      default: native-llm
  instances:
    payments:
      agent:
        default: native-llm
        packages:
          "@example/review": { auto_update: false }
    docs: {}
`).config;
    const config = { ...base, routing: { rules: [
      { id: "builtin-payments", enabled: true, priority: 0, workspace: "payments", analysis: { agent: { default: "builtin" } } },
      { id: "disabled-docs", enabled: false, priority: 0, workspace: "docs", analysis: { agent: { default: "builtin" } } },
      { id: "missing", enabled: true, priority: 0, workspace: "missing", analysis: { agent: { default: "builtin" } } },
    ] } };
    expect(piPackageJobs(config).map(job => ({ owner: job.selection.owner, autoUpdate: job.selection.autoUpdate })))
      .toEqual([{ owner: "workspace:payments", autoUpdate: false }]);
  });
});
