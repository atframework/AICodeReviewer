import { mkdir, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";

import type { ModelSpec } from "@aicr/llm";

import { buildOpencodeModelEntry, isOpenCodeCustomProvider, resolveCompatibleProviderNpm, resolveAiSdkBaseUrl } from "./model-metadata.js";
import { AGENTS_MD_FILE } from "./runtime-bundle.js";
import type {
	AgentAdapter,
	AgentDetectResult,
	AgentKind,
	AgentMaterializeOptions,
	AgentMaterializeResult,
	AgentRunIsolation,
	AgentRunIsolationOptions,
	AgentSpawnOptions,
	AgentVersionProbe,
} from "./types.js";
import { buildWebSearchCredentialEnvVars, warnUnsupportedWebSearchFields } from "./web-search.js";

export interface OpencodeAdapterOptions {
	readonly binary?: string;
	/**
	 * CLI contract to generate for. Without it the async entry points read
	 * `<binary> --version` once per run and `buildCommand` reuses that reading; an
	 * adapter that was never probed falls back to the v1 contract. Pin it wherever
	 * probing must not happen (tests, pinned deployments).
	 */
	readonly cliMajorVersion?: 1 | 2;
}

const OPENCODE_BINARY = "opencode";
const OPENCODE_VERSION_ARGS = ["--version"] as const;
const VERSION_PROBE_TIMEOUT_MS = 10_000;
/** One probe covers the isolation and config reads of the same run. */
const VERSION_PROBE_TTL_MS = 5_000;
/** Contract used until a probe or the option says otherwise. */
const DEFAULT_CLI_MAJOR_VERSION = 1;
export const OPENCODE_CONFIG_FILE = "opencode.json";
const OPENCODE_CONFIG_SCHEMA = "https://opencode.ai/config.json";
/** OpenCode reads its global config from `<XDG_CONFIG_HOME>/opencode/`. */
const OPENCODE_GLOBAL_CONFIG_SUBDIR = "opencode";

/**
 * opencode's `websearch` tool fans out to the Exa or Parallel hosted MCP backend;
 * `EXA_API_KEY` and `PARALLEL_API_KEY` switch to keyed usage.
 *
 * v1 only offers the tool next to a custom provider when one of the
 * `OPENCODE_ENABLE_{EXA,PARALLEL}` env vars is set and takes the ordered provider
 * choice from `OPENCODE_WEBSEARCH_PROVIDER` (verified against opencode.ai/docs/tools
 * and anomalyco/opencode `tool/websearch.ts`, 2026-08-27).
 *
 * v2 registers every provider unconditionally, selects one through the config
 * `websearch.provider`, and hides the tool only for `websearch: false` or a
 * `websearch` deny rule, so a disabled run must write both (anomalyco/opencode
 * v2.4.0 `tool/plugin/websearch.ts`, `plugin/websearch/*`, `tool/model-policy.ts`).
 */
const OPENCODE_WEB_SEARCH_CREDENTIAL_ENV_NAMES: Readonly<Record<string, string>> = {
	exa: "EXA_API_KEY",
	parallel: "PARALLEL_API_KEY",
};

const OPENCODE_WEB_SEARCH_FIELD_SUPPORT = {
	providers: true,
	providerIds: ["exa", "parallel"],
	exclude: false,
	timeout: false,
	credentials: Object.keys(OPENCODE_WEB_SEARCH_CREDENTIAL_ENV_NAMES),
	searxng: false,
};

/**
 * Coarse engine selection: opencode exposes only an Exa-vs-Parallel activation
 * switch, so the configured provider chain collapses to whichever backend the
 * operator actually credentialed or listed first.
 */
function resolveOpencodeSearchBackend(
	webSearch: AgentMaterializeOptions["webSearch"],
): "exa" | "parallel" {
	const listed = webSearch?.providers?.find((provider) => provider === "exa" || provider === "parallel");
	if (listed) return listed;
	const hasExaCredential = webSearch?.credentials?.exa !== undefined;
	const hasParallelCredential = webSearch?.credentials?.parallel !== undefined;
	if (hasParallelCredential && !hasExaCredential) return "parallel";
	return "exa";
}

/**
 * Reads the major version of `<binary> --version`. v1 prints the bare version
 * (`1.19.6`); v2 prefixes its name (`opencode v2.4.0`). A build without a
 * semantic version (`local`, `0.0.0-beta-...`) carries no known contract.
 */
export function parseOpencodeMajorVersion(version: string): 1 | 2 | undefined {
	const match = /(?<![\w.])v?(\d+)\.(\d+)\.(\d+)(?![\w.])/u.exec(version);
	if (!match) return undefined;
	const major = Number.parseInt(match[1]!, 10);
	if (major < 1) return undefined;
	// A later major is closer to the newest known contract than to v1.
	return major === 1 ? 1 : 2;
}

type VersionProbe = { readonly ok: true; readonly output: string } | { readonly ok: false };

async function probeVersion(binary: string): Promise<VersionProbe> {
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const execFileAsync = promisify(execFile);

	try {
		const result = await execFileAsync(binary, [...OPENCODE_VERSION_ARGS], {
			timeout: VERSION_PROBE_TIMEOUT_MS,
			windowsHide: true,
		});
		return { ok: true, output: result.stdout.trim() };
	} catch {
		return { ok: false };
	}
}

/** Joins below the sandbox-visible agent dir, which stays POSIX in containers on Windows hosts. */
function joinSandboxPath(agentDir: string, ...segments: string[]): string {
	const native = /^[A-Za-z]:[\\/]/u.test(agentDir) || agentDir.includes("\\");
	return native ? join(agentDir, ...segments) : posix.join(agentDir, ...segments);
}

function buildOpencodeModelOptions(model: ModelSpec): Record<string, unknown> {
	return {
		...(model.extraParams ?? {}),
		...(model.extraBody ?? {}),
		...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
		...(model.thinkingLevel ? { thinkingLevel: model.thinkingLevel } : {}),
		...(model.thinkingBudgetTokens !== undefined ? { thinkingBudgetTokens: model.thinkingBudgetTokens } : {}),
		...(model.thinking ? { thinking: model.thinking } : {}),
		...(model.responseFormat ? { responseFormat: model.responseFormat } : {}),
	};
}

/**
 * v2 drops these v1 model fields as unsupported while normalizing a v1 config
 * (`unsupportedModel` and boolean `interleaved` in anomalyco/opencode v2.4.0
 * `core/src/config/normalize.ts`), so the v2 bundle stops carrying them rather
 * than emitting keys that only log a diagnostic. String/`{ field }` `interleaved`
 * remains supported and is preserved.
 */
const OPENCODE_V2_UNSUPPORTED_MODEL_FIELDS: readonly string[] = ["attachment", "reasoning", "temperature"];

function omitOpencodeV2UnsupportedModelFields(entry: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(entry).filter(
			([key, value]) =>
				!OPENCODE_V2_UNSUPPORTED_MODEL_FIELDS.includes(key) &&
				!(key === "interleaved" && typeof value === "boolean"),
		),
	);
}

