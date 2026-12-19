import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_DELEGATION_CANCEL_EVENT, SUBAGENT_DELEGATION_REQUEST_EVENT, SUBAGENT_DELEGATION_RESPONSE_EVENT,
  type SubagentDelegationRequest } from "pi-subagents/delegation";
import { expect, it } from "vitest";

import { prepareBuiltinDelegation } from "../src/builtin-subagents.js";

type Listener = (value: unknown) => void;
type Context = { cwd: string; sessionManager: { getSessionId(): string } };
type Tool = { execute(id: string, args: { action?: string; evidence?: string; role?: string }, signal: AbortSignal | undefined,
  update: undefined, ctx: Context): Promise<{ content: Array<{ text: string }> }> };

it("dispatches one background check, collects the exact outcome and cancels a pending check on shutdown", async () => {
  await mkdir("build/tmp", { recursive: true });
  const scratch = await mkdtemp(join("build/tmp", "pi-delegation-"));
  const requests: SubagentDelegationRequest[] = [];
  const cancellations: unknown[] = [];
  try {
    const start = async (getSessionId: () => string) => {
      const listeners = new Map<string, Listener>();
      const lifecycle = new Map<string, (_event: object, ctx: Context) => void>();
      const ctx = { cwd: scratch, sessionManager: { getSessionId } };
      let tool: Tool | undefined;
      const factory = await prepareBuiltinDelegation(scratch);
      const registered: Array<{ name: string; definition: { description: string; systemPrompt: string; tools: unknown[] } }> = [];
      const emit = (name: string, value: unknown) => {
        if (name === "pi-subagents:runtime-agent-register:v1") {
          registered.push(value as (typeof registered)[number]);
          Object.assign(value as object, { result: { ok: true, registration: { dispose() {} } } });
        }
        if (name === SUBAGENT_DELEGATION_REQUEST_EVENT) requests.push(value as SubagentDelegationRequest);
        if (name === SUBAGENT_DELEGATION_CANCEL_EVENT) cancellations.push(value);
        listeners.get(name)?.(value);
      };
      factory({ on: (name: string, hook: (_event: object, ctx: Context) => void) => { lifecycle.set(name, hook); },
        registerTool: (registeredTool: Tool) => { tool = registeredTool; }, events: { emit, on(name: string, listen: Listener) {
          listeners.set(name, listen);
          return () => listeners.delete(name);
        } } } as unknown as Parameters<ExtensionFactory>[0]);
      lifecycle.get("session_start")?.({}, ctx);
      expect(registered.map(item => item.name)).toEqual([
        "aicr-evidence-checker",
        "aicr-contract-checker",
        "aicr-state-checker",
        "aicr-fix-checker",
      ]);
      for (const entry of registered) {
        expect(entry.definition.systemPrompt).toContain(entry.definition.description);
        expect(entry.definition.systemPrompt).not.toMatch(/\{\{[A-Z0-9_]+\}\}/u);
        expect(entry.definition.tools).toEqual([]);
      }
      return { emit, close: () => lifecycle.get("session_shutdown")?.({}, ctx),
        call: (args: Parameters<Tool["execute"]>[1], signal?: AbortSignal) => tool!.execute("tool-call", args, signal, undefined, ctx) };
    };
    const first = await start(() => "background-first");
    try {
      await expect(first.call({ role: "unregistered", evidence: "input" })).rejects.toThrow("unavailable");
      const launch = await first.call({ action: "background", role: "state", evidence: "exact source evidence" });
      expect(launch.content[0]?.text).toContain("started");
      const request = requests[0]!;
      expect(request).toMatchObject({ agent: "aicr-state-checker", nodeId: "verify-state" });
      await expect(first.call({ action: "collect", role: "fix" })).rejects.toThrow("Collect");
      expect(request).toMatchObject({ task: "exact source evidence", context: "fresh", artifacts: false, skill: false });
      await expect(first.call({ action: "background", evidence: "other" })).rejects.toThrow("single available");
      const pending = first.call({ action: "collect" });
      first.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { ...request, requestId: "some-other-request", status: "completed",
        result: { kind: "text", text: "unrelated" } });
      first.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, { ...request, status: "completed", result: { kind: "text", text: "verified" } });
      expect((await pending).content[0]?.text).toBe("verified");
    } finally { first.close(); }
    expect(cancellations).toEqual([]);

    const other = await start(() => "background-other");
    try {
      await other.call({ action: "background", evidence: "pending evidence" });
      expect(requests[1]?.agent).toBe("aicr-evidence-checker");
      const pending = other.call({ action: "collect" });
      other.close();
      expect((await pending).content[0]?.text).toContain("did not complete");
      expect(cancellations).toEqual([{ requestId: requests[1]?.requestId, ownerRunId: "background-other", nodeId: "verify-evidence" }]);
    } finally { other.close(); }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
