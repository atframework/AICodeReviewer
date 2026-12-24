import { randomUUID } from "node:crypto";

import {
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import {
  createSdkError,
  definePlugin,
  digestStructured,
  ErrorCode,
  Port,
  type ContributionId,
  type Receipt,
} from "@aicr/plugin-sdk";
import type {
  AgentEngine,
  AgentEvent,
  Checkpoint,
  Exit,
  InputCommand,
  Session,
  SessionSpec,
} from "@aicr/plugin-sdk/agent";
import type { ModelMessage, ModelProvider } from "@aicr/plugin-sdk/contracts/model";
import type { ToolProvider } from "@aicr/plugin-sdk/contracts/tool";
import { computeContextBudget, computePiReserveTokens } from "@aicr/runtime";

export interface PiEngineConfig {
  readonly modelProvider: ModelProvider;
  readonly toolProvider?: ToolProvider;
  readonly readToolResult?: (contentRef: string) => string | undefined;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly triggerTokens?: number;
  readonly autoCompact?: boolean;
  readonly resolvePromptInput?: (ref: string) => string;
  readonly now?: () => number;
}

interface ActivePiSession {
  readonly spec: SessionSpec;
  readonly session: Session;
  readonly sessionManager: SessionManager;
  readonly settingsManager: SettingsManager;
  readonly messages: ModelMessage[];
  readonly confirmedCallIds: string[];
  readonly pendingSteerInputs: InputCommand[];
  readonly pendingFollowUpInputs: InputCommand[];
  readonly abortController: AbortController;
  readonly reserveTokens: number;
  leaf: string;
  seq: number;
  closed: boolean;
}

/**
 * Pi 1.9.0 AgentEngine plugin (`@aicr/plugin-engine-pi`):
 * - Uses REAL `@earendil-works/pi-coding-agent` `SessionManager` + `SettingsManager`
 *   with `retry.enabled = false` (AICR's ChainPolicy/SharedRetryBudget is the single
 *   retry scheduler; never two competing retry loops!).
 * - Converts AICR's `=T` trigger boundary into Pi's exact `reserveTokens`.
 * - Brokers every model call through AICR's `ModelProvider` so zero provider secrets
 *   enter the Pi session or worker environment.
 * - Maintains host-verified checkpoints (`checkpoint` / `resume`) and queued `steer` / `followUp`.
 */
export function createPiAgentEngine(config: PiEngineConfig): AgentEngine {
  const now = config.now ?? Date.now;
  const sessions = new Map<string, ActivePiSession>();
  const checkpoints = new Map<string, { readonly checkpoint: Checkpoint; readonly messages: readonly ModelMessage[]; readonly spec: SessionSpec }>();

  const contextWindow = config.contextWindow ?? 128_000;
  const maxOutputTokens = config.maxOutputTokens ?? 4_096;
  const budget = computeContextBudget({
    contextWindow,
    reserveOutputTokens: maxOutputTokens,
    safetyTokens: 1_024,
    toolReserveTokens: 2_048,
    ...(config.triggerTokens !== undefined ? { triggerTokens: config.triggerTokens } : {}),
  });
  const reserveTokens = computePiReserveTokens(contextWindow, budget.triggerThreshold, maxOutputTokens);

  function createSessionRecord(spec: SessionSpec, attemptId: string, initialMessages: readonly ModelMessage[] = []): ActivePiSession {
    const sessionId = `pi-${randomUUID()}`;
    const sessionManager = SessionManager.inMemory();
    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: {
        enabled: config.autoCompact ?? true,
        reserveTokens,
        keepRecentTokens: Math.max(1, Math.min(20_000, Math.floor(budget.triggerThreshold / 2))),
      },
    });
    const initialLeaf = sessionManager.getLeafId() ?? `leaf-${sessionId}-0`;
    const session: Session = {
      sessionId,
      nodeId: spec.nodeId,
      attemptId,
      leaf: initialLeaf,
      toolCatalogDigest: spec.toolCatalogDigest,
      generation: spec.generation,
    };
    const rec: ActivePiSession = {
      spec,
      session,
      sessionManager,
      settingsManager,
      messages: [...initialMessages],
      confirmedCallIds: [],
      pendingSteerInputs: [],
      pendingFollowUpInputs: [],
      abortController: new AbortController(),
      reserveTokens,
      leaf: initialLeaf,
      seq: 0,
      closed: false,
    };
    sessions.set(sessionId, rec);
    return rec;
  }

  return {
    async open(spec, call): Promise<Session> {
      const rec = createSessionRecord(spec, call.attemptId);
      return rec.session;
    },

    async *run(input, call): AsyncIterable<AgentEvent> {
      const rec = sessions.get(input.session.sessionId);
      if (!rec || rec.closed) {
        throw createSdkError(ErrorCode.NotFound, "errors.pi_session_not_found", {
          args: { sessionId: input.session.sessionId },
        });
      }
      const combinedSignal = AbortSignal.any([call.signal, rec.abortController.signal]);
      const scopedCall = { ...call, signal: combinedSignal };

      const emit = (type: string, payload?: unknown): AgentEvent => {
        rec.seq += 1;
        return {
          seq: rec.seq,
          nodeId: rec.spec.nodeId,
          attemptId: rec.session.attemptId,
          leaf: rec.leaf,
          turn: input.turn.turn,
          type,
          at: now(),
          ...(payload !== undefined ? { payload } : {}),
        };
      };

      // Append turn inputs & any queued steer commands
      for (const ref of input.turn.inputRefs) {
        const text = config.resolvePromptInput?.(ref) ?? ref;
        rec.messages.push({ role: "user", content: text });
      }
      while (rec.pendingSteerInputs.length > 0) {
        const cmd = rec.pendingSteerInputs.shift()!;
        const steerText = config.resolvePromptInput?.(cmd.bodyRef) ?? cmd.bodyRef;
        rec.messages.push({ role: "user", content: `[Operator Steer] ${steerText}` });
        yield emit("session.steer_applied", { operationId: cmd.operationId, bodyRef: cmd.bodyRef });
      }

      const tools = config.toolProvider
        ? (await config.toolProvider.list({ sessionId: rec.session.sessionId }, scopedCall)).items
        : [];

      yield emit("turn.started", {
        modelRef: rec.spec.modelBinding,
        piReserveTokens: rec.reserveTokens,
        piRetryEnabled: rec.settingsManager.getRetryEnabled(),
      });

      const reply = await config.modelProvider.complete(
        {
          purpose: `pi_turn_${rec.spec.role}`,
          modelRef: rec.spec.modelBinding,
          messages: rec.messages,
          ...(tools.length > 0
            ? { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) }
            : {}),
          limits: rec.spec.limits,
        },
        scopedCall,
      );

      rec.confirmedCallIds.push(reply.requestId);
      // Record assistant turn into real Pi SessionManager branch tree!
      const piLeafId = rec.sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: reply.content }],
        api: "openai-completions",
        provider: "aicr-broker",
        model: rec.spec.modelBinding,
        usage: {
          input: reply.usage?.inputTokens ?? 0,
          output: reply.usage?.outputTokens ?? 0,
          cacheRead: reply.usage?.cacheReadTokens ?? 0,
          cacheWrite: reply.usage?.cacheWriteTokens ?? 0,
          totalTokens: reply.usage?.totalTokens ?? 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: reply.finishReason === "tool_calls" ? "toolUse" : "stop",
        timestamp: now(),
      });
      rec.leaf = piLeafId;
      rec.messages.push({
        role: "assistant",
        content: reply.content,
        ...(reply.toolCalls.length > 0 ? { toolCalls: reply.toolCalls } : {}),
      });

      yield emit("model.completed", {
        requestId: reply.requestId,
        leaf: rec.leaf,
        content: reply.content,
        toolCalls: reply.toolCalls,
        usage: reply.usage,
      });

      // Execute any requested tool calls through host-authorized ToolProvider
      if (reply.toolCalls.length > 0 && config.toolProvider) {
        for (const tc of reply.toolCalls) {
          if (combinedSignal.aborted) {
            throw createSdkError(ErrorCode.Cancelled, "errors.pi_session_aborted");
          }
          const toolDef = await config.toolProvider.resolve({ toolId: tc.name, version: "1.0.0" }, scopedCall);
          let toolText = "{}";
          for await (const ev of toolDef.invoke(tc.args, scopedCall)) {
            if (ev.kind === "result") {
              toolText = config.readToolResult?.(ev.contentRef) ?? ev.summary;
            }
          }
          rec.messages.push({ role: "tool", toolCallId: tc.id, content: toolText });
          yield emit("tool.completed", { toolCallId: tc.id, name: tc.name, resultLength: toolText.length });
        }
      }

      // Drain queued follow-up messages for next turn
      while (rec.pendingFollowUpInputs.length > 0) {
        const fu = rec.pendingFollowUpInputs.shift()!;
        const fuText = config.resolvePromptInput?.(fu.bodyRef) ?? fu.bodyRef;
        rec.messages.push({ role: "user", content: fuText });
        yield emit("session.followup_queued", { operationId: fu.operationId });
      }
    },

    async steer(cmd, call): Promise<Receipt> {
      const rec = [...sessions.values()].find((s) => s.spec.runId === cmd.executionId || s.session.sessionId === cmd.executionId);
      if (!rec) {
        throw createSdkError(ErrorCode.NotFound, "errors.pi_session_not_found");
      }
      if (cmd.expectedLeaf && rec.leaf !== cmd.expectedLeaf) {
        throw createSdkError(ErrorCode.Conflict, "errors.pi_steer_leaf_mismatch", {
          args: { expected: cmd.expectedLeaf, actual: rec.leaf },
        });
      }
      rec.pendingSteerInputs.push(cmd);
      return { id: `steer-${cmd.operationId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(cmd) };
    },

    async followUp(cmd, call): Promise<Receipt> {
      const rec = [...sessions.values()].find((s) => s.spec.runId === cmd.executionId || s.session.sessionId === cmd.executionId);
      if (!rec) {
        throw createSdkError(ErrorCode.NotFound, "errors.pi_session_not_found");
      }
      rec.pendingFollowUpInputs.push(cmd);
      return { id: `fu-${cmd.operationId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured(cmd) };
    },

    async checkpoint(session): Promise<Checkpoint> {
      const rec = sessions.get(session.sessionId);
      if (!rec) {
        throw createSdkError(ErrorCode.NotFound, "errors.pi_session_not_found");
      }
      const ckpt: Checkpoint = {
        sessionId: session.sessionId,
        leaf: rec.leaf,
        digest: digestStructured({ leaf: rec.leaf, messageCount: rec.messages.length, calls: rec.confirmedCallIds }),
        confirmedCallIds: [...rec.confirmedCallIds],
        pendingInputIds: [...rec.pendingSteerInputs, ...rec.pendingFollowUpInputs].map((i) => i.operationId),
        resourceSnapshotId: rec.spec.resourceSnapshotId,
        savedAt: now(),
      };
      checkpoints.set(ckpt.digest, { checkpoint: ckpt, messages: [...rec.messages], spec: rec.spec });
      return ckpt;
    },

    async resume(ckpt, call): Promise<Session> {
      const saved = checkpoints.get(ckpt.digest);
      if (!saved) {
        throw createSdkError(ErrorCode.NotFound, "errors.pi_checkpoint_not_found");
      }
      const restored = createSessionRecord(saved.spec, call.attemptId, saved.messages);
      restored.leaf = ckpt.leaf;
      restored.confirmedCallIds.push(...ckpt.confirmedCallIds);
      return { ...restored.session, leaf: ckpt.leaf };
    },

    async abort(session, call): Promise<Receipt> {
      const rec = sessions.get(session.sessionId);
      if (rec) {
        rec.abortController.abort("host_aborted");
      }
      return { id: `abort-${session.sessionId}`, operationId: call.operationId, state: "confirmed", at: now(), digest: digestStructured({ sessionId: session.sessionId }) };
    },

    async close(session): Promise<Exit> {
      const rec = sessions.get(session.sessionId);
      if (!rec) {
        return { sessionId: session.sessionId, state: "settled", leaf: session.leaf, pendingCallIds: [] };
      }
      rec.closed = true;
      const aborted = rec.abortController.signal.aborted;
      sessions.delete(session.sessionId);
      return {
        sessionId: session.sessionId,
        state: aborted ? "aborted" : "settled",
        leaf: rec.leaf,
        pendingCallIds: [],
      };
    },
  };
}

export default definePlugin<PiEngineConfig>({
  async activate(ctx) {
    const engine = createPiAgentEngine(ctx.config);
    ctx.provide(Port.AgentEngine, "pi" as ContributionId, engine);
  },
});