function resolveOpencodeVariant(model: ModelSpec): string | undefined {
	return model.defaultReasoningEffort ?? model.reasoningEffort;
}

/**
 * Builds OpenCode v2 `models.<id>.variants` entries so `--model provider/model#<variant>`
 * does not fail with `VariantUnavailableError` (anomalyco/opencode v2.4.0
 * `core/src/model-resolver.ts`, `core/src/variant.ts`, `core/src/config/plugin/provider.ts`).
 *
 * v2's `Variant.resolve` emits protocol- and model-specific subsets rather than all
 * AICR effort names (for example `@ai-sdk/openai-compatible` only generates
 * `low|medium|high`, dropping `minimal` and `max` even for GLM-5.4). Declaring
 * `variants` on a custom model skips `Variant.resolve`, so custom providers receive
 * protocol-accurate settings for every catalog-advertised and configured effort;
 * known providers only overlay an explicitly requested effort so v2's catalog
 * variants remain intact via `Provider.mergeOverlay`.
 */
function buildOpencodeV2VariantSettings(
	model: ModelSpec,
	effort: string,
	customProvider: boolean,
): Record<string, unknown> {
	if (model.providerKind === "anthropic") {
		if (effort === "none") return { thinking: { type: "disabled" } };
		if (!customProvider && effort !== "minimal") {
			// Known Anthropic models inherit v2's native adaptive/budget variants; an empty
			// overlay keeps them intact and registers any missing effort without sending
			// `output_config.effort` to legacy budget-only Claude models.
			return {};
		}
		// Anthropic Messages `output_config.effort` starts at `low` (matching claude-code).
		return { effort: effort === "minimal" ? "low" : effort };
	}
	if (customProvider || model.providerKind === "azure_openai") {
		return { reasoningEffort: effort };
	}
	if (model.providerKind === "google_ai_studio") {
		if (effort === "minimal" || effort === "max") {
			return {
				thinkingConfig: {
					includeThoughts: true,
					thinkingLevel: effort === "max" ? "high" : effort,
				},
			};
		}
		return {};
	}
	return {};
}

