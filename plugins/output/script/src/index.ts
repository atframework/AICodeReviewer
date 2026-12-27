import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type Call,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import { deliveryBodyBudget, singleMessageLimits, type Delivery, type Intent, type StoredIntent } from "@aicr/plugin-sdk/contracts/output";

export interface ApprovedScriptSpec {
  readonly scriptId: string;
  /** Executable binary (e.g. process.execPath) — NEVER shell string interpolation! */
  readonly executable: string;
  readonly args: readonly string[];
  /** Path to the script file whose exact SHA-256 digest is verified BEFORE every run! */
  readonly scriptFilePath: string;
  readonly expectedSha256: string;
  readonly timeoutMs?: number;
  readonly supportsReconcile?: boolean;
}

export interface ScriptOutputConfig {
  readonly approvedScripts: ReadonlyMap<string, ApprovedScriptSpec>;
  readonly resolvePayload: (resultRef: string, call: Call) => Promise<string>;
  readonly checkAuthorized?: (scriptId: string) => void;
  readonly now?: () => number;
}

export function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * Controlled Script Output plugin (`@aicr/plugin-output-script`, T09, T19, T20):
 * - Verifies script allowlist + SHA-256 digest before EVERY invocation (refuses tampered files!).
 * - Runs with `shell: false`, minimal env, JSON stdin payload, structured JSON stdout receipt.
 * - Critical T09 rule: if script crashes, exits non-zero, times out, or emits invalid JSON after
 *   spawning, returns `state: "unknown"` (NEVER retries blindly after possible side effects!).
 */
