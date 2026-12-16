import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { verifyQualitySources } from "./quality-sources.js";

import { isBuiltinSessionCheckpoint } from "@aicr/agents";
import {
  createDefaultLogger,
  createOtelSdk,
  contentHashOf,
  fixMarkdown,
  createReviewEvent,
  loadConfigFile,
  loadConfigDocumentFile,
  loadSystemPromptTemplate,
  prepareReviewPrompt,
  projectEventResolution,
  reviewProviderSchema,
  summarizePreparedReviewPrompt,
  vcsKindForProvider,
  type ReviewProvider,
} from "@aicr/core";
import {
  renderTemplate,
  toTemplateProblem,
  type TemplateContext,
  type TemplateKind,
} from "@aicr/outputs";
import {
  assertV2RuntimePolicy,
  bootstrapServerApp,
  trustedCheckFile,
  feedbackPilot,
  createServerApp,
  closeServerApp,
  createWorkspaceRuntime,
  listBuiltinSessionEntries,
  prepareBuiltinSessionFork,
  runReviewOrchestration,
  serveAsync,
  summarizeReviewOrchestrationForWebhook,
  verifyReviewCandidates,
  type VerificationSample,
} from "@aicr/server";
import {
  compareRoutingHoldout,
  compareQualityPilot,
  qualityFingerprint,
  qualityPatchId,
  parseRoutingHoldoutCaptures,
  problemMatchesExpected,
  routingHoldoutFingerprint,
  runEval,
  validateEvalExample,
  type EvalExample,
  type EvalReviewOutput,
  type EvalValidationIssue,
} from "@aicr/eval";
import { parseUnifiedDiff } from "@aicr/vcs";

import { installFileLogTeeFromEnv } from "./log-file.js";
import { runMigrateCommand } from "./migrate.js";
import { waitForServerShutdown } from "./server-shutdown.js";

const helpText = `AICodeReviewer CLI

Usage:
  aicr <command> [options]

Commands:
  serve    Start the webhook server
  review   Run a code review (prompt preparation or full dry-run)
  session  Inspect or fork a local built-in Pi session
  eval     Run evaluation benchmarks against configured LLM
  replay   Replay a stored review run scaffold
  memory   Inspect or clear workspace memory scaffold
  migrate  Schema ledger: --status (report), --check (gate), --apply
  lint     Validate templates or config scaffold
  doctor   Print environment diagnostics
  help     Show this message

Options:
  --config <path>         Path to config YAML file
  --workspace <id>        Workspace ID
  --repo <ref>            Repository reference (owner/repo)
  --provider <name>       Trigger provider kind from the config schema
  --trigger <name>        Trigger name
  --reason <text>         Review reason
  --source-root <path>    Source root directory
  --base-prompt <path>    Path to base system prompt template
  --changed-file <path>   Changed file (repeatable)
  --base-sha <sha>        Base revision SHA
  --head-sha <sha>        Head revision SHA
  --url <url>             PR / MR / commit URL
  --author-username <u>   Author username
  --author-email <e>      Author email
  --author-display-name <n> Author display name
  --operator-override <kv> Operator override (repeatable)
  --memory-hint <text>    Memory hint passed to the review (repeatable)
  --task-context <text>   Extra task context
  --dry-run               Run review without publishing to output channels
  --session-file <path>  Local Pi JSONL file for session commands or a built-in dry-run
  --session-leaf <id>     File's committed leaf for session inspection or import
  --from-leaf <id>        Earlier committed leaf to fork, defaults to --session-leaf
  --session-output <dir>  Destination directory for a new session fork
  --port <number>         HTTP listen port (serve command, default: 8080)
  --trusted-ci <file>     Read revision-bound specialist checks from a host-owned JSON file (serve only)
  --max-prompt-tokens <n> Maximum prompt token budget
  --run-id <id>           Run ID for replay command
  --scope <scope>         Memory clear scope (false-positives, recurring-issues, etc.)
  --all                   Include full file contents in memory show
  --template <path>       Template file to render and validate (lint command)
  --template-kind <kind>  Template kind: summary or problem (lint command)
  --channel-kind <kind>   Output channel kind for lint sample context
  --eval-dir <path>       Directory containing eval JSON fixtures (eval command)
  --verify-candidates <n> Shadow-check findings after eval (1-100 extra model requests in total)
  --routing-captures <file> Compare recorded routing runs with fixed evaluation fixtures
  --quality-pilot <file> Compare adjudicated A/B/C captures without loading models
  --quality-manifest      List fixture fingerprints for a quality pilot
  --quality-sources <file> Verify local Git revisions for a quality manifest or pilot
  --feedback-holdout <file> List anonymized feedback fingerprints offline
  --feedback-pilot <file> Compare rule, light and strong captures for --feedback-holdout
  --validate-only         Validate eval fixtures without loading config or LLM (eval command)
  --status                Read-only schema ledger report (migrate command)
  --check                 Read-only ledger gate: exit 0 clean, 1 pending, 2 unsafe (migrate command)
  --apply                 Apply pending schema migrations (migrate command)
  --help, -h              Show this message
  --version, -v           Show version
`;

interface Writer {
  write(text: string): void;
}

