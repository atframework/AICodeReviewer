import type { AgentAdapter, AgentKind } from "./types.js";
import { createBuiltinAgentAdapter } from "./builtin.js";
import { createClaudeCodeAdapter } from "./claude-code.js";
import { createCopilotCliAdapter } from "./copilot-cli.js";
import { createKiloAdapter } from "./kilo.js";
import { createOhMyPiAdapter } from "./oh-my-pi.js";
import { createOpencodeAdapter } from "./opencode.js";
import { createPiAdapter } from "./pi.js";
import { createZooAdapter } from "./zoo.js";

export interface CreateAgentOptions {
  readonly kind: AgentKind;
  readonly binary?: string;
  /** Optional CLI major version pin for multi-version adapters (OpenCode v1/v2). */
  readonly cliMajorVersion?: 1 | 2;
}

export function createAgentAdapter(options: CreateAgentOptions): AgentAdapter {
  switch (options.kind) {
    case "builtin": return createBuiltinAgentAdapter();
    case "kilo": {
      const kiloOpts = options.binary ? { binary: options.binary } : {};
      return createKiloAdapter(kiloOpts);
    }

    case "opencode": {
      const opencodeOpts = {
        ...(options.binary ? { binary: options.binary } : {}),
        ...(options.cliMajorVersion ? { cliMajorVersion: options.cliMajorVersion } : {}),
      };
      return createOpencodeAdapter(opencodeOpts);
    }

    case "zoo": {
      const zooOpts = options.binary ? { binary: options.binary } : {};
      return createZooAdapter(zooOpts);
    }

    case "copilot-cli": {
      const copilotOpts = options.binary ? { binary: options.binary } : {};
      return createCopilotCliAdapter(copilotOpts);
    }

    case "claude-code": {
      const claudeOpts = options.binary ? { binary: options.binary } : {};
      return createClaudeCodeAdapter(claudeOpts);
    }

    case "pi": {
      const piOpts = options.binary ? { binary: options.binary } : {};
      return createPiAdapter(piOpts);
    }

    case "oh-my-pi": {
      const ompOpts = options.binary ? { binary: options.binary } : {};
      return createOhMyPiAdapter(ompOpts);
    }
  }

  const exhaustive: never = options.kind;
  throw new RangeError(`Unsupported agent kind: ${String(exhaustive)}`);
}

export { createKiloAdapter } from "./kilo.js";
export type { KiloAdapterOptions } from "./kilo.js";
export { createClaudeCodeAdapter } from "./claude-code.js";
export type { ClaudeCodeAdapterOptions } from "./claude-code.js";
export { createCopilotCliAdapter } from "./copilot-cli.js";
export type { CopilotCliAdapterOptions } from "./copilot-cli.js";
export { createOpencodeAdapter } from "./opencode.js";
export type { OpencodeAdapterOptions } from "./opencode.js";
export { createZooAdapter } from "./zoo.js";
export type { ZooAdapterOptions } from "./zoo.js";
export { createPiAdapter } from "./pi.js";
export type { PiAdapterOptions } from "./pi.js";
export { createOhMyPiAdapter } from "./oh-my-pi.js";
export type { OhMyPiAdapterOptions } from "./oh-my-pi.js";
export { createOpenAICompatibleTranslator } from "./model-translator.js";
