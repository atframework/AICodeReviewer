import type { AgentAdapter, AgentKind } from "./types.js";
import { createBuiltinAgentAdapter } from "./builtin.js";

export interface CreateAgentOptions {
  readonly kind: AgentKind;
}

export function createAgentAdapter(options: CreateAgentOptions): AgentAdapter {
  if (options.kind !== "builtin") {
    throw new RangeError("External Agent execution is retired. Select the built-in Agent and enable v2 orchestration.");
  }
  return createBuiltinAgentAdapter();
}
