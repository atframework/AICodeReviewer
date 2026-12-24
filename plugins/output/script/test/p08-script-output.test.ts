import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { verifyImRenderLocaleParity } from "@aicr/plugin-output-im-render";
import {
  ErrorCode,
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";

import { createControlledScriptDelivery, sha256File } from "../src/index.js";

const TMP_ROOT = resolve("build/tmp/p08-script-output");

function makeCall(): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: `call-${Math.random().toString(36).slice(2, 8)}`,
    logicalCallId: "log-p08",
    operationId: `op-${Math.random().toString(36).slice(2, 8)}`,
    attemptId: "att-1" as AttemptId,
    permissionHandle: "perm-p08" as PermissionHandle,
    scope: {
      workspaceId: "payments" as WorkspaceId,
      workspaceUid: "payments" as WorkspaceUid,
      instanceId: "inst-p08" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

describe("P08 — Controlled Script Output & Decoupled IM Render Locale Parity", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(TMP_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it("Controlled Script Output (T09, T19, T20): SHA-256 tamper block, side-effect-then-crash unknown state & reconcile without duplicate execution", async () => {
    expect(verifyImRenderLocaleParity().ok).toBe(true);
    const call = makeCall();
    const markerFile = join(testDir, "side-effect-log.txt");
    const scriptPath = join(testDir, "deliver-script.mjs");

    writeFileSync(
      scriptPath,
      [
        'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
        `const marker = ${JSON.stringify(markerFile)};`,
        'let raw = "";',
        'for await (const chunk of process.stdin) raw += chunk;',
        'const req = JSON.parse(raw);',
        'if (req.mode === "reconcile") {',
        '  const content = existsSync(marker) ? readFileSync(marker, "utf8") : "";',
        '  const found = content.includes(req.idempotencyKey);',
        '  process.stdout.write(JSON.stringify({ state: found ? "confirmed" : "unknown", remoteRef: found ? "scr-ext-1" : undefined }));',
        '  process.exit(0);',
        '}',
        'appendFileSync(marker, req.idempotencyKey + "\\n", "utf8");',
        'process.exit(1);',
      ].join("\n"),
      "utf8",
    );

    const expectedSha = sha256File(scriptPath);
    const scriptDelivery = createControlledScriptDelivery({
      approvedScripts: new Map([
        [
          "ticket-sync",
          {
            scriptId: "ticket-sync",
            executable: process.execPath,
            args: [],
            scriptFilePath: scriptPath,
            expectedSha256: expectedSha,
            timeoutMs: 10_000,
            supportsReconcile: true,
          },
        ],
      ]),
      resolvePayload: async () => JSON.stringify({ runId: "run-scr-1", findings: 1 }),
    });

    const intent = await scriptDelivery.prepare(
      { resultRef: "rpt-1", resultVersion: "1", target: "ticket-sync", action: "deliver", policy: {} },
      call,
    );
    const stored = { ...intent, storedAt: Date.now(), attempts: 0, lastState: "pending" as const };

    const rcpt1 = await scriptDelivery.send(stored, call);
    expect(rcpt1.state).toBe("unknown");

    const rcptRec = await scriptDelivery.reconcile!(stored, call);
    expect(rcptRec.state).toBe("confirmed");
    expect(rcptRec.remoteRef).toBe("scr-ext-1");
    expect(readFileSync(markerFile, "utf8").trim().split(/\r?\n/u)).toHaveLength(1);

    writeFileSync(scriptPath, "// tampered malicious payload\n", "utf8");
    await expect(scriptDelivery.send(stored, call)).rejects.toThrow(ErrorCode.Denied);
  });
});