export function createControlledScriptDelivery(config: ScriptOutputConfig): Delivery {
  const now = config.now ?? Date.now;
  const MAX_RECEIPT_BYTES = 64 * 1024;

  function verifyScript(scriptId: string): ApprovedScriptSpec {
    config.checkAuthorized?.(scriptId);
    const spec = config.approvedScripts.get(scriptId);
    if (!spec) {
      throw createSdkError(ErrorCode.Denied, "errors.script_output_not_approved", { args: { scriptId } });
    }
    const actualHash = sha256File(spec.scriptFilePath);
    if (actualHash !== spec.expectedSha256) {
      throw createSdkError(ErrorCode.Denied, "errors.script_output_digest_mismatch", {
        args: { scriptId, expected: spec.expectedSha256.slice(0, 12), actual: actualHash.slice(0, 12) },
      });
    }
    return spec;
  }

  async function execScript(
    spec: ApprovedScriptSpec,
    stdinObj: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ readonly exitCode: number; readonly stdout: string; readonly timedOut: boolean; readonly outputLimited: boolean }> {
    signal.throwIfAborted();
    return new Promise((resolvePromise) => {
      const isPosix = process.platform !== "win32";
      const child = spawn(spec.executable, [...spec.args, spec.scriptFilePath], {
        shell: false,
        detached: isPosix,
        stdio: ["pipe", "pipe", "pipe"],
        env: { PATH: process.env["PATH"] ?? "", SystemRoot: process.env["SystemRoot"] ?? "" },
        windowsHide: true,
      });

      const outChunks: Buffer[] = [];
      let timedOut = false;
      let receivedBytes = 0;

      const killChild = () => {
        try {
          if (isPosix && child.pid) {
            process.kill(-child.pid, "SIGKILL");
          } else if (process.platform === "win32" && child.pid) {
            spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { shell: false, stdio: "ignore", windowsHide: true }).unref();
            child.kill("SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, spec.timeoutMs ?? 15_000);

      const onAbort = () => killChild();
      signal.addEventListener("abort", onAbort, { once: true });

      const account = (chunk: Buffer) => {
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_RECEIPT_BYTES) killChild();
        return receivedBytes <= MAX_RECEIPT_BYTES;
      };
      child.stdout?.on("data", (chunk: Buffer) => { if (account(chunk)) outChunks.push(chunk); });
      child.stderr?.on("data", account);
      child.on("close", (code) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolvePromise({
          exitCode: code ?? -1,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          timedOut,
          outputLimited: receivedBytes > MAX_RECEIPT_BYTES,
        });
      });
      child.on("error", () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolvePromise({ exitCode: -1, stdout: "", timedOut: false, outputLimited: false });
      });

      child.stdin?.on("error", () => { /* Process exit governs the receipt when stdin closes early. */ });
      child.stdin?.end(JSON.stringify(stdinObj));
    });
  }

  const base: Delivery = {
    getPresentationLimits: () => singleMessageLimits(),
    async prepare(input, call): Promise<Intent> {
      verifyScript(input.target);
      const { maxBodyBytes } = deliveryBodyBudget(input.policy);
      const payloadJson = await config.resolvePayload(input.resultRef, call);
      const bodyBytes = Buffer.byteLength(payloadJson);
      if (maxBodyBytes !== undefined && bodyBytes > maxBodyBytes) {
        throw createSdkError(ErrorCode.Denied, "errors.output_budget_exceeded");
      }
      const digest = digestStructured({ target: input.target, resultRef: input.resultRef, payloadJson });
      const id = `scr-${randomUUID()}`;
      const intent: Intent = {
        id,
        instanceId: call.scope.instanceId,
        destination: input.target,
        targetObject: input.resultRef,
        action: input.action,
        contentVersion: input.resultVersion,
        idempotencyKey: `${input.resultRef}:${input.target}:${digest.slice(0, 16)}`,
        credentialPurpose: "script.deliver",
        bodyBytes,
        digest,
      };
      return intent;
    },

    async send(intent: StoredIntent, call): Promise<Receipt> {
      const spec = verifyScript(intent.destination);
      const payloadJson = await config.resolvePayload(intent.targetObject, call);
      if (digestStructured({ target: intent.destination, resultRef: intent.targetObject, payloadJson }) !== intent.digest) {
        throw createSdkError(ErrorCode.Conflict, "errors.script_output_payload_changed");
      }

      const execRes = await execScript(
        spec,
        { mode: "deliver", intentId: intent.id, idempotencyKey: intent.idempotencyKey, payload: JSON.parse(payloadJson) },
        call.signal,
      );

      if (execRes.timedOut || execRes.outputLimited) {
        return {
          id: `rcpt-timeout-${intent.id}`,
          operationId: call.operationId,
          state: "unknown",
          at: now(),
          digest: intent.digest,
          reasonCode: execRes.timedOut ? "script_timed_out_uncertain" : "script_output_limited_uncertain",
        };
      }

      try {
        const parsed = JSON.parse(execRes.stdout.trim()) as { readonly state?: string; readonly remoteRef?: string; readonly reasonCode?: string };
        if (execRes.exitCode === 0 && parsed.state === "confirmed") {
          return {
            id: `rcpt-ok-${intent.id}`,
            operationId: call.operationId,
            state: "confirmed",
            at: now(),
            digest: intent.digest,
            ...(parsed.remoteRef ? { remoteRef: parsed.remoteRef } : {}),
          };
        }
        if (parsed.state === "rejected" && execRes.exitCode === 0) {
          return {
            id: `rcpt-rej-${intent.id}`,
            operationId: call.operationId,
            state: "rejected",
            at: now(),
            digest: intent.digest,
            reasonCode: parsed.reasonCode ?? "script_rejected",
          };
        }
      } catch {
        // Non-JSON stdout after script ran -> uncertain side effect!
      }

      return {
        id: `rcpt-unk-${intent.id}`,
        operationId: call.operationId,
        state: "unknown",
        at: now(),
        digest: intent.digest,
        reasonCode: `script_exit_${execRes.exitCode}_uncertain`,
      };
    },
  };

  const hasReconcile = [...config.approvedScripts.values()].some((s) => s.supportsReconcile);
  if (!hasReconcile) return base;

  return {
    ...base,
    async reconcile(intent: StoredIntent, call): Promise<Receipt> {
      const spec = verifyScript(intent.destination);
      if (!spec.supportsReconcile) {
        return { id: `rcpt-norec-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: "reconcile_unsupported" };
      }
      const execRes = await execScript(
        spec,
        { mode: "reconcile", intentId: intent.id, idempotencyKey: intent.idempotencyKey },
        call.signal,
      );
      try {
        if (execRes.exitCode !== 0 || execRes.timedOut || execRes.outputLimited) throw new Error("Script status process did not complete");
        const parsed = JSON.parse(execRes.stdout.trim()) as { readonly state?: string; readonly remoteRef?: string; readonly reasonCode?: string };
        const state = parsed.state === "confirmed" ? "confirmed" : parsed.state === "rejected" ? "rejected" : "unknown";
        return {
          id: `rcpt-rec-${intent.id}`,
          operationId: call.operationId,
          state,
          at: now(),
          digest: intent.digest,
          ...(parsed.remoteRef ? { remoteRef: parsed.remoteRef } : {}),
          ...(parsed.reasonCode ? { reasonCode: parsed.reasonCode } : {}),
        };
      } catch {
        return { id: `rcpt-rec-err-${intent.id}`, operationId: call.operationId, state: "unknown", at: now(), digest: intent.digest, reasonCode: "reconcile_invalid_output" };
      }
    },
  };
}

export default definePlugin<ScriptOutputConfig>({
  async activate(ctx) {
    ctx.provide(Port.Output, "script" as ContributionId, createControlledScriptDelivery(ctx.config));
  },
});
