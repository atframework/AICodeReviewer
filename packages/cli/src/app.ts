import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  compareQualityPilot,
  compareRoutingHoldout,
  parseRoutingHoldoutCaptures,
  problemMatchesExpected,
  qualityFingerprint,
  qualityPatchId,
  routingHoldoutFingerprint,
  validateEvalExample,
  type EvalExample,
  type EvalValidationIssue,
} from "@aicr/eval";
import { hashApiToken, hashPassword } from "@aicr/plugin-auth-local";
import { readPluginArtifact } from "@aicr/plugin-host";
import {
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import { renderSafeSinglePass } from "@aicr/plugin-sdk/resources";
import { createFilesystemBlobStore, exportRollbackObjects } from "@aicr/plugin-storage-filesystem";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { estimatePromptTokenCount } from "@aicr/review";
import {
  loadPluginPlatformConfig,
  scrubDiff,
  TimelineStore,
} from "@aicr/runtime";
import { createPluginPlatformServer } from "@aicr/server";

import { installFileLogTeeFromEnv } from "./log-file.js";
import { waitForServerShutdown } from "./server-shutdown.js";

const helpText = `AICodeReviewer CLI (Plugin Platform)

Usage:
  aicr <command> [options]

Commands:
  serve          Start the plugin-platform HTTP host and admin control plane
  review         Run a local repository diff inspection or dry-run review
  eval           Validate eval fixtures or compare offline routing/quality captures
  lint           Validate plugin-platform YAML config or template syntax
  inspect-plugin  Print the manifest and content digest of an unpacked plugin
  doctor         Print runtime, tool, and configuration diagnostics
  import-legacy  Offline archive preview and selective import from legacy exports
  export-blobs   Prepare encrypted objects for v1.2.9 offline (--data-dir, preview unless --apply)
  migrate        Inspect or initialize the platform-v1 storage schema
  replay         Inspect a stored review execution timeline from local storage
  memory         Inspect LLM Wiki knowledge records for a workspace
  session        Inspect a local Pi JSONL session file
  help           Show this message

Options:
  --config <path>          Path to plugin-platform YAML config file
  --data-dir <path>        Platform state and blob storage directory
  --host <address>         HTTP bind host for serve (default: 127.0.0.1)
  --port <number>          HTTP listen port for serve (default: 8080)
  --model-base-url <url>   OpenAI-compatible model endpoint URL for serve
  --admin-token <token>    Admin API bearer token (or AICR_PLATFORM_ADMIN_TOKEN)
  --api-token <token>      Machine API bearer token (or AICR_PLATFORM_API_TOKEN)
  --workspace <id>         Workspace ID (default: default)
  --source-root <path>     Local repository root for review command
  --base-sha <sha>         Base revision SHA for review command
  --head-sha <sha>         Head revision SHA for review command
  --dry-run                Execute review inspection without external delivery
  --eval-dir <path>        Directory containing eval JSON fixtures (default: eval)
  --validate-only          Validate eval JSON fixtures without invoking models
  --quality-pilot <file>   Compare adjudicated quality pilot captures offline
  --quality-manifest       List fixture fingerprints for a quality pilot
  --routing-captures <f>   Compare recorded routing captures with eval fixtures
  --template <path>        Template file to validate with safe single-pass rendering
  --archive <path>         Legacy archive directory for import-legacy
  --list                   List imported knowledge and read-only history
  --cursor <key>           Continue import-legacy --list from the previous next key
  --preview                Preview an offline import or blob export without writing
  --status                 Report current platform schema ledger status
  --check                  Verify schema readiness and fail if uninitialized
  --apply                  Apply schema initialization, selective import or blob export
  --run-id <id>            Run ID for replay command
  --session-file <path>    Local Pi JSONL session file path for session command
  --json                   Output structured JSON
  --help, -h               Show this message
`;

export interface CliIo {
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
}

const defaultIo: CliIo = {
  stdout: process.stdout,
  stderr: process.stderr,
};

function makeCliCall(workspaceId: string): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 30_000;
  return {
    callId: `cli-${Date.now()}`,
    logicalCallId: "cli-call",
    operationId: `cli-op-${Date.now()}`,
    attemptId: "att-0" as AttemptId,
    permissionHandle: "perm-cli" as PermissionHandle,
    scope: {
      workspaceId: workspaceId as WorkspaceId,
      workspaceUid: workspaceId as WorkspaceUid,
      instanceId: "cli" as InstanceId,
      generation: "gen-0" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 0,
    deadlineMs,
    signal,
  };
}

function loadEvalFixtures(evalDir: string): {
  readonly examples: EvalExample[];
  readonly issues: EvalValidationIssue[];
} {
  const resolved = resolve(evalDir);
  if (!existsSync(resolved)) {
    return {
      examples: [],
      issues: [{ path: resolved, message: "eval directory does not exist" }],
    };
  }

  const examples: EvalExample[] = [];
  const issues: EvalValidationIssue[] = [];
  const entries = readdirSync(resolved)
    .filter((name) => name.endsWith(".json"))
    .sort();

  for (const name of entries) {
    const fullPath = join(resolved, name);
    if (!statSync(fullPath).isFile()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(fullPath, "utf8")) as unknown;
    } catch (err) {
      issues.push({ path: name, message: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` });
      continue;
    }
    const validation = validateEvalExample(parsed, { sourceName: name });
    if (!validation.valid) {
      issues.push(...validation.issues);
    } else {
      examples.push(parsed as EvalExample);
    }
  }
  return { examples, issues };
}

function probeBinary(name: string): { readonly name: string; readonly available: boolean; readonly version?: string } {
  try {
    const flag = name === "p4" ? "-V" : "--version";
    const out = execFileSync(name, [flag], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const firstLine = out.split(/\r?\n/u)[0]?.trim();
    return firstLine ? { name, available: true, version: firstLine } : { name, available: true };
  } catch {
    return { name, available: false };
  }
}

export async function runCli(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  installFileLogTeeFromEnv();

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        config: { type: "string" },
        "data-dir": { type: "string" },
        host: { type: "string" },
        port: { type: "string" },
        "model-base-url": { type: "string" },
        "admin-token": { type: "string" },
        "api-token": { type: "string" },
        workspace: { type: "string" },
        "source-root": { type: "string" },
        "base-sha": { type: "string" },
        "head-sha": { type: "string" },
        "dry-run": { type: "boolean" },
        "eval-dir": { type: "string" },
        "validate-only": { type: "boolean" },
        "quality-pilot": { type: "string" },
        "quality-manifest": { type: "boolean" },
        "routing-captures": { type: "string" },
        template: { type: "string" },
        archive: { type: "string" },
        list: { type: "boolean" },
        cursor: { type: "string" },
        preview: { type: "boolean" },
        status: { type: "boolean" },
        check: { type: "boolean" },
        apply: { type: "boolean" },
        "run-id": { type: "string" },
        "session-file": { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    io.stderr.write(`Invalid CLI arguments: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const command = parsed.positionals[0] ?? "help";
  const values = parsed.values as Record<string, string | boolean | undefined>;
  const asJson = values["json"] === true;

  if (values["help"] === true || command === "help") {
    io.stdout.write(helpText);
    return 0;
  }

  if (command === "inspect-plugin") {
    const path = parsed.positionals[1];
    if (!path || parsed.positionals.length !== 2) {
      io.stderr.write("Usage: aicr inspect-plugin <package-directory>\n");
      return 2;
    }
    try {
      const { digest, manifest } = readPluginArtifact(path);
      io.stdout.write(`${JSON.stringify({ digest, manifest }, null, 2)}\n`);
      return 0;
    } catch (error) {
      io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }

  if (command === "serve") {
    const dataDir = resolve(typeof values["data-dir"] === "string" ? values["data-dir"] : "build/tmp/plugin-platform-data");
    mkdirSync(dataDir, { recursive: true });
    const host = typeof values["host"] === "string" ? values["host"] : "127.0.0.1";
    const portStr = typeof values["port"] === "string" ? values["port"] : "8080";
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      io.stderr.write(`Invalid --port: ${portStr}\n`);
      return 2;
    }

    const adminToken = (typeof values["admin-token"] === "string" ? values["admin-token"] : "")
      || process.env["AICR_PLATFORM_ADMIN_TOKEN"]
      || process.env["AICR_ADMIN_PASSWORD"]
      || "";
    const apiToken = (typeof values["api-token"] === "string" ? values["api-token"] : "")
      || process.env["AICR_PLATFORM_API_TOKEN"]
      || process.env["AICR_API_KEY"]
      || "";
    const configPath = typeof values["config"] === "string" ? resolve(values["config"]) : undefined;
    const loadedCfg = configPath ? await loadPluginPlatformConfig(configPath) : undefined;
    const allWorkspaces = loadedCfg
      ? [...new Set(["default", ...Object.keys(loadedCfg.plugin_platform.workspaces)])]
      : ["default", "payments", "payments-core", "docs-sandbox"];

    const adminUser = process.env["AICR_ADMIN_USERNAME"]?.trim();
    const adminPasswordHash = process.env["AICR_ADMIN_PASSWORD_HASH"]?.trim()
      || (process.env["AICR_ADMIN_PASSWORD"] ? hashPassword(process.env["AICR_ADMIN_PASSWORD"]) : "");
    const users = adminUser && adminPasswordHash
      ? [{ username: adminUser, passwordHash: adminPasswordHash, role: "platform_admin" as const, workspaces: allWorkspaces }]
      : [];

    const apiTokens = [
      ...(adminToken
        ? [
            {
              tokenId: "platform-admin",
              tokenSha256: hashApiToken(adminToken),
              audience: "admin-api",
              workspaces: allWorkspaces,
              scopes: ["platform_admin", "workspace_admin", "review:read"],
            },
          ]
        : []),
      ...(apiToken
        ? [
            {
              tokenId: "platform-api",
              tokenSha256: hashApiToken(apiToken),
              audience: "machine-api",
              workspaces: allWorkspaces,
              scopes: ["review:create", "review:read", "review:cancel"],
            },
          ]
        : []),
    ];

    const handle = await createPluginPlatformServer({
      dataDir,
      ...(configPath ? { configPath } : {}),
      ...(loadedCfg ? { platformConfig: loadedCfg } : {}),
      ...(process.env["AICR_POSTGRES_NAMESPACE"] ? { postgresNamespace: process.env["AICR_POSTGRES_NAMESPACE"] } : {}),
      auth: { users, apiTokens },
      ...(typeof values["model-base-url"] === "string" ? {
        modelEndpoint: { baseUrl: values["model-base-url"], apiKey: process.env["AICR_MODEL_API_KEY"] ?? "" },
      } : {}),
      host,
      port,
    });

    io.stdout.write(
      `${JSON.stringify({
        event: "platform_ready",
        url: handle.url,
        port: handle.port,
        schemaVersion: handle.schemaVersion,
        configLoaded: handle.platformConfig !== undefined,
        workspaces: loadedCfg ? Object.keys(loadedCfg.plugin_platform.workspaces) : [],
      })}\n`,
    );

    return waitForServerShutdown({
      server: handle.server,
      beginDrain: () => handle.beginDrain(),
      close: () => handle.stop(),
      stdout: io.stdout,
      stderr: io.stderr,
    });
  }

  if (command === "eval") {
    const evalDir = typeof values["eval-dir"] === "string" ? values["eval-dir"] : "eval";
    const { examples, issues } = loadEvalFixtures(evalDir);

    if (values["quality-manifest"] === true) {
      if (issues.length > 0) {
        io.stderr.write(`Eval fixture validation failed:\n${issues.map((i) => `- ${i.path}: ${i.message}`).join("\n")}\n`);
        return 1;
      }
      const manifest = examples.map((ex) => ({
        id: ex.id,
        fingerprint: qualityFingerprint(ex),
        patchId: qualityPatchId(ex),
      }));
      io.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
      return 0;
    }

    if (typeof values["quality-pilot"] === "string") {
      if (issues.length > 0) {
        io.stderr.write(`Eval fixture validation failed:\n${issues.map((i) => `- ${i.path}: ${i.message}`).join("\n")}\n`);
        return 1;
      }
      const raw = JSON.parse(readFileSync(resolve(values["quality-pilot"]), "utf8")) as unknown;
      const report = compareQualityPilot(examples, raw);
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    }

    if (typeof values["routing-captures"] === "string") {
      if (issues.length > 0) {
        io.stderr.write(`Eval fixture validation failed:\n${issues.map((i) => `- ${i.path}: ${i.message}`).join("\n")}\n`);
        return 1;
      }
      const parsedCaptures = parseRoutingHoldoutCaptures(
        JSON.parse(readFileSync(resolve(values["routing-captures"]), "utf8")) as unknown,
      );
      const fixtures = examples
        .filter((ex) => ex.routing !== undefined)
        .map((ex) => ({
          example: ex,
          workspace: ex.routing!.workspace,
          requiredTier: ex.routing!.requiredTier,
          replayable: ex.routing!.replayable,
          sourceFingerprint: routingHoldoutFingerprint(ex),
        }));
      const report = compareRoutingHoldout({
        rubricVersion: parsedCaptures.rubricVersion,
        fixtures,
        results: parsedCaptures.results,
        matchesProblem: problemMatchesExpected,
      });
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    }

    if (issues.length > 0) {
      io.stderr.write(`Eval validation failed (${issues.length} issue(s)):\n`);
      for (const issue of issues) {
        io.stderr.write(`- ${issue.path}: ${issue.message}\n`);
      }
      return 1;
    }

    const summary = {
      valid: true,
      validateOnly: values["validate-only"] === true,
      evalDir: resolve(evalDir),
      fixtureCount: examples.length,
      fixtureIds: examples.map((e) => e.id),
    };
    io.stdout.write(asJson ? `${JSON.stringify(summary, null, 2)}\n` : `Eval fixtures valid: ${examples.length} fixture(s) in ${basename(resolve(evalDir))}\n`);
    return 0;
  }

  if (command === "review") {
    const sourceRoot = resolve(typeof values["source-root"] === "string" ? values["source-root"] : ".");
    const baseSha = typeof values["base-sha"] === "string" ? values["base-sha"] : "HEAD~1";
    const headSha = typeof values["head-sha"] === "string" ? values["head-sha"] : "HEAD";
    const workspace = typeof values["workspace"] === "string" ? values["workspace"] : "default";
    if (typeof values["config"] === "string") {
      await loadPluginPlatformConfig(resolve(values["config"]));
    }
    let diffText: string;
    try {
      diffText = execFileSync("git", ["-C", sourceRoot, "diff", "--no-color", `${baseSha}..${headSha}`], {
        encoding: "utf8",
        windowsHide: true,
      });
    } catch (err) {
      io.stderr.write(`Failed to read git diff (${baseSha}..${headSha}): ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    const scrubbed = scrubDiff(diffText);
    const result = {
      workspace,
      sourceRoot,
      baseSha,
      headSha,
      dryRun: values["dry-run"] === true,
      diffBytes: Buffer.byteLength(scrubbed.text, "utf8"),
      estimatedTokens: estimatePromptTokenCount(scrubbed.text),
      redactedSecrets: scrubbed.matches.length,
    };
    io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  if (command === "lint") {
    if (typeof values["config"] === "string") {
      const cfg = await loadPluginPlatformConfig(resolve(values["config"]));
      const summary = {
        ok: true,
        schemaVersion: cfg.plugin_platform.schema_version,
        workspaces: Object.keys(cfg.plugin_platform.workspaces),
      };
      io.stdout.write(asJson ? `${JSON.stringify(summary, null, 2)}\n` : `Config valid (schema ${cfg.plugin_platform.schema_version}, ${summary.workspaces.length} workspace(s)).\n`);
      return 0;
    }
    if (typeof values["template"] === "string") {
      const raw = readFileSync(resolve(values["template"]), "utf8");
      const rendered = renderSafeSinglePass(raw, { repo: "org/app", revision: "abcdef12", summary: "ok", count: 0 });
      io.stdout.write(asJson ? `${JSON.stringify({ ok: true, digest: rendered.digest, usedKeys: rendered.usedKeys })}\n` : `Template valid (digest ${rendered.digest.slice(0, 12)}).\n`);
      return 0;
    }
    io.stderr.write("lint requires --config <path> or --template <path>\n");
    return 2;
  }

  if (command === "doctor") {
    const tools = ["git", "svn", "p4", "tgrep", "rg"].map(probeBinary);
    let configOk: boolean | null = null;
    if (typeof values["config"] === "string") {
      try {
        await loadPluginPlatformConfig(resolve(values["config"]));
        configOk = true;
      } catch {
        configOk = false;
      }
    }
    const report = {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      schemaVersion: "platform-v1",
      configOk,
      tools,
    };
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return configOk === false ? 1 : 0;
  }

  if (command === "export-blobs") {
    if (typeof values["data-dir"] !== "string" || !values["data-dir"].trim()) {
      io.stderr.write("export-blobs requires --data-dir <path> with all writers stopped\n");
      return 2;
    }
    const apply = values["apply"] === true && values["preview"] !== true;
    const result = await exportRollbackObjects(resolve(values["data-dir"], "blobs"), apply);
    io.stdout.write(`${JSON.stringify({ mode: apply ? "exported" : "preview", ...result }, null, 2)}\n`);
    return 0;
  }

  if (command === "import-legacy") {
    const list = values["list"] === true;
    const archiveDir = typeof values["archive"] === "string" ? resolve(values["archive"]) : undefined;
    if (list ? (archiveDir || values["apply"] || values["preview"]) : (!archiveDir || values["cursor"])) {
      io.stderr.write("import-legacy requires --archive <dir> [--preview|--apply] or --list [--cursor <key>]\n");
      return 2;
    }
    // Dynamically load isolated offline migration subpath ONLY on explicit CLI invocation.
    const migration = await import("@aicr/runtime/migration");
    if (archiveDir) {
      const verified = await migration.verifyLegacyArchive(archiveDir);
      if (!verified.valid) {
        io.stderr.write(`Legacy archive integrity verification failed: ${verified.errors.join(", ")}\n`);
        return 1;
      }
    }
    const workspace = typeof values["workspace"] === "string" ? values["workspace"] : "default";
    const dataDir = resolve(typeof values["data-dir"] === "string" ? values["data-dir"] : "build/tmp/plugin-platform-data");
    const dbPath = join(dataDir, "platform.sqlite");
    const apply = values["apply"] === true && values["preview"] !== true;
    // An initial preview must leave even the destination directory untouched.
    const storage = createSqliteStorageBundle(!apply && !existsSync(dbPath) ? { dbPath: ":memory:" } : { dbPath, readOnly: !apply });
    try {
      const targetStore = migration.createLegacyImportStore(storage.stateStore, makeCliCall(workspace));
      const opts = { workspaceMap: { [workspace]: workspace }, targetStore };
      const result = !archiveDir
        ? { mode: "list", ...await targetStore.list(typeof values["cursor"] === "string" ? values["cursor"] : undefined) }
        : apply
          ? { mode: "applied", ...await migration.executeSelectiveImport(archiveDir, opts) }
          : { mode: "preview", ...await migration.previewSelectiveImport(archiveDir, opts) };
      io.stdout.write(`${JSON.stringify({ dbPath, workspace, ...result }, null, 2)}\n`);
      return 0;
    } finally {
      storage.close();
    }
  }

  if (command === "migrate") {
    const dataDir = resolve(typeof values["data-dir"] === "string" ? values["data-dir"] : "build/tmp/plugin-platform-data");
    const dbPath = join(dataDir, "platform.sqlite");
    const initialized = existsSync(dbPath);
    if (values["check"] === true && !initialized) {
      io.stderr.write(`Platform database not initialized at ${dbPath}\n`);
      return 1;
    }
    if (values["apply"] === true) {
      mkdirSync(dataDir, { recursive: true });
      const bundle = createSqliteStorageBundle({ dbPath });
      bundle.close();
      io.stdout.write(asJson ? `${JSON.stringify({ ok: true, schemaVersion: "platform-v1", dbPath })}\n` : `Initialized platform-v1 schema at ${dbPath}\n`);
      return 0;
    }
    const report = { schemaVersion: "platform-v1", dbPath, initialized, status: values["status"] === true ? "checked" : "reported" };
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }

  if (command === "replay") {
    const runId = typeof values["run-id"] === "string" ? values["run-id"] : "";
    if (!runId) {
      io.stderr.write("replay requires --run-id <id>\n");
      return 2;
    }
    const dataDir = resolve(typeof values["data-dir"] === "string" ? values["data-dir"] : "build/tmp/plugin-platform-data");
    const workspace = typeof values["workspace"] === "string" ? values["workspace"] : "default";
    const storage = createSqliteStorageBundle({ dbPath: join(dataDir, "platform.sqlite") });
    const blobs = createFilesystemBlobStore({ rootDir: join(dataDir, "blobs") });
    try {
      const timeline = new TimelineStore({ stateStore: storage.stateStore, blobStore: blobs.blobStore });
      const call = makeCliCall(workspace);
      const events = await timeline.readTimeline({ runId, workspaceUid: workspace as WorkspaceUid, actor: "cli" }, call);
      io.stdout.write(`${JSON.stringify({ runId, workspace, eventCount: events.events.length, events: events.events }, null, 2)}\n`);
      return 0;
    } finally {
      storage.close();
    }
  }

  if (command === "memory") {
    const dataDir = resolve(typeof values["data-dir"] === "string" ? values["data-dir"] : "build/tmp/plugin-platform-data");
    const workspace = typeof values["workspace"] === "string" ? values["workspace"] : "default";
    const storage = createSqliteStorageBundle({ dbPath: join(dataDir, "platform.sqlite") });
    try {
      const call = makeCliCall(workspace);
      const rows = await storage.stateStore.scan({ collection: "llm_wiki_entries", prefix: `ws:${workspace}:`, limit: 100 }, call);
      io.stdout.write(`${JSON.stringify({ workspace, count: rows.items.length, entries: rows.items }, null, 2)}\n`);
      return 0;
    } finally {
      storage.close();
    }
  }

  if (command === "session") {
    if (typeof values["session-file"] !== "string") {
      io.stderr.write("session requires --session-file <path>\n");
      return 2;
    }
    const filePath = resolve(values["session-file"]);
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/u).filter((l) => l.trim().length > 0);
    const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    io.stdout.write(`${JSON.stringify({ sessionFile: filePath, entryCount: entries.length, lastEntry: entries.at(-1) ?? null }, null, 2)}\n`);
    return 0;
  }

  io.stderr.write(`Unknown command: ${command}\n\n${helpText}`);
  return 2;
}
