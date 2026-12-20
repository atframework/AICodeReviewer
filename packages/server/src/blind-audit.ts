import { fileURLToPath } from "node:url";
import { contentHashOf, loadSystemPromptTemplateSync, scrubText } from "@aicr/core";
import type { ChatCompletionClient, ModelSpec } from "@aicr/llm";
import type { ParsedDiff } from "@aicr/vcs";
import { z } from "zod";
import { patchRows } from "./candidate-verification.js";
import { MAX_STRUCTURED_JSON_OUTPUT_BYTES } from "./structured-output-diagnostics.js";
import { parseUniqueJson } from "./unique-json.js";

const instructions = loadSystemPromptTemplateSync(fileURLToPath(
  new URL("../../../prompts/system/blind-audit.system.md", import.meta.url)));
export const blindAuditPromptDigest = contentHashOf(instructions);

export function selectBlindAudit(workspace: string, runId: string, rate: number) {
  const draw = Number.parseInt(contentHashOf(["blind-audit-v1", workspace, runId]).slice(0, 13), 16) / 2 ** 52;
  return draw < rate;
}

const result = z.strictObject({
  state: z.enum(["reviewed", "insufficient"]),
  findings: z.array(z.strictObject({
    anchor: z.int().nonnegative(), cause: z.int().nonnegative(),
    category: z.enum(["correctness", "security", "performance", "reliability"]),
    claim: z.string().trim().min(1).max(512),
  })).max(8),
});

export interface BlindSample {
  diff: ParsedDiff;
  revision: string;
  reportedRows: number[];
  sampleRate: number;
}

// Only the host sees primary anchors. A location difference is a lead, never a human verdict.
export async function runBlindAudit(sample: BlindSample, model: ModelSpec, llm: ChatCompletionClient,
  signal: AbortSignal, timeoutMs: number) {
  const rows = patchRows(sample.diff);
  const content = JSON.stringify({ rows });
  if (!rows.length || Buffer.byteLength(content) > 65536 || scrubText(content).matches.length) {
    return { state: "unknown", reason: "unavailable_rows" };
  }
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let completed = false;
  let received = false;
  try {
    bounded.throwIfAborted();
    const reply = await llm.complete({
      model, signal: bounded, useModelRequestOverrides: false,
      messages: [{ role: "system", content: instructions }, { role: "user", content }],
      async dispatchModelRequest() { throw new Error("Blind audit requires a request journal"); },
      async beginModelRequest() {
        return async receipt => { completed = receipt.state === "completed"; };
      },
    });
    bounded.throwIfAborted();
    if (!completed) return { state: "unknown", reason: "request_failed" };
    received = true;
    if (reply.finishReason === "length" || Buffer.byteLength(reply.content) > MAX_STRUCTURED_JSON_OUTPUT_BYTES) {
      return { state: "unknown", reason: "invalid_output" };
    }
    const answer = result.parse(parseUniqueJson(reply.content));
    if (answer.state === "insufficient") return { state: "unknown", reason: "insufficient" };
    const locations = [];
    const seen = new Set<string>();
    for (const item of answer.findings) {
      const anchor = rows[item.anchor];
      const key = JSON.stringify([item.anchor, item.cause, item.category]);
      if (!anchor?.file || anchor.kind !== "add" || !anchor.newLine || !rows[item.cause] ||
          seen.has(key) || scrubText(item.claim).matches.length) return { state: "unknown", reason: "invalid_output" };
      seen.add(key);
      locations.push({ anchor: item.anchor, cause: item.cause, category: item.category,
        line: anchor.newLine, fileNumber: 1 + sample.diff.files.findIndex(file => file.newPath === anchor.file),
        additional: !sample.reportedRows.includes(item.anchor) });
    }
    return { state: "reviewed", locations, findings: locations.length, additional: locations.filter(item => item.additional).length };
  } catch {
    return { state: "unknown", reason: signal.aborted ? "cancelled" : bounded.aborted ? "timeout" :
      received ? "invalid_output" : "request_failed" };
  }
}