function buildOpencodeV2ModelVariants(model: ModelSpec): Record<string, Record<string, unknown>> | undefined {
	const customProvider = isOpenCodeCustomProvider(model);
	const activeVariant = resolveOpencodeVariant(model);
	const efforts: string[] = [];
	const push = (effort: string | undefined): void => {
		if (effort && effort !== "default" && !efforts.includes(effort)) {
			efforts.push(effort);
		}
	};

	if (customProvider) {
		for (const effort of model.supportedReasoningEfforts ?? []) {
			push(effort);
		}
		push(model.defaultReasoningEffort);
		push(model.reasoningEffort);
	} else {
		push(activeVariant);
	}

	if (efforts.length === 0) return undefined;
	return Object.fromEntries(
		efforts.map((effort) => [effort, buildOpencodeV2VariantSettings(model, effort, customProvider)]),
	);
}

function normalizeOpencodeMajorVersion(value: number | undefined): 1 | 2 | undefined {
	if (value === 1 || value === 2) return value;
	return undefined;
}

function buildOpencodeProviderConfig(model: ModelSpec, major: number): Record<string, unknown> {
	const provider: Record<string, unknown> = {};
	if (isOpenCodeCustomProvider(model)) {
		provider.npm = resolveCompatibleProviderNpm(model);
		provider.name = model.providerDisplayName ?? model.providerId;
	}

	const providerOptions: Record<string, unknown> = {};
	if (model.baseUrl) providerOptions.baseURL = resolveAiSdkBaseUrl(model);
	if (model.apiKey) providerOptions.apiKey = model.apiKey;
	else if (model.apiKeyEnv) providerOptions.apiKey = `{env:${model.apiKeyEnv}}`;
	if (model.extraHeaders) providerOptions.headers = model.extraHeaders;
	if (model.timeoutMs !== undefined) providerOptions.timeout = model.timeoutMs;
	if (model.apiVersion) providerOptions.apiVersion = model.apiVersion;
	if (model.organization) providerOptions.organization = model.organization;
	if (Object.keys(providerOptions).length > 0) {
		provider.options = providerOptions;
	}

	const injectedEntry = buildOpencodeModelEntry(model);
	const modelEntry = injectedEntry
		? major === 2
			? omitOpencodeV2UnsupportedModelFields(injectedEntry)
			: injectedEntry
		: {};
	const modelOptions = buildOpencodeModelOptions(model);
	if (Object.keys(modelOptions).length > 0) {
		modelEntry.options = modelOptions;
	}
	if (major === 2) {
		const variants = buildOpencodeV2ModelVariants(model);
		if (variants) {
			modelEntry.variants = variants;
		}
	}
	if (isOpenCodeCustomProvider(model) || Object.keys(modelEntry).length > 0) {
		provider.models = { [model.modelId]: modelEntry };
	}

	return provider;
}