export interface RunCliOptions {
  readonly cwd?: string;
  readonly stdout?: Writer;
  readonly stderr?: Writer;
  readonly logger?: ReturnType<typeof createDefaultLogger>;
}

function printHelp(output: Writer): void {
  output.write(`${helpText}\n`);
}

function parseOptionalInteger(value: string | undefined, flagName: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new RangeError(`${flagName} must be a positive integer.`);
  }

  return parsed;
}

function parseTemplateKind(value: string | undefined, templatePath?: string): TemplateKind {
  if (value === "summary" || value === "problem") {
    return value;
  }

  if (value !== undefined) {
    throw new RangeError("--template-kind must be summary or problem.");
  }

  const lowerPath = templatePath?.toLowerCase() ?? "";
  return lowerPath.includes(".problem.") ||
    lowerPath.endsWith("problem.hbs")
    ? "problem"
    : "summary";
}

function createSampleTemplateContext(kind: TemplateKind): TemplateContext {
  const problem = toTemplateProblem({
    file: "src/example.ts",
    line: 42,
    endLine: 45,
    severity: "high",
    category: "correctness",
    message: "Sample problem rendered by aicr lint.",
    suggestion: "Return early when the input is invalid.",
    fingerprint: "sample-fingerprint",
  });

  return {
    event: {
      author: "review-author",
      url: "https://example.invalid/owner/repo/pulls/123",
      title: "Sample pull request",
    },
    repo: {
      name: "repo",
      fullName: "owner/repo",
    },
    run: { id: "lint-sample-run" },
    atMentions: "@review-author",
    problems: [problem],
    summary: "Sample summary rendered by aicr lint.",
    ...(kind === "problem" ? { problem } : {}),
  };
}

function formatJsonParseMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkEvalPatch(example: EvalExample, file: string, issues: EvalValidationIssue[]): void {
  // Legacy synthetic fixtures can provide plain text. Unified patches must be internally consistent.
  if (!/^(?:diff --git |--- |@@ )/mu.test(example.diff)) return;
  const { files } = parseUnifiedDiff(example.diff);
  const diffError = (message: string) => issues.push({ path: `${file}:$.diff`, message });
  const changed = new Set(example.changedFiles);
  let hunks = 0;
  for (const entry of files) {
    const target = entry.newPath ?? entry.oldPath;
    if (!target || !changed.has(target)) diffError(`file missing from changedFiles: ${target ?? "(unknown)"}`);
    for (const hunk of entry.hunks) {
      hunks++;
      if (hunk.lines.filter(line => line.oldLine !== undefined).length !== hunk.oldLines ||
          hunk.lines.filter(line => line.newLine !== undefined).length !== hunk.newLines) {
        diffError(`incorrect hunk lengths in ${target} at -${hunk.oldStart} +${hunk.newStart}`);
      }
    }
  }
  if (!files.length || hunks !== (example.diff.match(/^@@ /gmu)?.length ?? 0)) diffError("malformed unified patch");
  for (const [index, problem] of (example.expectedProblems ?? []).entries()) {
    const valid = files.some(entry => {
      const base = entry.status === "deleted";
      if ((base ? entry.oldPath : entry.newPath) !== problem.file) return false;
      return entry.hunks.some(hunk => {
        const start = base ? hunk.oldStart : hunk.newStart;
        const count = base ? hunk.oldLines : hunk.newLines;
        return start <= problem.line && (problem.lineEnd ?? problem.line) < start + count;
      });
    });
    if (!valid) issues.push({ path: `${file}:$.expectedProblems[${index}].line`, message: "range outside the patch" });
  }
}

function loadEvalFixtures(
  evalDir: string,
  exampleFiles: readonly string[],
): { examples: EvalExample[]; issues: EvalValidationIssue[] } {
  const examples: EvalExample[] = [];
  const issues: EvalValidationIssue[] = [];

  for (const file of exampleFiles) {
    const fixturePath = resolve(evalDir, file);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(fixturePath, "utf8"));
    } catch (error) {
      issues.push({ path: file, message: `invalid JSON: ${formatJsonParseMessage(error)}` });
      continue;
    }

    const validation = validateEvalExample(raw, { sourceName: file });
    if (!validation.valid) {
      issues.push(...validation.issues);
      continue;
    }

    checkEvalPatch(raw as EvalExample, file, issues);
    examples.push(raw as EvalExample);
  }

  return { examples, issues };
}

