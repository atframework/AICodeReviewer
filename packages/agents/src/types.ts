import type { ModelSpec } from "@aicr/llm";

export type AgentKind = "kilo" | "opencode" | "zoo" | "copilot-cli" | "claude-code" | "pi" | "oh-my-pi";

export interface AgentDetectResult {
  readonly available: boolean;
  readonly binary: string;
  readonly version?: string;
  /**
   * CLI major version parsed from `version` by adapters that support more than one
   * CLI contract (OpenCode). Absent when no semantic version could be read.
   */
  readonly majorVersion?: number;
}

export interface AgentMaterializeResult {
  readonly configFiles: ReadonlyMap<string, string>;
  readonly envVars: Readonly<Record<string, string>>;
  readonly workingDir: string;
  /**
   * CLI contract the config was generated for, when the adapter supports several.
   * The runtime bundle branches on it for adapter-native wiring.
   */
  readonly cliMajorVersion?: number;
}

export interface AgentVersionProbeResult {
  readonly ok: boolean;
  readonly output?: string;
}

/**
 * Runs `<binary> <args...>` inside the target execution environment (for example
 * a container sandbox) when host-side version probing would inspect the wrong CLI.
 */
export type AgentVersionProbe = (
  binary: string,
  args: readonly string[],
) => Promise<AgentVersionProbeResult>;

export interface AgentRunIsolationOptions {
  /**
   * Optional execution-environment version probe. Container sandboxes supply this
   * so multi-version adapters inspect the CLI inside the container rather than on
   * the AICR host.
   */
  readonly probeVersion?: AgentVersionProbe;
}

/**
 * Run-scoped isolation for CLIs whose headless contract needs bundle paths as the
 * sandbox sees them. Adapters only know host paths, so the orchestrator resolves
 * this with the sandbox-visible agent directory before the bundle is built.
 */
export interface AgentRunIsolation {
  /** Extra process environment; every value must be valid inside the sandbox. */
  readonly envVars: Readonly<Record<string, string>>;
  /**
   * Bundle-root files the CLI only reads from its isolated global config
   * directory (`XDG_CONFIG_HOME/<as>`), copied there once the bundle exists.
   */
  readonly globalConfigCopies?: readonly {
    readonly file: string;
    readonly as: string;
  }[];
  /**
   * CLI major version resolved for this run (when the adapter supports several
   * contracts, such as OpenCode v1/v2). Forwarded to config materialization and
   * command generation so every phase of the run stays consistent even when
   * concurrent runs target different sandbox images.
   */
  readonly cliMajorVersion?: number;
}

export interface AgentSpawnResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

export interface AgentCompactionOptions {
  readonly auto: boolean;
  readonly thresholdPercent?: number;
  readonly prune?: boolean;
}

export interface AgentWebSearchSearxngOptions {
  readonly endpoint?: string;
  readonly categories?: string;
  readonly engines?: string;
  readonly language?: string;
  readonly safesearch?: number;
}

export interface AgentWebSearchOptions {
  readonly enabled: boolean;
  /** Ordered provider ids: full chain for omp, supported-backend selector for kilo/opencode. */
  readonly providers?: readonly string[];
  /** omp search provider ids removed from the chain (`providers.webSearchExclude`). */
  readonly exclude?: readonly string[];
  /** Per-provider search transport timeout in seconds (`providers.webSearchTimeoutSeconds`, omp caps at 300). */
  readonly timeoutSeconds?: number;
  /**
   * Credential provider id -> either the env var name holding the secret on
   * the AICR host (injected as a `${VAR}` reference) or a `{ value }` literal
   * injected directly. Env references keep secrets out of the runtime bundle;
   * literals resolve before the bundle is built and therefore land in it.
   */
  readonly credentials?: Readonly<Record<string, string | { readonly value: string }>>;
  readonly searxng?: AgentWebSearchSearxngOptions;
}

export interface AgentMaterializeOptions {
  readonly compaction?: AgentCompactionOptions;
  readonly webSearch?: AgentWebSearchOptions;
  /** Pre-resolved CLI major version for this run (avoids re-probing or cross-run drift). */
  readonly cliMajorVersion?: number;
}

export interface AgentAdapter {
  readonly kind: AgentKind;
  /**
   * How the review task reaches the CLI: as one positional/flag argv string
   * ("argv"; pi, oh-my-pi, copilot-cli) or piped via stdin ("stdin"; default).
   * Linux limits each argv string to 128 KiB and Windows caps the full command
   * line at roughly 32K UTF-16 code units, so oversized tasks use file handoff.
   */
  readonly taskTransport?: "argv" | "stdin";
  detect(): Promise<AgentDetectResult>;
  buildCommand(task: string, options: AgentSpawnOptions): readonly string[];
  buildStdin?(task: string, options: AgentSpawnOptions): string;
  materializeConfig(
    model: ModelSpec,
    workingDir: string,
    options?: AgentMaterializeOptions,
  ): Promise<AgentMaterializeResult>;
  /**
   * Resolves the isolation this run needs from paths the sandbox sees. `agentDir`
   * is the sandbox-visible bundle root (the host path on a native sandbox).
   * Absent for adapters whose CLI contract needs nothing beyond the bundle itself.
   */
  resolveRunIsolation?(
    agentDir: string,
    options?: AgentRunIsolationOptions,
  ): Promise<AgentRunIsolation | undefined>;
}

export interface AgentSpawnMcpServer {
  readonly name: string;
  readonly config: Readonly<Record<string, unknown>>;
}

export interface AgentSpawnOptions {
  readonly workingDir: string;
  readonly timeoutMs?: number;
  readonly model?: ModelSpec;
  readonly autoApprove?: boolean;
  readonly task: string;
  /**
   * MCP servers materialized into the runtime bundle, so adapters that wire MCP via
   * command-line flags (instead of config files) can emit adapter-native MCP config.
   * The config shape is the canonical kilo/opencode form:
   * `{ "type": "local", "command": [...] }` or `{ "type": "remote", "url": "..." }`.
   */
  readonly mcpServers?: readonly AgentSpawnMcpServer[];
  /**
   * Web search control for adapters whose only surface is the command line
   * (claude-code `--disallowedTools`, copilot-cli `--excluded-tools`).
   */
  readonly webSearch?: AgentWebSearchOptions;
  /** Pre-resolved CLI major version for this run (when the adapter supports several). */
  readonly cliMajorVersion?: number;
}

export interface AgentProfileConfig {
  readonly id: string;
  readonly detect: {
    readonly binary: string;
    readonly versionArgs?: readonly string[];
  };
  readonly files: {
    readonly config: string;
    readonly skillsDir: string;
    readonly mcpConfig?: string;
  };
  readonly command: {
    readonly template: readonly string[];
    readonly stdin: "task" | "none";
  };
  readonly autoApprove: {
    readonly flags: readonly string[];
    readonly refuseIfMissing: boolean;
  };
}

export interface ModelConfigTranslation {
  readonly providerId: string;
  readonly modelId: string;
  readonly configJson: string;
  readonly envVars: Readonly<Record<string, string>>;
  readonly cliFlags: readonly string[];
}

export interface ModelTranslator {
  translate(model: ModelSpec): ModelConfigTranslation;
}