function buildOpencodeModelId(model: ModelSpec): string {
	const providerPrefix = `${model.providerId}/`;
	return model.modelId.startsWith(providerPrefix)
		? model.modelId
		: `${providerPrefix}${model.modelId}`;
}

function buildOpencodeCompaction(
	options: AgentMaterializeOptions,
	major: number,
): Record<string, unknown> | undefined {
	const compaction = options.compaction;
	if (!compaction) return undefined;
	if (!compaction.auto) {
		return { auto: false };
	}
	const section: Record<string, unknown> = { auto: true };
	// v2 removed `prune` ("omitted unsupported legacy setting").
	if (compaction.prune !== undefined && major === 1) {
		section.prune = compaction.prune;
	}
	return section;
}

export function createOpencodeAdapter(options: OpencodeAdapterOptions = {}): AgentAdapter {
	const binary = options.binary ?? OPENCODE_BINARY;
	let probed: { readonly at: number; readonly major: 1 | 2 } | undefined;
	let inFlight: Promise<1 | 2> | undefined;

	const readProbe = async (): Promise<VersionProbe & { readonly major?: 1 | 2 }> => {
		const probe = await probeVersion(binary);
		if (!probe.ok) return probe;
		const major = parseOpencodeMajorVersion(probe.output);
		if (major !== undefined) probed = { at: Date.now(), major };
		return { ...probe, ...(major ? { major } : {}) };
	};

	/**
	 * The contract for this run: the pinned option, else an execution-environment
	 * probe when provided (for container sandboxes, without touching the host cache),
	 * else a fresh host `<binary> --version` reading.
	 */
	const resolveMajorVersion = async (customProbe?: AgentVersionProbe): Promise<1 | 2> => {
		if (options.cliMajorVersion) return options.cliMajorVersion;
		if (customProbe) {
			try {
				const probe = await customProbe(binary, OPENCODE_VERSION_ARGS);
				if (probe.ok && probe.output) {
					return parseOpencodeMajorVersion(probe.output) ?? DEFAULT_CLI_MAJOR_VERSION;
				}
			} catch {
				// Fall through to the default contract if probing fails.
			}
			return DEFAULT_CLI_MAJOR_VERSION;
		}
		if (probed && Date.now() - probed.at < VERSION_PROBE_TTL_MS) return probed.major;
		if (!inFlight) {
			const flight = readProbe().then((probe) =>
				probe.ok && probe.major ? probe.major : (probed?.major ?? DEFAULT_CLI_MAJOR_VERSION),
			);
			inFlight = flight;
			void flight.finally(() => {
				if (inFlight === flight) inFlight = undefined;
			});
		}
		return inFlight;
	};

	return {
		kind: "opencode" as AgentKind,

		async detect(): Promise<AgentDetectResult> {
			const probe = await readProbe();
			if (!probe.ok) return { available: false, binary };
			return {
				available: true,
				binary,
				...(probe.output ? { version: probe.output } : {}),
				...(probe.major ? { majorVersion: probe.major } : {}),
			};
		},

		/**
		 * The v1 and v2 `run` commands share `--format json` and `--auto` but differ
		 * everywhere else; both emit the NDJSON event stream kilo inherits, so the
		 * orchestrator extracts text, tool calls, usage, and cost from it for both.
		 *
		 * v1 (opencode.ai/docs/cli, anomalyco/opencode v1.19.6 `cli/cmd/{index,run}.ts`):
		 * `--pure` is a root flag and must precede the subcommand; `--dir` selects the
		 * directory and `--variant` the reasoning effort. `--cwd` and `--timeout` are
		 * not `run` flags.
		 *
		 * v2 (anomalyco/opencode v2.4.0 `packages/cli/src/commands/commands.ts`,
		 * `run/run.ts`, `core/src/model-resolver.ts`, `core/src/variant.ts`): neither
		 * flag exists. `--pure` has no equivalent, the bundle declares no `plugins` so
		 * none load; `run` takes the directory from `PWD` (see `resolveRunIsolation`);
		 * the effort is a `provider/model#variant` suffix that must exist in the model's
		 * `variants` (materialized in `opencode.json` because v2's `Variant.resolve`
		 * generates protocol-specific subsets); `--standalone` keeps a private server
		 * so the run inherits this bundle's environment instead of a shared background
		 * service.
		 */
		buildCommand(task: string, spawnOptions: AgentSpawnOptions): readonly string[] {
			const major =
				options.cliMajorVersion ??
				normalizeOpencodeMajorVersion(spawnOptions.cliMajorVersion) ??
				probed?.major ??
				DEFAULT_CLI_MAJOR_VERSION;
			const args: string[] = [binary];
			if (major === 1) {
				args.push("--pure");
			}
			args.push("run", "--format", "json");
			if (major === 2) {
				args.push("--standalone");
			}

			if (spawnOptions.autoApprove !== false) {
				args.push("--auto");
			}

			if (spawnOptions.model?.modelId) {
				const modelId = buildOpencodeModelId(spawnOptions.model);
				const variant = resolveOpencodeVariant(spawnOptions.model);
				if (major === 2) {
					args.push("--model", variant ? `${modelId}#${variant}` : modelId);
				} else {
					args.push("--model", modelId);
					if (variant) {
						args.push("--variant", variant);
					}
				}
			}

			if (major === 1) {
				args.push("--dir", spawnOptions.workingDir);
			}

			return args;
		},

		async materializeConfig(
			model: ModelSpec,
			workingDir: string,
			materializeOptions?: AgentMaterializeOptions,
		): Promise<AgentMaterializeResult> {
			await mkdir(workingDir, { recursive: true });
			const major =
				options.cliMajorVersion ??
				normalizeOpencodeMajorVersion(materializeOptions?.cliMajorVersion) ??
				(await resolveMajorVersion());

			warnUnsupportedWebSearchFields("opencode", materializeOptions?.webSearch, OPENCODE_WEB_SEARCH_FIELD_SUPPORT);

			const providerConfig = buildOpencodeProviderConfig(model, major);
			const configJson: Record<string, unknown> = {
				$schema: OPENCODE_CONFIG_SCHEMA,
				provider: {
					[model.providerId]: providerConfig,
				},
			};

			const compactionSection = buildOpencodeCompaction(materializeOptions ?? {}, major);
			if (compactionSection) {
				configJson.compaction = compactionSection;
			}

			// Explicit permission rule: `--auto` only auto-approves prompts, while a
			// config deny reliably keeps the hosted-backend websearch tool unreachable.
			// v2 offers the tool unless it is denied, so the rule is written even when
			// no web search is configured.
			const webSearch = materializeOptions?.webSearch;
			const webSearchEnabled = webSearch?.enabled === true;
			const backend = resolveOpencodeSearchBackend(webSearch);
			if (webSearch || major === 2) {
				configJson.permission = {
					...((configJson.permission as Readonly<Record<string, unknown>> | undefined) ?? {}),
					websearch: webSearchEnabled ? "allow" : "deny",
				};
			}
			if (major === 2) {
				// v2-native switches: web search is otherwise available without any
				// activation env, and automations (v2.4) let the agent schedule prompts
				// and shell commands, which a headless review must never do.
				configJson.websearch = webSearchEnabled ? { provider: backend } : false;
				configJson.automations = false;
			}

			// The documented project config location is `opencode.json` in the working
			// directory root (opencode.ai/docs/config, 2026-08); `.opencode/` holds
			// agents/skills/commands but is not a config file location. v1-shaped
			// `provider`/`permission`/`mcp`/`compaction` blocks stay as they are on v2:
			// its config loader normalizes them (`ConfigNormalize.normalize`).
			const configContent = JSON.stringify(configJson, null, 2);
			const configPath = join(workingDir, OPENCODE_CONFIG_FILE);
			await writeFile(configPath, configContent, "utf8");

			const envVars: Record<string, string> = {};
			if (model.apiKeyEnv) {
				envVars[model.apiKeyEnv] = model.apiKey ?? `\${${model.apiKeyEnv}}`;
			}
			// `--dir` and the sandbox cwd both point at workingDir, so the project-level
			// opencode.json is discovered natively. Do not set OPENCODE_CONFIG to this host
			// path: it is not valid inside docker/podman sandboxes and would load the same
			// project file twice even on native runs. (v2 disables project discovery for
			// isolation reasons and receives the file through `resolveRunIsolation`.)
			envVars.OPENCODE_DISABLE_AUTOUPDATE = "true";
			if (major === 1) {
				envVars.OPENCODE_DISABLE_TERMINAL_TITLE = "true";
				envVars.OPENCODE_DISABLE_LSP_DOWNLOAD = "true";
			} else {
				// One-shot v2 runs use an ephemeral XDG_DATA_HOME and may run with
				// `--network none`; keep v2 on its bundled models.dev snapshot and skip
				// background models.dev fetches and filesystem watchers
				// (anomalyco/opencode v2.4.0 `cli/src/server-process.ts`, `core/src/models-dev.ts`).
				envVars.OPENCODE_DISABLE_MODELS_FETCH = "1";
				envVars.OPENCODE_FILEWATCHER_DISABLE = "1";
			}
			if (webSearchEnabled) {
				// Custom-provider sessions only register the v1 websearch tool when one of
				// these activation envs is set; keep it absent for disabled/hermetic runs.
				if (major === 1) {
					envVars[backend === "parallel" ? "OPENCODE_ENABLE_PARALLEL" : "OPENCODE_ENABLE_EXA"] = "1";
					// v1 uses this explicit override when both hosted backends are available;
					// older versions ignore it and still honor the activation flag above.
					envVars.OPENCODE_WEBSEARCH_PROVIDER = backend;
				}
				Object.assign(envVars, buildWebSearchCredentialEnvVars(
					webSearch,
					{ [backend]: OPENCODE_WEB_SEARCH_CREDENTIAL_ENV_NAMES[backend]! },
				));
			}

			return {
				configFiles: new Map([
					[OPENCODE_CONFIG_FILE, configContent],
				]),
				envVars,
				workingDir,
				cliMajorVersion: major,
			};
		},

		/**
		 * v2 `run` changes into `$PWD` before trusting its working directory
		 * (`const root = process.env.PWD ?? process.cwd()`), and a native sandbox
		 * inherits the server's environment, so a stale `PWD` would relocate the
		 * review away from the bundle.
		 *
		 * v2 also discovers config, skills, agents and plugins from `.opencode`,
		 * `.claude`, `.agents` and `opencode.json*` in every ancestor of the working
		 * directory up to the filesystem root (`ConfigDiscovery.discover`), unlike
		 * v1's worktree-bound lookup. Disabling project discovery restores the
		 * bundle boundary; the bundle is then delivered explicitly, and because the
		 * same switch also turns off project `AGENTS.md` lookup
		 * (`InstructionDiscovery`), the instructions are mirrored into the isolated
		 * global config directory v2 still reads.
		 */
		async resolveRunIsolation(
			agentDir: string,
			isolationOptions?: AgentRunIsolationOptions,
		): Promise<AgentRunIsolation> {
			const major = await resolveMajorVersion(isolationOptions?.probeVersion);
			const envVars: Record<string, string> = { PWD: agentDir };
			if (major === 1) {
				return { envVars, cliMajorVersion: major };
			}
			return {
				envVars: {
					...envVars,
					OPENCODE_CONFIG: joinSandboxPath(agentDir, OPENCODE_CONFIG_FILE),
					OPENCODE_CONFIG_PROJECT_DISABLE: "1",
				},
				globalConfigCopies: [
					{ file: AGENTS_MD_FILE, as: `${OPENCODE_GLOBAL_CONFIG_SUBDIR}/${AGENTS_MD_FILE}` },
				],
				cliMajorVersion: major,
			};
		},
	};
}
