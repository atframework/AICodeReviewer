import { Worker } from "node:worker_threads";

import { definePlugin, Port, type Call } from "@aicr/plugin-sdk";
import type { DiagramArtifact, DiagramRequest, ReportDiagram } from "@aicr/plugin-sdk/contracts/diagram";

import { ascii, mermaid, presentation, validate, type Presentation } from "./presentation.js";

let activeWorkers = 0;
const unavailable = { format: "none", reason: "unavailable" } as const;
const timeout = { format: "none", reason: "timeout" } as const;

async function png(view: Presentation, limits: DiagramRequest["limits"], deadline: number, signal: AbortSignal): Promise<DiagramArtifact> {
  if (activeWorkers >= 2) return { format: "none", reason: "busy" };
  activeWorkers++;
  let worker: Worker | undefined;
  try {
    // Vitest runs the workspace entry directly. Packaged builds ship the
    // emitted JS worker next to index.js, with no inherited TS loader.
    const entry = new URL(import.meta.url).pathname.endsWith(".ts") ? "./worker.ts" : "./worker.js";
    worker = new Worker(new URL(entry, import.meta.url), {
      workerData: { view, limits: { maxWidth: limits.maxWidth, maxHeight: limits.maxHeight, maxBytes: limits.maxBytes } },
      env: {}, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 },
    });
    const task = worker;
    return await new Promise<DiagramArtifact>((resolve) => {
      let original: DiagramArtifact | undefined;
      const finish = (result: DiagramArtifact) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        resolve(result);
      };
      // A host deadline may fire before our own timer. Explicit cancellation,
      // including authorization revocation, always discards pending output.
      const abort = () => finish(signal.reason?.name === "TimeoutError" ? original ?? timeout : timeout);
      const timer = setTimeout(() => finish(original ?? timeout), Math.max(0, deadline - Date.now()));
      signal.addEventListener("abort", abort, { once: true });
      task.once("error", () => finish(original ?? unavailable));
      task.once("exit", () => finish(original ?? unavailable));
      task.on("message", (message: { result: DiagramArtifact; provisional?: boolean }) => {
        // A backend failure or slow compression must not discard a valid original.
        if (message.provisional) original = message.result;
        else finish(message.result);
      });
      if (signal.aborted) abort();
    });
  } catch {
    return unavailable;
  } finally {
    await worker?.terminate().catch(() => {});
    activeWorkers--;
  }
}

export const reportDiagram: ReportDiagram = {
  async render(input: DiagramRequest, call: Call): Promise<DiagramArtifact> {
    try {
      const reason = validate(input);
      if (reason) return { format: "none", reason };
      const { format, limits } = input;
      const deadline = Math.min(Date.now() + Math.min(8000, limits.timeoutMs), call.deadlineMs);
      const signal = AbortSignal.any([call.signal, call.scope.signal]);
      if (signal.aborted || deadline <= Date.now()) return timeout;
      if (limits.maxBytes < 1 || (format === "png" && (limits.maxWidth < 1 || limits.maxHeight < 1))) {
        return { format: "none", reason: "too_large" };
      }
      const view = presentation(input);
      if (format === "png") return png(view, limits, deadline, signal);
      const text = format === "mermaid" ? mermaid(view) : ascii(view);
      if (Buffer.byteLength(text) > limits.maxBytes) return { format: "none", reason: "too_large" };
      return { format, text };
    } catch {
      return { format: "none", reason: "invalid" };
    }
  },
};

export default definePlugin({
  async activate(ctx) {
    ctx.provide(Port.ReportDiagram, "review-diagram", reportDiagram);
  },
});
