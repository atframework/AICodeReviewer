import { appendFileSync, readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("./aicr.plugin.json", import.meta.url), "utf8"));
const trace = new URL("../../events.ndjson", import.meta.url);

export default {
  async activate(ctx) {
    for (const { operation, phase } of manifest.hooks) {
      const hook = operation + "." + phase;
      ctx.on(hook, async (event, call) => {
        const { workspaceId, generation } = call.scope;
        appendFileSync(trace, JSON.stringify({
          hook, workspaceId, generation, operationId: call.operationId, attemptId: call.attemptId,
          hasWriteAccess: !!(call.queueLease || call.idempotencyKey || call.fence), event,
        }) + "\n");
        // Only the independent process fixture installs a fault at this boundary.
        process.emit("fixture:review-hook", hook);
        if (phase === "after") {
          if (operation === "delivery.send") throw new Error("fixture observer failure");
          return;
        }
        if (operation === "result." + workspaceId ||
            (operation === "delivery.send" && event.destination === "blocked") ||
            (operation === "delivery.reconcile" && event.destination === "no-query")) {
          return { action: "deny", reasonCode: "errors.fixture_policy_denied" };
        }
        if (operation === "delivery.prepare" && event.destination === "budget") {
          return { action: "patch", expectedDigest: event.digest, changes: { maxBodyBytes: 32 } };
        }
        return { action: "pass" };
      });
    }
  },
};
