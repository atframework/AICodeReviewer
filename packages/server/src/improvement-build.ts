import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";

let build: Promise<string> | undefined;

/** Fingerprint the installed review and diagnosis artifacts across workers of the same build. */
export function improvementBuild(): Promise<string> {
  build ??= (async () => {
    const extension = extname(new URL(import.meta.url).pathname);
    const sources = ["review-orchestrator", "review-run-dag", "hosted-review-dag", "auto-commit-runtime", "review-api-worker",
      "im/review-execution", "builtin-agent-process", "agent-orchestration-runtime", "agent-improvement-loop",
      "review-diagnostic-evidence", "publication-receipt", "specialist-review", "review-route-shadow-runtime",
      "tgrep-index", "tgrep-incremental-builder", "review-task-classifier", "unique-json"];
    const paths = [...sources.map(name => new URL(`./${name}${extension}`, import.meta.url)),
      new URL("./agent-orchestration.js", import.meta.resolve("@aicr/store")),
      new URL("./review-model-requests.js", import.meta.resolve("@aicr/store")),
      new URL(import.meta.resolve("@aicr/mcp-output")),
      new URL("./report-diagram.js", import.meta.resolve("@aicr/outputs")),
      new URL("./im-markdown.js", import.meta.resolve("@aicr/outputs")),
      new URL(import.meta.resolve("@aicr/llm")), new URL(import.meta.resolve("@aicr/outputs"))];
    const parts = await Promise.all(paths.map(path => readFile(path).then(bytes => createHash("sha256").update(bytes).digest())));
    const hash = createHash("sha256");
    for (const part of parts) hash.update(part);
    return hash.digest("hex");
  })();
  return build;
}