function writeEvalValidationFailure(stderr: Writer, issues: readonly EvalValidationIssue[]): void {
  stderr.write("aicr eval: fixture validation failed\n");
  for (const issue of issues) {
    stderr.write(`- ${issue.path}: ${issue.message}\n`);
  }
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  installFileLogTeeFromEnv();
  const logger = options.logger ?? createDefaultLogger({ serviceName: "aicr-cli" });

  const parsedArgs = (() => {
    try {
      return parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          config: { type: "string" },
          help: { type: "boolean", short: "h" },
          version: { type: "boolean", short: "v" },
          workspace: { type: "string" },
          repo: { type: "string" },
          provider: { type: "string" },
          trigger: { type: "string" },
          reason: { type: "string" },
          "source-root": { type: "string" },
          "base-prompt": { type: "string" },
          "changed-file": { type: "string", multiple: true },
          "operator-override": { type: "string", multiple: true },
          "memory-hint": { type: "string", multiple: true },
          "task-context": { type: "string" },
          "base-sha": { type: "string" },
          "head-sha": { type: "string" },
          url: { type: "string" },
          "author-username": { type: "string" },
          "author-email": { type: "string" },
          "author-display-name": { type: "string" },
          "max-prompt-tokens": { type: "string" },
          "dry-run": { type: "boolean" },
          "session-file": { type: "string" },
          "session-leaf": { type: "string" },
          "from-leaf": { type: "string" },
          "session-output": { type: "string" },
          port: { type: "string" },
          "trusted-ci": { type: "string" },
          "run-id": { type: "string" },
          scope: { type: "string" },
          all: { type: "boolean" },
          template: { type: "string" },
          "template-kind": { type: "string" },
          "channel-kind": { type: "string" },
          "eval-dir": { type: "string" },
          "verify-candidates": { type: "string" },
          "routing-captures": { type: "string" },
          "quality-pilot": { type: "string" },
          "quality-manifest": { type: "boolean" },
          "quality-sources": { type: "string" },
          "feedback-holdout": { type: "string" },
          "feedback-pilot": { type: "string" },
          "validate-only": { type: "boolean" },
          status: { type: "boolean" },
          check: { type: "boolean" },
          apply: { type: "boolean" },
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr.write(`aicr failed to parse arguments: ${message}\n`);
      return undefined;
    }
  })();

  if (!parsedArgs) {
    return 1;
  }

  const { positionals, values } = parsedArgs;

  if (values.version) {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    stdout.write(version + "\n");
    return 0;
  }

  const command = positionals[0];

  if (values.help || command === undefined || command === "help") {
    printHelp(stdout);
    return 0;
  }

  const verifyLimit = values["verify-candidates"];
  const trustedCi = values["trusted-ci"];
  if (trustedCi !== undefined && (command !== "serve" || !trustedCi.trim())) {
    stderr.write("--trusted-ci requires serve and a host-owned file path.\n");
    return 1;
  }
  const pilot = values["quality-pilot"];
  const manifest = values["quality-manifest"];
  const sourceFile = values["quality-sources"];
  const feedbackFile = values["feedback-holdout"];
  const feedbackResults = values["feedback-pilot"];
  if (feedbackFile !== undefined || feedbackResults !== undefined) {
    if (command !== "eval" || !feedbackFile?.trim() || (feedbackResults !== undefined && !feedbackResults.trim()) ||
        sourceFile !== undefined || pilot !== undefined || manifest || verifyLimit !== undefined ||
        values["routing-captures"] !== undefined || values["eval-dir"] !== undefined || values["validate-only"]) {
      stderr.write("Use eval --feedback-holdout <file> with optional --feedback-pilot <file> only.\n");
      return 1;
    }
    try {
      const read = (file: string) => {
        const path = resolve(cwd, file);
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new TypeError("Invalid feedback capture.");
        return readFileSync(path, "utf8");
      };
      stdout.write(JSON.stringify(feedbackPilot(read(feedbackFile), feedbackResults ? read(feedbackResults) : undefined), null, 2) + "\n");
      return 0;
    } catch {
      stderr.write("Invalid feedback pilot. Check input files, sample fingerprints, eligibility and captures.\n");
      return 1;
    }
  }
  if (sourceFile !== undefined && (!sourceFile.trim() || (!pilot && !manifest))) {
    stderr.write("--quality-sources requires --quality-manifest or --quality-pilot.\n");
    return 1;
  }
  if ((pilot !== undefined || manifest) && (command !== "eval" || verifyLimit !== undefined ||
      values["routing-captures"] !== undefined || (pilot !== undefined && (manifest || !pilot.trim())))) {
    stderr.write("Use a single offline quality option with eval.\n");
    return 1;
  }
  if (verifyLimit !== undefined && (command !== "eval" || !/^(?:[1-9]\d?|100)$/u.test(verifyLimit) ||
      values["validate-only"] || values["routing-captures"] !== undefined)) {
    stderr.write("--verify-candidates requires eval and a limit of 1-100 without --validate-only or --routing-captures.\n");
    return 1;
  }

  if (command === "doctor") {
    stdout.write(
      `${JSON.stringify(
        {
          cwd,
          node: process.version,
          config: values.config ?? null,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  if (command === "serve") {
    try {
      const configPath = values.config
        ? resolve(cwd, values.config)
        : resolve(cwd, "config.yaml");
      // Full-document load (P4): the runtime config manager needs the raw
      // (legacy-converted) file document and its digest for dynamic-config
      // source merging and immutable snapshot identity.
      const loaded = await loadConfigDocumentFile(configPath);
      const config = loaded.config;
      const basePromptPath = resolve(cwd, values["base-prompt"] ?? "prompts/system/code-reviewer.system.md");
      const baseSystemPrompt = await loadSystemPromptTemplate(basePromptPath);
      const port = parseOptionalInteger(values.port, "--port") ?? config.server.port ?? 8080;

      let otelSdk: ReturnType<typeof createOtelSdk> | undefined;
      if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
        otelSdk = createOtelSdk({ serviceName: "aicr", enableOtelDiagnostics: true });
        otelSdk.start();
      }

      const serverOptions = await bootstrapServerApp({
        config,
        baseSystemPrompt,
        baseDir: cwd,
        requireV2: true,
        maintainImprovementExports: true,
        ...(trustedCi ? { trustedReviewChecks: trustedCheckFile(resolve(cwd, trustedCi)) } : {}),
        configDocument: { document: loaded.document, digest: loaded.digest },
      });
      const app = createServerApp(serverOptions);

      const proxyConfig = config.server.trust_proxy !== false
        ? {
            trustProxy: config.server.trust_proxy,
            ...(config.server.base_url ? { baseUrl: config.server.base_url } : {}),
            ...(config.server.path_prefix ? { pathPrefix: config.server.path_prefix } : {}),
          }
        : undefined;

      const server = await serveAsync(app, {
        port,
        hostname: config.server.hostname,
        ...(proxyConfig ? { proxy: proxyConfig } : {}),
      });
      logger.info({ port }, "AICR server started");
      stdout.write(`AICR server listening on port ${port}\n`);

      // IM long-connection clients run alongside the HTTP surface; a
      // startup failure disables the mode without taking the server down.
      let imLongConnections: Awaited<ReturnType<NonNullable<typeof serverOptions.startImLongConnections>>> | undefined;
      try {
        imLongConnections = await serverOptions.startImLongConnections?.();
      } catch (error) {
        logger.warn({ error: String(error) }, "IM long-connection startup failed");
      }

      return waitForServerShutdown({
        server,
        beginDrain: () => serverOptions.beginDrain?.() ?? Promise.resolve(),
        close: async () => {
          imLongConnections?.dispose();
          await closeServerApp(serverOptions);
          await otelSdk?.shutdown();
        },
        stdout,
        stderr,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr.write(`aicr serve failed: ${message}\n`);
      return 1;
    }
  }

  const sessionSource = (file?: string, leafId?: string) => {
    if (!file) throw new TypeError("Specify a local Pi JSONL path with --session-file.");
    const path = resolve(cwd, file);
    const checkpoint = { file: basename(path), leafId };
    if (!isBuiltinSessionCheckpoint(checkpoint)) throw new TypeError("Specify a valid --session-leaf and Pi session filename.");
    return { sourceDir: dirname(path), checkpoint, leafId: values["from-leaf"] ?? checkpoint.leafId };
  };

  if (command === "session") {
    try {
      const action = positionals[1];
      const source = sessionSource(values["session-file"], values["session-leaf"]);
      if (action === "tree") {
        stdout.write(`${JSON.stringify(await listBuiltinSessionEntries(source.sourceDir, source.checkpoint), null, 2)}\n`);
        return 0;
      }
      const { workspace, repo, "head-sha": revision, "session-output": destination } = values;
      if (action !== "fork" || !workspace || !repo || !revision || !destination) {
        throw new TypeError("Use session tree or session fork. A fork requires --workspace, --repo, --head-sha and --session-output.");
      }
      const root = resolve(cwd, destination);
      const fork = await prepareBuiltinSessionFork({ ...source, targetDirectory: root, targetCwd: root,
        authorize: async () => {}, scope: { workspaceId: workspace, repoRef: repo, revision } });
      stdout.write(`${JSON.stringify({ sessionFile: resolve(root, fork.file), sessionLeaf: fork.leafId }, null, 2)}\n`);
      return 0;
    } catch (error) {
      stderr.write(`aicr session failed: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }

  if (command === "review") {
    if (!values.repo) {
      stderr.write('aicr review requires --repo.\n');
      return 1;
    }

    try {
      const wantsImport = values["session-file"] !== undefined || values["session-leaf"] !== undefined || values["from-leaf"] !== undefined;
      if (wantsImport && (!values["dry-run"] || !values.workspace || !values["head-sha"])) {
        throw new TypeError("A Pi session import requires --dry-run, --workspace and --head-sha.");
      }
      const builtinSessionImport = wantsImport ? sessionSource(values["session-file"], values["session-leaf"]) : undefined;
      const sourceRoot = resolve(cwd, values["source-root"] ?? ".");
      const basePromptPath = resolve(cwd, values["base-prompt"] ?? "prompts/system/code-reviewer.system.md");
      const maxPromptTokens = parseOptionalInteger(values["max-prompt-tokens"], "--max-prompt-tokens");
      const baseSystemPrompt = await loadSystemPromptTemplate(basePromptPath);
      const provider = values.provider ?? "manual";
      const validProviders = reviewProviderSchema.options;
      const parsedProvider = reviewProviderSchema.safeParse(provider);
      if (!parsedProvider.success) {
        stderr.write(`aicr review: invalid provider "${provider}". Must be one of: ${validProviders.join(", ")}.\n`);
        return 1;
      }
      const reviewProvider: ReviewProvider = parsedProvider.data;
      let reviewEvent = createReviewEvent({
        triggerName: values.trigger ?? "manual-cli",
        provider: reviewProvider,
        workspaceId: values.workspace ?? "manual-workspace",
        targetKind: "manual",
        repoRef: values.repo,
        reason: values.reason ?? "manual:review",
        author: {
          ...(values["author-username"] ? { username: values["author-username"] } : {}),
          ...(values["author-email"] ? { email: values["author-email"] } : {}),
          ...(values["author-display-name"]
            ? { displayName: values["author-display-name"] }
            : {}),
        },
        ...(values["base-sha"] ? { baseSha: values["base-sha"] } : {}),
        ...(values["head-sha"] ? { headSha: values["head-sha"] } : {}),
        ...(values.url ? { url: values.url } : {}),
        ...(values["changed-file"]?.length ? { changedFiles: values["changed-file"] } : {}),
      });

      if (values["dry-run"]) {
        const configPath = values.config
          ? resolve(cwd, values.config)
          : resolve(cwd, "config.yaml");
        let loaded;
        try {
          loaded = await loadConfigDocumentFile(configPath);
        } catch {
          stderr.write(`aicr review --dry-run requires a valid config file at ${configPath}\n`);
          return 1;
        }
        const { config } = loaded;

        // Manual explicit-route admission (W08/W09): when the named trigger
        // is configured, the operator's --workspace is validated against the
        // trigger's match rules for this source; a valid request never
        // widens the trigger's permitted scope. Triggers absent from the
        // config keep the legacy direct-workspace behavior.
        const triggerName = reviewEvent.triggerName;
        if (config.triggers.some((entry) => entry.name === triggerName)) {
          const runtime = createWorkspaceRuntime(config, cwd);
          const resolution = runtime.resolveForSource(
            triggerName,
            {
              vcs: vcsKindForProvider(reviewProvider) ?? reviewProvider,
              repo_ref: reviewEvent.repoRef,
              branch: reviewEvent.branch ?? null,
              ref: reviewEvent.headSha ?? null,
            },
            {
              manual: {
                request_id: null,
                requested_workspace: values.workspace ?? null,
                requested_by: null,
              },
            },
            values.workspace !== undefined ? { workspaceId: values.workspace } : undefined,
          );
          if (resolution.kind === "route_denied") {
            stderr.write(
              `aicr review: workspace "${resolution.definitionId}" is not permitted for trigger "${triggerName}" (${resolution.reason}).\n`,
            );
            return 1;
          }
          if (resolution.kind === "no_match") {
            stderr.write(
              `aicr review: source "${reviewEvent.repoRef}" matches no workspace rule for trigger "${triggerName}".\n`,
            );
            return 1;
          }
          if (resolution.kind === "ambiguous") {
            stderr.write(
              `aicr review: source "${reviewEvent.repoRef}" matches several workspaces (${resolution.definitionIds.join(", ")}); pass --workspace to select one.\n`,
            );
            return 1;
          }
          if (resolution.kind === "match" || resolution.kind === "legacy_binding") {
            reviewEvent = createReviewEvent({
              ...reviewEvent,
              workspaceId: resolution.definitionId,
              resolution: projectEventResolution(resolution),
            });
          }
        }

        const serverOptions = await bootstrapServerApp({
          config,
          baseSystemPrompt,
          baseDir: cwd,
          workspaceId: reviewEvent.workspaceId,
          requireV2: true,
          configDocument: { document: loaded.document, digest: loaded.digest },
        });
        try {
          const orchestration = serverOptions.reviewOrchestration;
          if (!orchestration) {
            stderr.write("aicr review --dry-run: failed to initialize review orchestration.\n");
            return 1;
          }

          const { runtimeDirsResolver, postRunCallback: _postRunCallback, onExecutionStart: _onExecutionStart, liveRuns: _liveRuns, ...runtimeOrchestration } = orchestration;
          const result = await runReviewOrchestration(
            {
              reviewEvent,
              payload: null,
              provider: reviewProvider,
              eventName: "manual",
              runId: randomUUID(),
              persistReviewLifecycle: true,
            },
            {
              ...runtimeOrchestration,
              sourceRootResolver: () => sourceRoot,
              ...(reviewEvent.resolution?.kind === "match" && runtimeDirsResolver ? { runtimeDirsResolver } : {}),
              dryRun: true,
              ...(builtinSessionImport ? { builtinSessionImport } : {}),
              ...(maxPromptTokens !== undefined ? { maxPromptTokens } : {}),
              ...(values["operator-override"]?.length
                ? { operatorOverrides: values["operator-override"] }
                : {}),
              ...(values["memory-hint"]?.length
                ? { memoryHints: values["memory-hint"] }
                : {}),
            },
          );
          const taskId = result.orchestrationTaskId;
          const improvement = taskId && await serverOptions.reviewDagPreview?.({ taskId, workspaceId: reviewEvent.workspaceId });

          stdout.write(
            `${JSON.stringify(
              {
                reviewEvent,
                reviewRun: summarizeReviewOrchestrationForWebhook(result),
                problems: result.outputState.problems,
                summaries: result.outputState.summaries,
                ...(taskId ? { orchestration_task_id: taskId } : {}),
                ...(improvement ? { improvement_loop: improvement } : {}),
                ...(result.outputState.skipReason
                  ? { skipReason: result.outputState.skipReason }
                  : {}),
              },
              null,
              2,
            )}\n`,
          );
          return 0;
        } finally {
          await closeServerApp(serverOptions);
        }
      }

      const prepared = await prepareReviewPrompt({
        reviewEvent,
        sourceRoot,
        baseSystemPrompt,
        ...(values["changed-file"] ? { changedPaths: values["changed-file"] } : {}),
        ...(values["operator-override"] ? { operatorOverrides: values["operator-override"] } : {}),
        ...(values["memory-hint"] ? { memoryHints: values["memory-hint"] } : {}),
        ...(maxPromptTokens !== undefined ? { maxPromptTokens } : {}),
        ...(values["task-context"] ? { taskContext: values["task-context"] } : {}),
      });
      stdout.write(
        `${JSON.stringify(
          {
            reviewEvent,
            reviewPreparation: summarizePreparedReviewPrompt(prepared),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr.write(`aicr review failed: ${message}\n`);
      return 1;
    }
  }

  if (command === "replay") {
    const runId = values["run-id"];
    if (!runId) {
      stderr.write("aicr replay requires --run-id.\n");
      return 1;
    }

    const sourceRoot = resolve(cwd, values["source-root"] ?? ".");
    const workspaceId = values.workspace ?? "default";
    const runDir = resolve(sourceRoot, "runs", runId);
    const wsRunDir = resolve(sourceRoot, "workspaces", workspaceId, "runs", runId);

    const effectiveDir = existsSync(runDir) ? runDir
      : existsSync(wsRunDir) ? wsRunDir
      : undefined;

    if (!effectiveDir) {
      stderr.write(`aicr replay: run directory not found at ${runDir} or ${wsRunDir}.\n`);
      stderr.write("Run persistence is available after a review completes with run archiving enabled.\n");
      return 1;
    }

    const eventPath = resolve(effectiveDir, "event.json");
    const problemsPath = resolve(effectiveDir, "problems.json");
    const promptPath = resolve(effectiveDir, "prompt.md");

    const result: Record<string, unknown> = { runId };
    if (existsSync(eventPath)) {
      try {
        result.event = JSON.parse(readFileSync(eventPath, "utf8"));
      } catch {
        result.event = null;
      }
    }
    if (existsSync(problemsPath)) {
      try {
        result.problems = JSON.parse(readFileSync(problemsPath, "utf8"));
      } catch {
        result.problems = null;
      }
    }
    if (existsSync(promptPath)) {
      result.prompt = readFileSync(promptPath, "utf8");
    }
    try {
      const entries = readdirSync(effectiveDir);
      result.availableFiles = entries;
    } catch {
      result.availableFiles = [];
    }

    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  if (command === "memory") {
    const subcommand = positionals[1] ?? "show";
    const workspaceId = values.workspace ?? "default";
    const sourceRoot = resolve(cwd, values["source-root"] ?? ".");
    const memoryDir = resolve(sourceRoot, "workspaces", workspaceId, "memory");
    const indexPath = resolve(memoryDir, "INDEX.json");

    if (subcommand === "clear") {
      const scope = values.scope;
      if (scope && !["false-positives", "recurring-issues", "hot-paths", "repo-conventions", "all"].includes(scope)) {
        stderr.write(`aicr memory clear: invalid --scope "${scope}". Valid scopes: false-positives, recurring-issues, hot-paths, repo-conventions, all\n`);
        return 1;
      }

      if (!existsSync(memoryDir)) {
        stdout.write(`${JSON.stringify({
          workspaceId,
          action: "clear",
          scope: scope ?? "all",
          cleared: true,
          message: "Memory directory does not exist; nothing to clear.",
        }, null, 2)}\n`);
        return 0;
      }

      stdout.write(`${JSON.stringify({
        workspaceId,
        action: "clear",
        scope: scope ?? "all",
        cleared: true,
      }, null, 2)}\n`);
      return 0;
    }

    if (subcommand !== "show") {
      stderr.write(`aicr memory: unknown subcommand "${subcommand}". Supported: show, clear.\n`);
      return 1;
    }

    if (!existsSync(indexPath)) {
      stdout.write(`${JSON.stringify({
        workspaceId,
        entries: [],
        message: "No memory index found. Memory is created after the first review run completes.",
      }, null, 2)}\n`);
      return 0;
    }

    try {
      const indexJson = JSON.parse(readFileSync(indexPath, "utf8"));
      const entries = indexJson.entries ?? [];

      if (!values.all) {
        stdout.write(`${JSON.stringify({
          workspaceId,
          entries,
          entryCount: entries.length,
        }, null, 2)}\n`);
        return 0;
      }

      const memoryFiles: Record<string, string> = {};
      for (const entry of entries) {
        const filePath = resolve(memoryDir, `runs/${entry.id}.md`);
        if (existsSync(filePath)) {
          memoryFiles[entry.id] = readFileSync(filePath, "utf8");
        }
      }

      stdout.write(`${JSON.stringify({
        workspaceId,
        entries,
        entryCount: entries.length,
        ...(Object.keys(memoryFiles).length > 0 ? { files: memoryFiles } : {}),
      }, null, 2)}\n`);
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr.write(`aicr memory show failed: ${message}\n`);
      return 1;
    }
  }

  if (command === "migrate") {
    const modes = [values.status, values.check, values.apply].filter(Boolean).length;
    if (modes !== 1) {
      stderr.write("aicr migrate requires exactly one of --status, --check, or --apply.\n");
      return 2;
    }
    const mode = values.status ? "status" : values.check ? "check" : "apply";
    try {
      return await runMigrateCommand({
        cwd,
        configPath: values.config,
        mode,
        stdout,
        stderr,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr.write(`aicr migrate failed: ${message}\n`);
      return 2;
    }
  }

  if (command === "lint") {
    try {
      const checks: Array<Record<string, unknown>> = [];

      const defaultConfigPath = resolve(cwd, "config.yaml");
      const configPath = values.config
        ? resolve(cwd, values.config)
        : existsSync(defaultConfigPath)
          ? defaultConfigPath
          : undefined;

      if (configPath) {
        const config = await loadConfigFile(configPath);
        assertV2RuntimePolicy(config);
        checks.push({
          kind: "config",
          path: configPath,
          ok: true,
          triggers: config.triggers.length,
          outputChannels: config.outputs.channels.length,
          workspaces: Object.keys(config.workspaces.instances).length,
        });
      }

      if (values.template) {
        const templatePath = resolve(cwd, values.template);
        const templateKind = parseTemplateKind(values["template-kind"], values.template);
        const source = readFileSync(templatePath, "utf8");
        const rendered = renderTemplate(
          source,
          createSampleTemplateContext(templateKind),
          `cli-lint:${templatePath}:${templateKind}`,
        );
        const markdown = fixMarkdown(rendered);
        checks.push({
          kind: "template",
          path: templatePath,
          templateKind,
          channelKind: values["channel-kind"] ?? "custom_summary",
          ok: true,
          renderedBytes: Buffer.byteLength(rendered, "utf8"),
          markdownChanged: markdown.changed,
          warningCount: markdown.warnings.length,
          warnings: markdown.warnings,
          fixableViolationCount: markdown.violations.length,
        });
      }

      if (checks.length === 0) {
        stderr.write("aicr lint requires --config, --template, or a config.yaml in the current directory.\n");
        return 1;
      }

      stdout.write(`${JSON.stringify({ ok: true, checks }, null, 2)}\n`);
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr.write(`aicr lint failed: ${message}\n`);
      return 1;
    }
  }

  if (command === "eval") {
    try {
      const evalDir = values["eval-dir"]
        ? resolve(cwd, values["eval-dir"])
        : resolve(cwd, "eval");
      if (!existsSync(evalDir)) {
        stderr.write(`aicr eval: directory not found at ${evalDir}\n`);
        return 1;
      }

      const exampleFiles = readdirSync(evalDir).filter((f) => f.endsWith(".json")).sort();
      if (exampleFiles.length === 0) {
        stderr.write(`aicr eval: no .json example files found in ${evalDir}\n`);
        return 1;
      }

      const fixtureLoad = loadEvalFixtures(evalDir, exampleFiles);
      if (fixtureLoad.issues.length > 0) {
        writeEvalValidationFailure(stderr, fixtureLoad.issues);
        return 1;
      }

      const sources = sourceFile ? verifyQualitySources(resolve(cwd, sourceFile), fixtureLoad.examples) : undefined;
      if (manifest) {
        stdout.write(JSON.stringify(fixtureLoad.examples.map(example =>
          ({ exampleId: example.id, fingerprint: qualityFingerprint(example, sources?.get(example.id)), patch: qualityPatchId(example),
            ...(sources ? { source: sources.get(example.id)!.digest } : {}) })), null, 2) + "\n");
        return 0;
      }
      if (pilot) {
        const path = resolve(cwd, pilot);
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new TypeError("Quality pilot must be a JSON file up to 8 MiB.");
        let captures: unknown;
        try { captures = JSON.parse(readFileSync(path, "utf8")); }
        catch { throw new TypeError("Quality pilot contains invalid JSON."); }
        const report = compareQualityPilot(fixtureLoad.examples, captures, sources);
        stdout.write(JSON.stringify(values["validate-only"] ? { ok: true, fixtureCount: report.samples,
          version: report.version } : report, null, 2) + "\n");
        return 0;
      }
      if (values["routing-captures"]) {
        const path = resolve(cwd, values["routing-captures"]);
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new TypeError("Routing captures must be a JSON file up to 8 MiB.");
        let capture: unknown;
        try { capture = JSON.parse(readFileSync(path, "utf8")); }
        catch { throw new TypeError("Routing captures contain invalid JSON."); }
        const { rubricVersion, results } = parseRoutingHoldoutCaptures(capture);
        const fixtures = fixtureLoad.examples.map(example => {
          if (!example.routing) throw new TypeError("Routing fixtures must specify a predetermined routing expectation.");
          return { example, ...example.routing, sourceFingerprint: routingHoldoutFingerprint(example) };
        });
        const report = compareRoutingHoldout({ rubricVersion, fixtures, results, matchesProblem: problemMatchesExpected });
        stdout.write(JSON.stringify(values["validate-only"] ? { ok: true, fixtureCount: fixtures.length, rubricVersion } : report, null, 2) + "\n");
        return 0;
      }

      if (values["validate-only"]) {
        stdout.write(`${JSON.stringify({
          ok: true,
          evalDir,
          fixtureCount: fixtureLoad.examples.length,
          fixtures: fixtureLoad.examples.map((example) => example.id),
        }, null, 2)}\n`);
        return 0;
      }

      const configPath = values.config
        ? resolve(cwd, values.config)
        : resolve(cwd, "config.yaml");
      if (!existsSync(configPath)) {
        stderr.write(`aicr eval: config file not found at ${configPath}\n`);
        return 1;
      }

      const loaded = await loadConfigDocumentFile(configPath);
      const basePromptPath = resolve(cwd, values["base-prompt"] ?? "prompts/system/code-reviewer.system.md");
      const baseSystemPrompt = await loadSystemPromptTemplate(basePromptPath);
      const serverOptions = await bootstrapServerApp({
        config: loaded.config,
        baseSystemPrompt,
        baseDir: cwd,
        requireV2: true,
        configDocument: { document: loaded.document, digest: loaded.digest },
      });
      try {
        const orchestration = serverOptions.reviewOrchestration;
        if (!orchestration) {
          stderr.write("aicr eval: failed to initialize review orchestration.\n");
          return 1;
        }
        const { runtimeDirsResolver: _runtimeDirs, reviewPolicyResolver: _reviewPolicy, ...evalOrchestration } = orchestration;

        const examples = fixtureLoad.examples;
        const samples: VerificationSample[] = [];
        const originals = new Map<EvalExample, { index: number; output: EvalReviewOutput }>();

        const reviewFn = async (example: EvalExample): Promise<EvalReviewOutput> => {
          const revision = contentHashOf([example.id, example.diff]);
          const reviewEvent = createReviewEvent({
            triggerName: "eval",
            provider: "gitea",
            workspaceId: "eval",
            targetKind: "manual",
            repoRef: "eval/repo",
            reason: `eval:${example.id}`,
            headSha: revision,
            changedFiles: [...example.changedFiles],
            author: {},
          });

          const vcs: typeof orchestration.vcs = {
            kind: "git",
            async listChanges() { return { headRevision: revision, files: [...example.changedFiles] }; },
            async fetchScoped(range, workspace) {
              return { workspaceId: workspace.id, rootDir: workspace.sourceDir, fetchedFiles: [...range.files] };
            },
            async fetchExtraContext() { throw new Error("The evaluation fixture includes only the supplied diff."); },
            async diff() { return parseUnifiedDiff(example.diff); },
          };
          const result = await runReviewOrchestration(
            {
              runId: randomUUID(),
              persistReviewLifecycle: true,
              reviewEvent,
              payload: null,
              provider: "gitea",
              eventName: "eval",
            },
            {
              ...evalOrchestration,
              sourceRootResolver: () => evalDir,
              vcs,
              vcsFactory: () => vcs,
              async optionsResolver(context) {
                const { runtimeDirsResolver: _resolvedDirs, reviewPolicyResolver: _resolvedPolicy, ...resolved } =
                  await orchestration.optionsResolver?.(context) ?? {};
                return { ...resolved, sourceRootResolver: () => evalDir, vcs, vcsFactory: () => vcs };
              },
              dryRun: true,
              taskContextBuilder: () => example.diff,
            },
          );

          const output: EvalReviewOutput = {
            problems: result.outputState.problems.map((p) => ({
              file: p.file,
              line: p.line,
              severity: p.severity,
              category: p.category,
              message: p.message,
            })),
            ...(result.outputState.skipReason ? { skipReason: result.outputState.skipReason } : {}),
            ...(result.outputState.summaries[0]?.markdown ? { summary: result.outputState.summaries[0].markdown } : {}),
          };
          if (verifyLimit) {
            originals.set(example, { index: samples.length, output });
            samples.push({ diff: example.diff, revision, problems: result.outputState.problems });
          }
          return output;
        };

        const summary = await runEval({ examples, reviewFn });
        let verification;
        if (verifyLimit) {
          try {
            const route = orchestration.modelOptionsResolver?.("eval") ?? orchestration;
            const shadow = await verifyReviewCandidates(samples, route, Number(verifyLimit));
            const excluded = new Set(shadow.results
              .filter(row => ["refuted", "pre_existing", "duplicate"].includes(row.verdict))
              .map(row => `${row.sample}:${row.candidate}`));
            const simulated = await runEval({ examples, reviewFn: async example => {
              const { index, output } = originals.get(example)!;
              return { ...output, problems: output.problems.filter((_, i) => !excluded.has(`${index}:${i}`)) };
            } });
            const lostMatches = simulated.results.flatMap((row, sample) => {
              const count = row.missingProblems.length - summary.results[sample]!.missingProblems.length;
              return count > 0 ? [{ sample, count }] : [];
            });
            verification = { ...shadow, simulatedQuality: simulated.quality, lostMatches };
          } catch {
            verification = { error: "verification_unavailable" };
          }
        }
        stdout.write(`${JSON.stringify({ ...summary, verification }, null, 2)}\n`);
        return summary.failed > 0 ? 1 : 0;
      } finally {
        await closeServerApp(serverOptions);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr.write(`aicr eval failed: ${message}\n`);
      return 1;
    }
  }

  logger.info({ command }, "CLI command scaffolded but not implemented yet");
  stdout.write(`Command "${command}" is scaffolded but not implemented yet.\n`);
  return 0;
}
