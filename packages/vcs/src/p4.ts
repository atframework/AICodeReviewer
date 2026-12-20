import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { normalizeChangedPath, normalizePath, isTransientIoError, withTransientIoRetry, type ReviewEvent } from "@aicr/core";

import {
  buildAttributionEntry,
  determineAttributionStatus,
  filterAttributionByLineRange,
} from "./attribution.js";
import type {
  AttributionEntry,
  AttributionRequest,
  AttributionResult,
  ChangeRange,
  CommitMetadataPage,
  CommitMetadataQuery,
  CommitMetadataRecord,
  ExtraContextRequest,
  ExtraContextResult,
  FixedP4ReviewFile,
  FixedP4ReviewTarget,
  P4ReviewTarget,
  ScopedTree,
  VcsAdapter,
  WorkspaceRef,
} from "./contracts.js";
import { P4ReviewTargetError } from "./contracts.js";
import { parseUnifiedDiff, type ParsedDiff } from "./diff.js";
import { filterFilesByPatterns, filterFilesByWatchPath } from "./path-filters.js";
import { compileP4StreamView, intersectP4Pattern, p4ChangeViewRow, p4SpecLines, type FixedP4StreamView } from "./p4-stream-view.js";

const execFileAsync = promisify(execFile);

export interface P4CommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type P4CommandRunner = (
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
) => Promise<P4CommandResult>;

export type P4LoginRunner = (
  args: readonly string[],
  password: string,
  env?: Readonly<Record<string, string>>,
) => Promise<P4CommandResult>;

export type P4StdinRunner = (
  args: readonly string[],
  stdin: string,
  env?: Readonly<Record<string, string>>,
) => Promise<P4CommandResult>;

export interface P4VcsAdapterOptions {
  readonly repositoryDir: string;
  readonly port?: string;
  readonly user?: string;
  readonly password?: string;
  readonly workspace?: string;
  readonly depot?: string;
  readonly watchPath?: readonly string[];
  readonly includeCrFile?: readonly string[];
  readonly excludeCrFile?: readonly string[];
  readonly p4?: P4CommandRunner;
  readonly p4Login?: P4LoginRunner;
  readonly p4Stdin?: P4StdinRunner;
}

async function defaultP4Runner(
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<P4CommandResult> {
  const result = await execFileAsync("p4", [...args], {
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
    env: { ...process.env, ...env },
  });

  return {
    stdout: String(result.stdout),
    stderr: String(result.stderr),
  };
}

async function defaultP4LoginRunner(
  args: readonly string[],
  password: string,
  env: Readonly<Record<string, string>> = {},
): Promise<P4CommandResult> {
  return defaultP4StdinRunner([...args, "login"], `${password}\n`, env);
}

async function defaultP4StdinRunner(
  args: readonly string[],
  stdin: string,
  env: Readonly<Record<string, string>> = {},
): Promise<P4CommandResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("p4", [...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      const result = { stdout, stderr };
      if (code === 0) {
        resolvePromise(result);
        return;
      }

      const error = new Error(`p4 ${args.join(" ")} failed with exit code ${code ?? "unknown"}. ${stderr || stdout}`);
      Object.assign(error, result, { code });
      reject(error);
    });
    child.stdin.end(stdin);
  });
}

function getErrorText(error: unknown): string {
  const candidate = error as { readonly stdout?: unknown; readonly stderr?: unknown };
  return [
    error instanceof Error ? error.message : String(error),
    typeof candidate.stdout === "string" ? candidate.stdout : "",
    typeof candidate.stderr === "string" ? candidate.stderr : "",
  ].join("\n");
}

export function isP4AuthenticationError(error: unknown): boolean {
  return /P4PASSWD|Perforce password|not logged in|login required|session has expired|ticket.*expired/iu.test(getErrorText(error));
}

export function isP4TrustError(error: unknown): boolean {
  return /P4PORT IDENTIFICATION HAS CHANGED|authenticity of '.*' can't be established|use the 'p4 trust' command/iu.test(getErrorText(error));
}

export function isP4FingerprintChangedError(error: unknown): boolean {
  return /P4PORT IDENTIFICATION HAS CHANGED/iu.test(getErrorText(error));
}

// p4 surfaces network failures as plain stderr text (non-zero exit), not as
// Node error codes, so the generic transient-IO matcher misses them. These
// patterns cover the p4 CLI's network/transport phrasing so runP4 retries
// brief server/network blips instead of failing the whole review.
const P4_TRANSIENT_NETWORK_RES: readonly RegExp[] = [
  /\bTCP (?:connect|receive|send)\b[^\r\n]*\bfailed\b/iu,
  /\bconnect to server failed\b/iu,
  /\bbroken pipe\b/iu,
  /\bconnection (?:reset|closed|refused|timed out)\b/iu,
  /\boperation timed out\b/iu,
  /\bnetwork is unreachable\b/iu,
  /\bno route to host\b/iu,
  /\bhost (?:is\s+)?unreachable\b/iu,
  /\bSSL (?:connect|negotiation|read|write|shutdown) failed\b/iu,
];

export function isP4TransientNetworkError(error: unknown): boolean {
  // Inspect diagnostics only. A partially successful describe/print can carry
  // arbitrary changelist text on stdout, including a quoted error string.
  const text = getErrorDiagnosticText(error);
  return P4_TRANSIENT_NETWORK_RES.some((pattern) => pattern.test(text));
}

function isP4RetryableError(error: unknown): boolean {
  return isP4TransientNetworkError(error) || isTransientIoError(error);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getErrorDiagnosticText(error: unknown): string {
  const candidate = error as { readonly stderr?: unknown };
  return [
    error instanceof Error ? error.message : String(error),
    typeof candidate.stderr === "string" ? candidate.stderr : "",
  ].join("\n");
}

function isP4NoSuchFileError(error: unknown): boolean {
  return /\bno such file(?:\(s\))?(?:[.!]|\s|$)/iu.test(getErrorDiagnosticText(error));
}

function isP4ClientUnknownError(error: unknown, client: string): boolean {
  return new RegExp(`Client '${escapeRegExp(client)}' unknown`, "iu").test(getErrorDiagnosticText(error));
}

function isFileNotFoundError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { readonly code?: unknown }).code === "ENOENT";
}

function selectLineRange(content: string, startLine: number | undefined, endLine: number | undefined): string {
  if (startLine === undefined && endLine === undefined) {
    return content;
  }

  const lines = content.split(/\r?\n/u);
  const start = startLine ?? 1;
  const end = endLine ?? lines.length;

  if (!Number.isInteger(start) || start < 1 || !Number.isInteger(end) || end < 1) {
    throw new RangeError("startLine and endLine must be positive integers.");
  }

  if (start > end) {
    throw new RangeError("startLine must be less than or equal to endLine.");
  }

  return lines.slice(start - 1, end).join("\n");
}

const P4_NON_TEXT_TYPE = /^(?:binary|xbinary|ubinary|uxbinary|tempobj|ctempobj|xtempobj|apple|resource)(?:\+|$)/iu;

function isP4NonTextType(fileType: string): boolean {
  return P4_NON_TEXT_TYPE.test(fileType);
}

function isP4AddAction(action: string | undefined): boolean {
  return action === "add" || action === "branch" || action === "move/add";
}

export function isP4DeleteAction(action: string | undefined): boolean {
  return action === "delete" || action === "move/delete";
}

function isDevNullPath(path: string): boolean {
  return path === "/dev/null" || path === "//dev/null";
}

const P4_ANNOTATE_LINE_RE = /^(\d+):/u;

export function parseP4AnnotateForAttribution(stdout: string): AttributionEntry[] {
  const entries: AttributionEntry[] = [];
  let lineNumber = 0;

  for (const line of stdout.split(/\r?\n/u)) {
    const match = P4_ANNOTATE_LINE_RE.exec(line);
    if (!match) {
      continue;
    }

    lineNumber += 1;
    entries.push(
      buildAttributionEntry({
        line: lineNumber,
        revision: match[1],
      }),
    );
  }

  return entries;
}

interface P4DescribeAttribution {
  readonly author?: string;
  readonly summary?: string;
}

export function parseP4DescribeForAttribution(
  stdout: string,
): ReadonlyMap<string, P4DescribeAttribution> {
  const map = new Map<string, P4DescribeAttribution>();
  let currentClist: string | null = null;
  let summaryCaptured = false;

  for (const line of stdout.split(/\r?\n/u)) {
    const headerMatch = /^Change (\d+) by (\S+)@/u.exec(line);
    if (headerMatch) {
      const clist = headerMatch[1];
      const author = headerMatch[2];
      if (clist && author) {
        currentClist = clist;
        map.set(clist, { author });
      } else {
        currentClist = null;
      }
      summaryCaptured = false;
      continue;
    }

    if (!currentClist || summaryCaptured) {
      continue;
    }

    const summaryMatch = /^\t\s*(.+?)\s*$/u.exec(line);
    const summary = summaryMatch?.[1];
    if (summary) {
      const existing = map.get(currentClist);
      map.set(currentClist, { ...existing, summary });
      summaryCaptured = true;
    }
  }

  return map;
}

/**
 * Hard enumeration cap for one `p4 changes` metadata read. `p4 changes`
 * lists newest-first and has no ascending mode, so an ascending page can
 * only be cut from a complete enumeration of the range; the cap turns a
 * pathological range into an explicit `unavailable` blocker instead of an
 * unbounded read (mirrors the git adapter, design G08).
 */
const P4_METADATA_ENUM_CAP = 100_000;

/**
 * Minimum maxBytes budget below which the per-page `p4 describe -s` path
 * read is skipped entirely — a smaller budget cannot hold a meaningful
 * path summary, and changedPaths is advisory (continuity and source
 * fields never depend on it).
 */
const P4_METADATA_MIN_DESCRIBE_BYTES = 4096;

interface P4ChangeMetadataEntry {
  readonly change: string;
  readonly user?: string;
  readonly client?: string;
}

/**
 * Parse `p4 changes -s submitted` output lines of the documented form
 * `Change N on YYYY/MM/DD by user@client 'desc'`. User and Client are
 * parsed separately (design §6.1); an empty or missing identity part maps
 * to `undefined` — never a substituted default.
 */
function parseP4ChangesMetadata(stdout: string): P4ChangeMetadataEntry[] {
  const entries: P4ChangeMetadataEntry[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const headerMatch = /^Change (\d+) on /u.exec(line);
    const change = headerMatch?.[1];
    if (!change) {
      continue;
    }
    const identityMatch = /^Change \d+ on \S+ by (\S+) '/u.exec(line);
    const identity = identityMatch?.[1];
    let user: string | undefined;
    let client: string | undefined;
    if (identity !== undefined) {
      const atIndex = identity.indexOf("@");
      if (atIndex >= 0) {
        user = identity.slice(0, atIndex) || undefined;
        client = identity.slice(atIndex + 1) || undefined;
      }
    }
    entries.push({
      change,
      ...(user !== undefined ? { user } : {}),
      ...(client !== undefined ? { client } : {}),
    });
  }
  return entries;
}

/**
 * Parse batched `p4 describe -s C1 C2 ...` output into per-changelist
 * depot paths (`... //depot/path#rev action` lines under each
 * `Change N by user@client on ...` header). Paths stay in raw depot form.
 */
function parseP4DescribeFilePaths(stdout: string): ReadonlyMap<string, readonly string[]> {
  const byChange = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of stdout.split(/\r?\n/u)) {
    const headerMatch = /^Change (\d+) by /u.exec(line);
    const change = headerMatch?.[1];
    if (change) {
      current = [];
      byChange.set(change, current);
      continue;
    }
    if (!current) {
      continue;
    }
    const fileMatch = /^\.\.\. (\/\/[^#\s]+)#\d+ /u.exec(line);
    const path = fileMatch?.[1];
    if (path) {
      current.push(path);
    }
  }
  return byChange;
}

function appendSyntheticUnifiedHeaders(
  target: string[],
  localPath: string,
  action: string | undefined,
): void {
  target.push(`diff --git a/${localPath} b/${localPath}`);

  if (isP4AddAction(action)) {
    target.push("new file mode 100644");
    target.push("--- /dev/null");
    target.push(`+++ b/${localPath}`);
    return;
  }

  if (isP4DeleteAction(action)) {
    target.push("deleted file mode 100644");
    target.push(`--- a/${localPath}`);
    target.push("+++ /dev/null");
    return;
  }

  target.push(`--- a/${localPath}`);
  target.push(`+++ b/${localPath}`);
}

/**
 * Synthesize a unified add/delete entry from the surviving endpoint's
 * content. `p4 diff2` never emits content for a `<none>` endpoint (verified
 * against p4d 2025.1: the `-u` pass omits add/delete pairs entirely), so
 * the batch path prints the endpoint revision to keep added/deleted code
 * reviewable (design §6: 按已核验动作和端点内容转换). Binary payloads
 * (NUL probe) keep a hunkless entry, as do empty files — matching git's
 * representation of those cases.
 */
function appendEndpointContentEntry(
  target: string[],
  localPath: string,
  action: "add" | "delete",
  content: string,
): void {
  appendSyntheticUnifiedHeaders(target, localPath, action);
  if (content.length === 0 || content.includes("\0")) {
    return;
  }

  const normalized = content.replace(/\r\n/gu, "\n");
  const hasTrailingNewline = normalized.endsWith("\n");
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  const lines = body.split("\n");
  const marker = action === "add" ? "+" : "-";
  target.push(
    action === "add"
      ? `@@ -0,0 +1,${lines.length} @@`
      : `@@ -1,${lines.length} +0,0 @@`,
  );
  for (const line of lines) {
    target.push(`${marker}${line}`);
  }
  if (!hasTrailingNewline) {
    target.push("\\ No newline at end of file");
  }
}

/**
 * One `====` pair from default `p4 diff2` output (verified against p4d
 * 2025.1). `kind: "content"` blocks carry content differences (hunks are
 * read from the `-u` pass); add/delete blocks have a `<none>` endpoint and
 * get their content synthesized from `p4 print` of the surviving endpoint
 * (see `appendEndpointContentEntry`); everything else (binary,
 * filetype-only change) keeps a hunkless entry so the net diff never
 * silently drops the file.
 */
interface P4Diff2Block {
  readonly depotPath: string;
  readonly kind: "content" | "endpoint";
  readonly action: "add" | "delete" | undefined;
}

/**
 * Parse default (non-`-u`) `p4 diff2` output. Header form observed on p4d
 * 2025.1 (paths may contain spaces; `#` is illegal in p4 filenames):
 * `==== <none> - //path#N ====`, `==== //path#M - <none> ====`,
 * `==== //path#M (text) - //path#N (text) ==== content`.
 * Ed-script payload lines of content blocks are skipped — hunks come from
 * the `-u` pass. Any unrecognized header or non-empty output without
 * headers is a loud parse failure, never an silently empty diff.
 */
function parseP4Diff2Pairs(stdout: string, baseRevision: string, headRevision: string): P4Diff2Block[] {
  // Closing marker is `====` normally but `===` when the right endpoint is
  // `<none>` (byte-verified p4d 2025.1 quirk).
  const headerPattern =
    /^==== (?:(<none>)|(\/\/.+?)#(\d+)(?: \(([^)]*)\))?) - (?:(<none>)|(\/\/.+?)#(\d+)(?: \(([^)]*)\))?) ={3,4}(?:\s+(.*))?$/u;
  const blocks: P4Diff2Block[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.startsWith("==== ")) {
      continue;
    }
    const match = headerPattern.exec(line);
    if (!match) {
      throw new Error(
        `p4 diff2 @${baseRevision}..@${headRevision} parse failure: unrecognized header "${line.slice(0, 200)}".`,
      );
    }
    const [, oldNone, oldPath, , oldType, newNone, newPath, , newType, summary] = match;
    if (oldNone && newNone) {
      throw new Error(
        `p4 diff2 @${baseRevision}..@${headRevision} parse failure: both endpoints <none> in "${line.slice(0, 200)}".`,
      );
    }
    // `identical` pairs (same file revision at both endpoints, observed on
    // p4d 2025.1 for wildcard ranges) are not changes.
    if (summary === "identical") {
      continue;
    }
    const depotPath = newPath ?? oldPath;
    if (!depotPath) {
      continue;
    }
    // Binary pairs keep a hunkless entry even when the summary says
    // `content` (real payload: `(... files differ ...)`); the -u pass
    // cannot represent them.
    const binary = [oldType, newType].some(type => type !== undefined && isP4NonTextType(type));
    if (!oldNone && !newNone && !binary && summary === "content") {
      blocks.push({ depotPath, kind: "content", action: undefined });
      continue;
    }
    blocks.push({
      depotPath,
      kind: "endpoint",
      action: oldNone ? "add" : newNone ? "delete" : undefined,
    });
  }
  if (blocks.length === 0 && stdout.trim().length > 0) {
    throw new Error(
      `p4 diff2 @${baseRevision}..@${headRevision} parse failure: output has no file headers: `
      + stdout.slice(0, 300).replaceAll("\n", " "),
    );
  }
  return blocks;
}

/**
 * Parse `p4 diff2 -u` output into per-file hunk lines keyed by depot path.
 * Real p4d 2025.1 emits `--- //path\t<timestamp>` / `+++ //path\t<timestamp>`
 * headers (no `====` separators, no `#rev` suffixes) followed by `@@`
 * sections; add/delete/binary pairs never appear. The returned lines start
 * at the first `@@`; callers add git-style `---`/`+++` headers themselves.
 */
function parseP4Diff2Unified(
  stdout: string,
  baseRevision: string,
  headRevision: string,
): ReadonlyMap<string, readonly string[]> {
  const byPath = new Map<string, string[]>();
  let currentPath: string | undefined;
  let sawPlus = false;
  for (const line of stdout.split(/\r?\n/u)) {
    const minusMatch = /^--- ((?:\/\/).+?)(?:#\d+)?(?:\t.*)?$/u.exec(line);
    if (minusMatch?.[1]) {
      currentPath = minusMatch[1];
      sawPlus = false;
      if (!byPath.has(currentPath)) {
        byPath.set(currentPath, []);
      }
      continue;
    }
    if (/^\+\+\+ /u.test(line)) {
      const plusMatch = /^\+\+\+ ((?:\/\/).+?)(?:#\d+)?(?:\t.*)?$/u.exec(line);
      if (!plusMatch?.[1] || plusMatch[1] !== currentPath) {
        throw new Error(
          `p4 diff2 -u @${baseRevision}..@${headRevision} parse failure: +++ header "${line.slice(0, 200)}" does not match the preceding --- header.`,
        );
      }
      sawPlus = true;
      continue;
    }
    // Binary pairs appear as a bare `Binary files X and Y differ` line
    // outside any ---/+++ block (verified on p4d 2025.1); the pair itself
    // is already a hunkless entry from the enumeration pass.
    if (/^Binary files \/\/.+ and \/\/.+ differ$/u.test(line)) {
      continue;
    }
    if (currentPath === undefined || !sawPlus) {
      if (line.trim().length > 0) {
        throw new Error(
          `p4 diff2 -u @${baseRevision}..@${headRevision} parse failure: content before first file header: "${line.slice(0, 200)}".`,
        );
      }
      continue;
    }
    byPath.get(currentPath)?.push(line);
  }
  return byPath;
}

function p4FixedNumber(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,9}$/u.test(value) && Number(value) <= 2_147_483_647;
}

function exactP4DepotPath(path: unknown): path is string {
  return typeof path === "string" && path.startsWith("//") && !/[\\#@*\p{Cc}\uFFFD]/u.test(path) &&
    !path.includes("...") && path.slice(2).split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function readP4ReviewRecord(stdout: string): Readonly<Record<string, unknown>> | null {
  if (Buffer.byteLength(stdout) > 2 * 1024 * 1024) throw new Error("P4 target metadata exceeds its size limit.");
  if (!stdout.trim()) return null;
  const value: unknown = JSON.parse(stdout.trim());
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("P4 returned an invalid record.");
  const record = value as Readonly<Record<string, unknown>>;
  if (record.severity !== undefined) {
    if (record.generic === 17 || (typeof record.data === "string" && /\bno such changelist\b|\bchange \d+ unknown\b/iu.test(record.data))) {
      return null;
    }
    throw new Error("P4 refused the requested operation.");
  }
  return record;
}

function exactP4RevisionFile(description: Readonly<Record<string, unknown>>, index: string, depotPath: string, path: string): FixedP4ReviewFile {
  const action = description[`action${index}`];
  const headRevision = description[`rev${index}`];
  const fileType = description[`type${index}`];
  if (typeof action !== "string" || !/^[a-z]+(?:\/[a-z]+)?$/u.test(action) || !p4FixedNumber(headRevision) ||
      typeof fileType !== "string" || fileType.length === 0) {
    throw new Error("P4 returned inconsistent file revisions.");
  }
  return { path, depotPath, action, headRevision, binary: isP4NonTextType(fileType),
    baseRevision: isP4AddAction(action) || headRevision === "1" ? null : String(Number(headRevision) - 1) };
}

type P4StreamMapping = ReturnType<typeof compileP4StreamView>;
type P4Record = Readonly<Record<string, unknown>>;
const p4StreamCandidateLimit = 32;

export class P4VcsAdapter implements VcsAdapter {
  readonly kind = "p4" as const;

  private readonly repositoryDir: string;
  private readonly port: string | undefined;
  private readonly user: string | undefined;
  private readonly password: string | undefined;
  private readonly clientWorkspace: string | undefined;
  private readonly depot: string | undefined;
  /**
   * Effective depot scope this adapter fetches/diffs against (options.depot
   * as bound by the factory from the event repoRef). Diagnostic surface for
   * scope-routing correctness; undefined means "no depot bound" and batch
   * diff refuses to run.
   */
  readonly boundScope: string | undefined;
  private readonly watchPath: readonly string[] | undefined;
  private readonly includeCrFile: readonly string[] | undefined;
  private readonly excludeCrFile: readonly string[] | undefined;
  private readonly p4: P4CommandRunner;
  private readonly p4Login: P4LoginRunner;
  private readonly p4Stdin: P4StdinRunner;
  private loginAttempted = false;

  constructor(options: P4VcsAdapterOptions) {
    this.repositoryDir = resolve(options.repositoryDir);
    this.port = options.port;
    this.user = options.user;
    this.password = options.password;
    // L11: one server-side client per (configured workspace, client root).
    // Two AICR workspaces (or hosts) sharing the same trigger config would
    // otherwise rewrite each other's client Root while a run is in flight.
    // The suffix is stable, so restarts reuse the same client.
    this.clientWorkspace = options.workspace
      ? `${options.workspace}-${createHash("sha256").update(JSON.stringify([hostname(), this.repositoryDir])).digest("hex").slice(0, 10)}`
      : undefined;
    this.depot = options.depot;
    this.boundScope = options.depot;
    this.watchPath = options.watchPath;
    this.includeCrFile = options.includeCrFile;
    this.excludeCrFile = options.excludeCrFile;
    this.p4 = options.p4 ?? defaultP4Runner;
    this.p4Login = options.p4Login ?? defaultP4LoginRunner;
    this.p4Stdin = options.p4Stdin ?? defaultP4StdinRunner;
  }

  private buildBaseArgs(): string[] {
    const args: string[] = [];
    if (this.port) args.push("-p", this.port);
    if (this.user) args.push("-u", this.user);
    if (this.clientWorkspace) args.push("-c", this.clientWorkspace);
    return args;
  }

  async describeSource(revision: string): Promise<Readonly<Record<string, string | null>>> {
    if (!/^[1-9][0-9]*$/u.test(revision)) throw new RangeError("Invalid P4 source revision");
    const result = await this.runP4(["-ztag", "describe", "-s", "-m", "1", revision]);
    if (Buffer.byteLength(result.stdout, "utf8") > 256 * 1024) throw new Error("P4 descriptor exceeds metadata budget");
    const fields = new Map<string, string>();
    for (const line of result.stdout.split(/\r?\n/u)) {
      const match = /^\.\.\. (change|user|client|stream|status) (.+)$/u.exec(line);
      if (!match) continue;
      if (fields.has(match[1]!) && fields.get(match[1]!) !== match[2]) throw new Error("Conflicting P4 source metadata");
      fields.set(match[1]!, match[2]!);
    }
    if (fields.get("change") !== revision || fields.get("status") !== "submitted") throw new Error("P4 source metadata is not the requested submitted changelist");
    // Only a stream recorded on this changelist is historical evidence. The
    // submitter's current client may have switched streams or been deleted.
    return { change: revision, user: fields.get("user") ?? null, client: fields.get("client") ?? null,
      stream: fields.get("stream") ?? null, server: this.port ?? null, service_client: this.clientWorkspace ?? null };
  }

  /** Resolve a submitted CL inside the configured depot or its trusted descendant. */
  async resolveFixedReviewTarget(target: P4ReviewTarget, expectedServerId?: string, checkDepotType = false): Promise<FixedP4ReviewTarget> {
    const bound = this.depot?.replace(/\/\.\.\.$/u, "").replace(/\/+$/u, "");
    if (!this.port || !exactP4DepotPath(bound)) {
      throw new P4ReviewTargetError("source_unavailable", "P4 review requires a configured server and depot path.");
    }
    const depot = target.kind === "branch" ? target.depotScope.replace(/\/\.\.\.$/u, "") : bound;
    if (!exactP4DepotPath(depot) || (depot !== bound && !depot.startsWith(`${bound}/`)) ||
        (target.kind === "changelist" && !p4FixedNumber(target.number))) {
      throw new P4ReviewTargetError("invalid_target", "The P4 target is outside the configured depot or revision range.");
    }
    try {
      const type = checkDepotType || target.kind === "stream" ? await this.fixedDepotType(depot) : "local";
      const info = await this.inspectFixed("info", "-s");
      const serverId = typeof info?.serverID === "string" && info.serverID !== "" ? info.serverID : null;
      if (typeof info?.serverAddress !== "string" || (expectedServerId !== undefined && serverId !== expectedServerId)) {
        throw new P4ReviewTargetError("source_unavailable", "P4 server identity did not match the configured source.");
      }
      if (type === "stream" && target.kind !== "branch") {
        const name = target.kind === "stream" ? target.name : bound;
        if (!exactP4DepotPath(name) || !name.slice(2).includes("/") || (name !== bound && !name.startsWith(`${bound}/`))) {
          throw new P4ReviewTargetError("invalid_target", "A P4 stream must be inside the authorized depot and use its exact name.");
        }
        if (info.caseHandling !== "insensitive" && info.caseHandling !== "sensitive") {
          throw new Error("P4 did not report a supported stream case mode.");
        }
        const stream = await this.resolveFixedStream(name, bound, info.caseHandling === "insensitive",
          target.kind === "changelist" ? target.number : undefined);
        return { vcs: "p4", server: this.port, serverId, depotScope: `${bound}/...`, ...stream };
      }
      if (type !== "local" || target.kind === "stream") {
        throw new P4ReviewTargetError("source_unavailable", "The fixed P4 review requires a local depot or an authorized stream.");
      }
      const head = target.kind === "changelist" ? target.number :
        (await this.inspectFixed("changes", "-m", "1", "-s", "submitted", `${depot}/...`))?.change;
      if (!p4FixedNumber(head)) {
        throw new P4ReviewTargetError("target_not_found", "No visible submitted changelist was found.");
      }
      const description = await this.inspectFixed("describe", "-s", head);
      if (description?.change !== head || description.status !== "submitted") {
        throw new P4ReviewTargetError("target_not_found", "The requested changelist is not a visible submitted change.");
      }
      const files: FixedP4ReviewFile[] = [];
      const paths = new Set<string>();
      for (const [tag, depotPath] of Object.entries(description)) {
        const index = /^depotFile(\d+)$/u.exec(tag)?.[1];
        if (index === undefined || !exactP4DepotPath(depotPath) || !depotPath.startsWith(`${depot}/`)) continue;
        if (paths.has(depotPath)) throw new Error("P4 returned duplicate file paths.");
        const path = normalizeChangedPath(this.repositoryDir, depotPath.slice(bound.length + 1));
        paths.add(depotPath);
        files.push(exactP4RevisionFile(description, index, depotPath, path));
      }
      if (files.length === 0) {
        throw new P4ReviewTargetError("target_not_found", "This changelist has no visible files in the configured depot.");
      }
      const included = new Set(this.applyFilters(files.map(file => file.path)));
      return { vcs: "p4", server: this.port, serverId, depotScope: `${depot}/...`, head,
        files: files.filter(file => included.has(file.path)) };
    } catch (error) {
      if (error instanceof P4ReviewTargetError) throw error;
      if (/\bno such changelist\b|\bchange \d+ unknown\b/iu.test(getErrorDiagnosticText(error))) {
        throw new P4ReviewTargetError("target_not_found", "The requested changelist was not found.");
      }
      throw new P4ReviewTargetError("source_unavailable", "The configured P4 source could not resolve this revision.");
    }
  }

  private async inspectFixed(...command: string[]): Promise<P4Record | null> {
    return readP4ReviewRecord((await this.runP4(["-ztag", "-Mj", ...command])).stdout);
  }

  private async fixedDepotType(scope: string): Promise<string> {
    const name = scope.slice(2).split("/", 1)[0]!;
    const depot = await this.inspectFixed("depots", "-e", name);
    if (depot?.name !== name || typeof depot.type !== "string") {
      throw new P4ReviewTargetError("source_unavailable", "The fixed review requires a visible P4 depot.");
    }
    return depot.type;
  }

  private async readFixedStreamView(name: string, scope: string, insensitive: boolean, client: string,
    labels: Map<string, { change: string; labelView: readonly string[] }>, head?: string): Promise<FixedP4StreamView> {
    const spec = await this.inspectFixed("client", "-o", "-S", name, ...(head ? ["-c", head] : []), client);
    if (spec?.Stream !== name || spec.Client !== client || p4SpecLines(spec, "LimitView").length) {
      throw new Error("The P4 server did not return the requested generated stream view.");
    }
    const limits: FixedP4StreamView["limits"][number][] = [];
    for (const row of p4SpecLines(spec, "ChangeView")) {
      const { pattern, limit } = p4ChangeViewRow(row);
      if (!intersectP4Pattern(pattern, scope)) continue;
      if (/^\d+$/u.test(limit)) {
        if (!p4FixedNumber(limit)) throw new Error("The P4 stream contains an invalid import changelist.");
        limits.push({ pattern, change: limit });
        continue;
      }
      if (!/^[a-zA-Z0-9_.-]{1,128}$/u.test(limit) || limit.startsWith("-")) {
        throw new Error("The P4 stream contains an unsupported import limit.");
      }
      let pin = labels.get(limit);
      if (!pin) {
        const label = await this.inspectFixed("label", "-o", limit);
        const change = typeof label?.Revision === "string" && label.Revision.startsWith("@") ? label.Revision.slice(1) : undefined;
        if (label?.Label !== limit || !p4FixedNumber(change)) throw new Error("The P4 import label is not a fixed changelist alias.");
        pin = { change, labelView: p4SpecLines(label, "View") };
        labels.set(limit, pin);
      }
      limits.push({ pattern, ...pin });
    }
    return { name, client, insensitive, mappings: p4SpecLines(spec, "View"), limits };
  }

  private async resolveFixedStream(name: string, scope: string, insensitive: boolean, requested?: string):
    Promise<Pick<FixedP4ReviewTarget, "head" | "files" | "stream">> {
    const client = `aicr-fixed-${randomUUID().replaceAll("-", "")}`;
    const labels = new Map<string, { change: string; labelView: readonly string[] }>();
    const current = requested === undefined ? compileP4StreamView(await this.readFixedStreamView(name, scope, insensitive, client, labels)) : undefined;
    let candidates: readonly string[];
    if (current) {
      const specs = [...new Set(current.sourceSpecs.map(spec => intersectP4Pattern(spec, scope)).filter((spec): spec is string => !!spec))];
      if (specs.length === 0) throw new P4ReviewTargetError("target_not_found", "The P4 stream has no source in the authorized depot.");
      if (specs.length > 48 || specs.join(" ").length > 12000) throw new Error("The P4 stream source selector is too broad.");
      const { stdout } = await this.runP4(["-ztag", "-Mj", "changes", "-m", String(p4StreamCandidateLimit), "-s", "submitted", ...specs]);
      if (Buffer.byteLength(stdout) > 512 * 1024) throw new Error("P4 stream changelist enumeration was too large.");
      const changes = stdout.split(/\r?\n/u).filter(line => line.trim()).map(readP4ReviewRecord).filter(record => record !== null);
      if (!changes.every(record => p4FixedNumber(record.change) && record.status === "submitted")) {
        throw new Error("P4 returned an invalid stream changelist listing.");
      }
      candidates = [...new Set(changes.map(record => record.change as string))]
        .sort((first, second) => Number(second) - Number(first));
    } else {
      candidates = [requested!];
    }
    for (const head of candidates.slice(0, p4StreamCandidateLimit)) {
      const description = await this.inspectFixed("describe", "-s", head);
      if (description?.change !== head || description.status !== "submitted") continue;
      const stream = await this.readFixedStreamView(name, scope, insensitive, client, labels, head);
      const view = compileP4StreamView(stream);
      const files = new Map<string, FixedP4ReviewFile>();
      for (const [tag, depotPath] of Object.entries(description)) {
        const index = /^depotFile(\d+)$/u.exec(tag)?.[1];
        if (index === undefined || !exactP4DepotPath(depotPath) || !depotPath.startsWith(`${scope}/`)) continue;
        const revision = Number(head);
        const file = exactP4RevisionFile(description, index, depotPath, "");
        if (current && !(await this.visibleStreamReviewPaths(current, scope, revision, file)).length) continue;
        for (const path of await this.visibleStreamReviewPaths(view, scope, revision, file)) {
          const local = normalizeChangedPath(this.repositoryDir, path);
          const existing = files.get(insensitive ? local.toLowerCase() : local);
          if (existing) throw new Error("P4 stream files collide in the workspace.");
          files.set(insensitive ? local.toLowerCase() : local, { ...file, path: local });
        }
      }
      if (files.size === 0) continue;
      const included = new Set(this.applyFilters([...files.values()].map(file => file.path)));
      return { head, stream, files: [...files.values()].filter(file => included.has(file.path)) };
    }
    if (candidates.length >= p4StreamCandidateLimit) throw new Error("P4 stream candidate budget was exhausted.");
    throw new P4ReviewTargetError("target_not_found", "No submitted changelist modified files visible in the authorized stream.");
  }

  private async streamFileAtPath(view: P4StreamMapping, scope: string, path: string, head: number):
    Promise<{ depotPath: string; revision: string; binary: boolean } | undefined> {
    for (const depotPath of view.candidates(path)) {
      if (!exactP4DepotPath(depotPath) || !depotPath.startsWith(`${scope}/`)) return undefined;
      const cap = view.changeLimit(depotPath, head);
      if (!cap || cap < 1) continue;
      const file = await this.inspectFixed("files", "-e", `${depotPath}@${cap}`);
      if (file === null) continue;
      if (typeof file.depotFile !== "string" || !file.depotFile.startsWith(`${scope}/`) || !exactP4DepotPath(file.depotFile) ||
          !view.samePath(depotPath, file.depotFile) || !p4FixedNumber(file.rev) || !p4FixedNumber(file.change) ||
          Number(file.change) > cap || typeof file.type !== "string") throw new Error("P4 did not return the pinned stream file.");
      return { depotPath: file.depotFile, revision: file.rev, binary: isP4NonTextType(file.type) };
    }
    return undefined;
  }

  private async visibleStreamReviewPaths(view: P4StreamMapping, scope: string, head: number, file: FixedP4ReviewFile): Promise<string[]> {
    if (view.changeLimit(file.depotPath, head) !== head) return [];
    const result: string[] = [];
    for (const path of view.pathsFor(file.depotPath)) {
      if (view.candidates(path).length === 1) {
        result.push(path);
        continue;
      }
      const deleted = isP4DeleteAction(file.action);
      const visible = await this.streamFileAtPath(view, scope, path, deleted ? head - 1 : head);
      if (visible && view.samePath(visible.depotPath, file.depotPath)) result.push(path);
    }
    return result;
  }

  private async verifyFixedReviewTarget(target: FixedP4ReviewTarget, checkDepotType = false):
    Promise<{ bound: string; depot: string; view?: P4StreamMapping }> {
    const bound = this.depot?.replace(/\/\.\.\.$/u, "").replace(/\/+$/u, "");
    const depot = target.depotScope.replace(/\/\.\.\.$/u, "");
    if (!this.port || target.server !== this.port || !exactP4DepotPath(bound) || !exactP4DepotPath(depot) ||
        (depot !== bound && !depot.startsWith(`${bound}/`)) || !p4FixedNumber(target.head)) {
      throw new P4ReviewTargetError("invalid_target", "The fixed P4 target does not match this adapter.");
    }
    const stream = target.stream;
    if (stream && (!exactP4DepotPath(stream.name) || (stream.name !== bound && !stream.name.startsWith(`${bound}/`)) || depot !== bound)) {
      throw new P4ReviewTargetError("invalid_target", "The fixed stream is outside this authorized P4 depot.");
    }
    if ((checkDepotType || stream) && (await this.fixedDepotType(depot)) !== (stream ? "stream" : "local")) {
      throw new P4ReviewTargetError("source_unavailable", "The fixed review depot type has changed.");
    }
    const info = await this.inspectFixed("info", "-s");
    const serverId = typeof info?.serverID === "string" && info.serverID !== "" ? info.serverID : null;
    if (typeof info?.serverAddress !== "string" || serverId !== target.serverId ||
        (stream && info.caseHandling !== (stream.insensitive ? "insensitive" : "sensitive"))) {
      throw new P4ReviewTargetError("source_unavailable", "The fixed P4 source identity has changed.");
    }
    const view = stream ? compileP4StreamView(stream) : undefined;
    for (const file of target.files) {
      if (!exactP4DepotPath(file.depotPath) || !file.depotPath.startsWith(`${depot}/`) ||
          (view ? !view.pathsFor(file.depotPath).some(path => normalizeChangedPath(this.repositoryDir, path) === file.path) ||
            view.changeLimit(file.depotPath, Number(target.head)) !== Number(target.head)
            : normalizeChangedPath(this.repositoryDir, file.depotPath.slice(bound.length + 1)) !== file.path) ||
          !p4FixedNumber(file.headRevision) || typeof file.binary !== "boolean" || (file.baseRevision !== null &&
            (!p4FixedNumber(file.baseRevision) || Number(file.baseRevision) !== Number(file.headRevision) - 1))) {
        throw new P4ReviewTargetError("invalid_target", "A fixed P4 file is outside its captured scope or revision range.");
      }
    }
    return { bound, depot, ...(view ? { view } : {}) };
  }

  /** Read only the exact file revisions captured by the admitted changelist. */
  async diffFixedReviewTarget(target: FixedP4ReviewTarget): Promise<ParsedDiff> {
    return this.diffFixedReviewFiles(target.files, () => this.verifyFixedReviewTarget(target));
  }

  private async diffFixedReviewFiles(files: readonly FixedP4ReviewFile[], verify?: () => Promise<unknown>): Promise<ParsedDiff> {
    try {
      await verify?.();
      const patch: string[] = [];
      for (const file of files) {
        const deleted = isP4DeleteAction(file.action);
        if (deleted || file.baseRevision === null) {
          const revision = deleted ? file.baseRevision : file.headRevision;
          if (revision === null) throw new P4ReviewTargetError("invalid_target", "A deleted P4 file lacks its previous revision.");
          if (file.binary) {
            appendSyntheticUnifiedHeaders(patch, file.path, file.action);
          } else {
            const printed = await this.runP4(["print", "-q", `${file.depotPath}#${revision}`]);
            appendEndpointContentEntry(patch, file.path, deleted ? "delete" : "add", printed.stdout);
          }
          continue;
        }
        const base = `${file.depotPath}#${file.baseRevision}`;
        const head = `${file.depotPath}#${file.headRevision}`;
        const description = await this.runP4(["diff2", "-Od", "-q", base, head]);
        const blocks = parseP4Diff2Pairs(description.stdout, file.baseRevision, file.headRevision);
        appendSyntheticUnifiedHeaders(patch, file.path, file.action);
        if (blocks.some(block => block.kind === "content")) {
          const unified = await this.runP4(["diff2", "-u", base, head]);
          const hunks = parseP4Diff2Unified(unified.stdout, file.baseRevision, file.headRevision).get(file.depotPath);
          if (!hunks) throw new Error("P4 did not return the captured revision pair.");
          patch.push(...hunks);
        }
      }
      return parseUnifiedDiff(patch.join("\n"));
    } catch (error) {
      if (error instanceof P4ReviewTargetError) throw error;
      throw new P4ReviewTargetError("source_unavailable", "The configured P4 source could not read the fixed file revisions.");
    }
  }

  /** Use submitted file revisions for changed files, and the admitted snapshot for related files. */
  forFixedReviewTarget(target: FixedP4ReviewTarget, beforeRead?: () => Promise<void>): VcsAdapter & Pick<P4VcsAdapter, "diff"> {
    let scope: Awaited<ReturnType<P4VcsAdapter["verifyFixedReviewTarget"]>>;
    const byPath = new Map(target.files.map(file => [file.path, file]));
    const files = [...byPath.keys()];
    const baseRevision = String(Number(target.head) - 1);
    const range = { baseRevision, headRevision: target.head, files };
    const select = (selected: ChangeRange) => {
      const requested = new Set(selected.files);
      return target.files.filter(file => requested.has(file.path));
    };
    const read = async <T>(operation: () => Promise<T>): Promise<T> => {
      await beforeRead?.();
      scope ??= await this.verifyFixedReviewTarget(target, true);
      return operation();
    };
    const specFor = async (path: string) => {
      const version = byPath.get(path);
      if (version) {
        if (isP4DeleteAction(version.action) || version.binary) return undefined;
        return `${version.depotPath}#${version.headRevision}`;
      }
      if (scope.view) {
        if (!this.applyFilters([path]).length) {
          throw new P4ReviewTargetError("invalid_target", "P4 context is outside the fixed review scope.");
        }
        const storagePath = path.replace(/%(?!25|2a|23|40)/giu, "%25").replaceAll("@", "%40").replaceAll("#", "%23").replaceAll("*", "%2A");
        const file = await this.streamFileAtPath(scope.view, scope.depot, storagePath, Number(target.head));
        return file && !file.binary ? `${file.depotPath}#${file.revision}` : undefined;
      }
      const literal = path.replaceAll("%", "%25").replaceAll("@", "%40").replaceAll("#", "%23").replaceAll("*", "%2A");
      const depotPath = `${scope.bound}/${literal}`;
      if (!exactP4DepotPath(depotPath) || !depotPath.startsWith(`${scope.depot}/`) || !this.applyFilters([path]).length) {
        throw new P4ReviewTargetError("invalid_target", "P4 context is outside the fixed review scope.");
      }
      return `${depotPath}@${target.head}`;
    };
    const materialize = async (path: string, root: string) => {
      const spec = await specFor(path);
      if (!spec) return undefined;
      const content = (await this.runP4(["print", "-q", spec])).stdout;
      const destination = join(root, normalizeChangedPath(root, path));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, content, "utf8");
      return content;
    };
    return {
      kind: "p4",
      fixedEvidenceRevision: target.head,
      ...(beforeRead ? { authorizeCachedContext: beforeRead } : {}),
      listChanges: () => read(async () => range),
      diff: selected => read(() => this.diffFixedReviewFiles(select(selected))),
      fetchScoped: (selected, workspace) => read(async () => {
        const rootDir = resolve(workspace.sourceDir);
        const fetchedFiles: string[] = [];
        for (const file of select(selected)) {
          if (await materialize(file.path, rootDir) !== undefined) fetchedFiles.push(file.path);
        }
        return { workspaceId: workspace.id, rootDir, fetchedFiles };
      }),
      fetchExtraContext: (request, workspace) => read(async () => {
        const root = resolve(workspace.sourceDir);
        const path = normalizeChangedPath(root, request.path);
        const content = await materialize(path, root);
        if (content === undefined) throw new P4ReviewTargetError("target_not_found", "P4 context has no text at the fixed revision.");
        return { path, content: selectLineRange(content, request.startLine, request.endLine) };
      }),
      fetchAttribution: (request, workspace) => read(async () => {
        const path = normalizeChangedPath(resolve(workspace.sourceDir), request.path);
        const spec = await specFor(path);
        return spec ? this.attributePath(request, path, spec) : { path, status: "not_found", entries: [] };
      }),
      fetchRevisionCommittedAt: () => read(() => this.fetchRevisionCommittedAt(target.head)),
      listReviewCommitMetadataPage: query => read(async () => {
        const page = await this.listCommitMetadataPage({ ...query, scopeRef: target.depotScope, baseRevision, headRevision: target.head });
        return { ...page, records: page.records.map(record => ({ ...record, changedPaths: files })) };
      }),
    };
  }

  private buildEnv(): Readonly<Record<string, string>> | undefined {
    return this.password ? { P4PASSWD: this.password } : undefined;
  }

  private async runP4Once(args: readonly string[]): Promise<P4CommandResult> {
    const baseArgs = this.buildBaseArgs();
    return this.p4([...baseArgs, ...args], this.buildEnv());
  }

  private async runP4(args: readonly string[]): Promise<P4CommandResult> {
    return withTransientIoRetry(async () => {
      let trustRetried = false;
      let clientRecreated = false;
      for (;;) {
        try {
          return await this.runP4Once(args);
        } catch (error) {
          if (isP4TrustError(error) && !trustRetried) {
            trustRetried = true;
            await this.trust();
            continue;
          }

          if (this.clientWorkspace && !clientRecreated && isP4ClientUnknownError(error, this.clientWorkspace)) {
            clientRecreated = true;
            await this.recreateClientWorkspace();
            continue;
          }

          if (!this.password || this.loginAttempted || !isP4AuthenticationError(error)) {
            throw error;
          }

          await this.login();
        }
      }
    }, {
      isRetryable: isP4RetryableError,
      onRetry: (error, nextAttempt, delayMs) => {
        console.warn(JSON.stringify({
          level: "warn",
          msg: "transient p4 network failure; retrying",
          command: args[0],
          nextAttempt,
          delayMs,
          error: getErrorText(error).slice(0, 300),
        }));
      },
    });
  }

  private async trust(): Promise<void> {
    console.warn(JSON.stringify({
      level: "warn",
      msg: "p4 server fingerprint untrusted; running p4 trust -y",
      port: this.port,
      user: this.user,
    }));
    try {
      await this.p4([...this.buildBaseArgs(), "trust", "-y"], this.buildEnv());
    } catch (error) {
      if (!isP4FingerprintChangedError(error)) {
        throw error;
      }
      console.warn(JSON.stringify({
        level: "warn",
        msg: "p4 fingerprint changed; forcing replacement with p4 trust -y -f",
        port: this.port,
        user: this.user,
      }));
      await this.p4([...this.buildBaseArgs(), "trust", "-y", "-f"], this.buildEnv());
    }
  }

  private buildClientSpec(client: string): string {
    const depotBase = this.depot?.replace(/\/+$/u, "") ?? "";
    const viewDepot = depotBase.startsWith("//") ? depotBase : "//depot";
    const lines = [
      `Client: ${client}`,
      ...(this.user ? [`Owner: ${this.user}`] : []),
      "Description: Auto-created by AICR for read-only analysis.",
      `Root: ${this.repositoryDir}`,
      "Options: noallwrite noclobber nocompress unlocked nomodtime normdir",
      "LineEnd: local",
      "View:",
      `\t${viewDepot}/... //${client}/...`,
      "",
    ];
    return lines.join("\n");
  }

  private async recreateClientWorkspace(): Promise<void> {
    const client = this.clientWorkspace;
    if (!client) {
      return;
    }
    console.warn(JSON.stringify({
      level: "warn",
      msg: "p4 client workspace unknown on server; recreating via p4 client -i",
      port: this.port,
      user: this.user,
      client,
    }));
    await this.p4Stdin(
      [...this.buildBaseArgs(), "client", "-i"],
      this.buildClientSpec(client),
      this.buildEnv(),
    );
  }

  async login(): Promise<void> {
    if (!this.password) return;
    try {
      await this.p4Login(this.buildBaseArgs(), this.password, this.buildEnv());
    } catch (error) {
      if (!isP4TrustError(error)) {
        throw error;
      }
      await this.trust();
      await this.p4Login(this.buildBaseArgs(), this.password, this.buildEnv());
    }
    this.loginAttempted = true;
  }

  async listChanges(ev: ReviewEvent): Promise<ChangeRange> {
    const changeNumber = ev.headSha;
    if (!changeNumber) {
      throw new RangeError("P4 listChanges requires headSha (changelist number).");
    }

    if (ev.baseSha && ev.baseSha !== changeNumber) {
      const blocks = await this.listBatchDiffBlocks(ev.baseSha, changeNumber);
      return {
        baseRevision: ev.baseSha,
        headRevision: changeNumber,
        files: this.applyFilters(blocks.map((block) => this.toLocalPath(block.depotPath))),
      };
    }

    const eventFiles = ev.changedFiles
      ? ev.changedFiles.map((f) => this.toLocalPath(f))
      : undefined;

    if (eventFiles && eventFiles.length > 0) {
      const filtered = this.applyFilters(eventFiles);
      return {
        headRevision: changeNumber,
        ...(ev.baseSha ? { baseRevision: ev.baseSha } : {}),
        files: filtered,
      };
    }

    try {
      const result = await this.runP4([
        "describe",
        "-s",
        changeNumber,
      ]);
      const files = this.parseDescribeOutput(result.stdout);
      const filtered = this.applyFilters(files);

      return {
        headRevision: changeNumber,
        ...(ev.baseSha ? { baseRevision: ev.baseSha } : {}),
        files: filtered,
      };
    } catch (error) {
      if (isP4RetryableError(error)) {
        throw error;
      }
      console.warn(JSON.stringify({
        level: "warn",
        msg: "p4 describe -s failed in listChanges",
        changeNumber,
        error: error instanceof Error ? error.message : String(error),
      }));
      return {
        headRevision: changeNumber,
        ...(ev.baseSha ? { baseRevision: ev.baseSha } : {}),
        files: eventFiles ?? [],
      };
    }
  }

  async fetchScoped(range: ChangeRange, ws: WorkspaceRef): Promise<ScopedTree> {
    const workspaceSourceDir = resolve(ws.sourceDir);
    const fetchedFiles: string[] = [];
    const revision = range.headRevision;

    if (!revision) {
      return {
        workspaceId: ws.id,
        rootDir: workspaceSourceDir,
        fetchedFiles,
      };
    }

    for (const filePath of range.files) {
      const normalizedPath = this.toLocalPath(filePath);
      const safeLocalPath = normalizeChangedPath(workspaceSourceDir, normalizedPath);
      const destinationPath = join(workspaceSourceDir, safeLocalPath);
      let depotPath = filePath.startsWith("//") ? filePath : normalizedPath;
      if (this.depot && !depotPath.startsWith("//")) {
        const depotBase = this.depot.replace(/\/+$/u, "");
        depotPath = `${depotBase}/${normalizedPath.replace(/^\/+/u, "")}`;
      }

      try {
        await rm(destinationPath, { recursive: true, force: true });
        const result = await this.runP4([
          "print",
          "-q",
          `${depotPath}@${revision}`,
        ]);

        await mkdir(dirname(destinationPath), { recursive: true });
        await writeFile(destinationPath, result.stdout, "utf8");
        fetchedFiles.push(safeLocalPath);
      } catch (error) {
        const errorText = getErrorText(error);
        if (isP4NoSuchFileError(error)) {
          // The file is genuinely gone at this revision (e.g. deleted and
          // re-added later); skipping it is correct.
          console.warn(JSON.stringify({
            level: "warn",
            msg: "p4 print failed: file not found at revision",
            depotPath: `${depotPath}@${revision}`,
            localPath: normalizedPath,
            error: errorText.slice(0, 500),
          }));
          continue;
        }
        // Anything else (network failures after retries, auth, permission)
        // must fail the run visibly instead of yielding a hollow review over
        // missing content.
        throw error;
      }
    }

    return {
      workspaceId: ws.id,
      rootDir: workspaceSourceDir,
      fetchedFiles,
    };
  }

  bindSubmittedContext(revision: string, depot: string) {
    const bound = this.depot?.replace(/\/+$/u, "");
    if (!this.port || !exactP4DepotPath(bound) || bound !== depot.replace(/\/+$/u, "") || !p4FixedNumber(revision)) return;
    let verified: Promise<unknown> | undefined;
    const file = (path: string) => {
      const literal = path.replaceAll("%", "%25").replaceAll("@", "%40").replaceAll("#", "%23").replaceAll("*", "%2A");
      const target = bound + "/" + literal;
      if (!exactP4DepotPath(target) || !this.applyFilters([path]).length) throw new RangeError("P4 context outside the submitted scope.");
      return target;
    };
    return {
      read: async (path: string, startLine?: number, endLine?: number) => {
        const target = file(path);
        await (verified ??= this.describeSource(revision));
        const result = await this.runP4(["print", "-q", target + "@" + revision]);
        return selectLineRange(result.stdout, startLine, endLine);
      },
      authorize: async (path: string) => {
        const target = file(path);
        const grant = (await this.runP4(["protects", "-m", target])).stdout.trim();
        if (!["read", "open", "write", "admin", "super"].includes(grant)) throw new Error("P4 context read access could not be confirmed.");
      },
    };
  }

  async fetchExtraContext(req: ExtraContextRequest, ws: WorkspaceRef): Promise<ExtraContextResult> {
    const workspaceSourceDir = resolve(ws.sourceDir);
    const requestedLocalPath = this.toLocalPath(req.path);
    const normalizedPath = normalizeChangedPath(workspaceSourceDir, requestedLocalPath);
    const destinationPath = join(workspaceSourceDir, normalizedPath);
    let content: string;

    try {
      content = await readFile(destinationPath, "utf8");
    } catch (error) {
      if (!isFileNotFoundError(error) || !req.revision) {
        throw error;
      }

      const depotPath = this.toDepotPrintPath(req.path, normalizedPath);
      const result = await this.runP4([
        "print",
        "-q",
        `${depotPath}@${req.revision}`,
      ]);
      content = result.stdout;

      await mkdir(dirname(destinationPath), { recursive: true });
      await writeFile(destinationPath, content, "utf8");
    }

    return {
      path: normalizedPath,
      content: selectLineRange(content, req.startLine, req.endLine),
    };
  }

  async fetchAttribution(req: AttributionRequest, ws: WorkspaceRef): Promise<AttributionResult> {
    const workspaceSourceDir = resolve(ws.sourceDir);
    const requestedLocalPath = this.toLocalPath(req.path);
    const normalizedPath = normalizeChangedPath(workspaceSourceDir, requestedLocalPath);
    const depotPath = this.toDepotPrintPath(req.path, normalizedPath);
    const annotateTarget = req.revision ? `${depotPath}@${req.revision}` : depotPath;

    return this.attributePath(req, normalizedPath, annotateTarget);
  }

  private async attributePath(req: AttributionRequest, normalizedPath: string, annotateTarget: string): Promise<AttributionResult> {
    let annotateStdout: string;
    try {
      const result = await this.runP4(["annotate", "-c", annotateTarget]);
      annotateStdout = result.stdout;
    } catch (error) {
      if (isP4NoSuchFileError(error)) {
        return { path: normalizedPath, status: "not_found", entries: [] };
      }
      throw error;
    }

    const annotated = parseP4AnnotateForAttribution(annotateStdout);
    if (annotated.length === 0) {
      return { path: normalizedPath, status: "not_found", entries: [] };
    }

    const uniqueChangelists = Array.from(
      new Set(annotated.map((entry) => entry.revision).filter((value): value is string => Boolean(value))),
    );

    let describeMap: ReadonlyMap<string, P4DescribeAttribution> = new Map();
    if (uniqueChangelists.length > 0) {
      try {
        const describeResult = await this.runP4(["describe", "-s", ...uniqueChangelists]);
        describeMap = parseP4DescribeForAttribution(describeResult.stdout);
      } catch {
        // Best-effort: keep changelist-only attribution and mark partial.
      }
    }

    const merged = annotated.map((entry) => {
      const describe = entry.revision ? describeMap.get(entry.revision) : undefined;
      return buildAttributionEntry({
        line: entry.line,
        revision: entry.revision,
        author: describe?.author,
        summary: describe?.summary,
      });
    });

    const filtered = filterAttributionByLineRange(merged, req.startLine, req.endLine);
    if (filtered.length === 0) {
      return { path: normalizedPath, status: "not_found", entries: [] };
    }

    return {
      path: normalizedPath,
      status: determineAttributionStatus(filtered),
      entries: filtered,
    };
  }

  async diff(range: ChangeRange): Promise<ParsedDiff> {
    const revision = range.headRevision;
    if (!revision) {
      return { files: [] };
    }

    // Batch path (design §6.5/G03): a distinct base changelist means a
    // multi-CL batch. describe -du covers only the single head CL and
    // would drop earlier member CLs, so the net diff must come from the
    // endpoint file revisions via diff2.
    if (range.baseRevision && range.baseRevision !== revision) {
      return this.diffBatch(range.baseRevision, revision, range.files);
    }

    try {
      const result = await this.runP4([
        "describe",
        "-du",
        revision,
      ]);
      const parsed = this.parseP4DiffOutput(result.stdout);
      const filtered = this.filterDiffToRange(parsed, range.files);
      if (filtered.files.length === 0 && result.stdout.length > 0) {
        console.warn(JSON.stringify({
          level: "warn",
          msg: "p4 diff parsed empty but stdout was non-empty",
          revision,
          stdoutPreview: result.stdout.slice(0, 800).replaceAll("\n", " "),
          parsedFileCount: parsed.files.length,
          filterInputFiles: range.files,
          depot: this.depot,
        }));
      }
      return filtered;
    } catch (error) {
      if (isP4RetryableError(error)) {
        throw error;
      }
      console.warn(JSON.stringify({
        level: "warn",
        msg: "p4 describe -du failed",
        revision,
        error: getErrorText(error).slice(0, 500),
      }));
      return { files: [] };
    }
  }

  /**
   * Net diff of a batch over the configured depot scope (never `//...`).
   * Enumerate only differing headers with -Od -q; filter candidates before
   * reading per-file hunks or endpoint content. Verified against real p4d:
   * - `path@=N` is rejected ("A revision range cannot be used here"); the
   *   state-as-of-changelist syntax is `path@N`, and `@0` is the empty
   *   depot state before CL1.
   * - Default (non-`-u`) output enumerates every pair with `====` headers,
   *   including add/delete (`<none>` endpoint) and binary pairs; content
   *   differences follow in ed-script form.
   * - `-u` output carries unified hunks only for content-change pairs;
   *   add/delete/binary pairs are omitted entirely, so `-u` can never be
   *   the only source — a batch whose members only add files would
   *   otherwise look like "no changes" (design G03).
   * - Add/delete entries get their hunk synthesized from `p4 print` of the
   *   surviving endpoint revision (design §6: 按已核验动作和端点内容转换);
   *   binary or empty endpoints keep the hunkless header entry.
   * The enumeration is authoritative for both listChanges and the diff file
   * set/actions; per-file -u supplies only the selected text hunks.
   * Missing endpoint CLs, permission-hidden files, and transport failures
   * propagate — a failed batch read must never be mistaken for "no
   * changes".
   */
  private async diffBatch(
    baseRevision: string,
    headRevision: string,
    files: readonly string[],
  ): Promise<ParsedDiff> {
    const allowed = files.length > 0 ? new Set(files.map((file) => this.toLocalPath(file))) : undefined;
    const blocks = (await this.listBatchDiffBlocks(baseRevision, headRevision))
      .filter((block) => !allowed || allowed.has(this.toLocalPath(block.depotPath)));
    const unifiedLines: string[] = [];
    for (const block of blocks) {
      const localPath = this.toLocalPath(block.depotPath);
      if (block.kind === "content") {
        const unified = await this.runP4([
          "diff2", "-u", `${block.depotPath}@${baseRevision}`, `${block.depotPath}@${headRevision}`,
        ]);
        const hunks = parseP4Diff2Unified(unified.stdout, baseRevision, headRevision).get(block.depotPath);
        if (!hunks) {
          throw new Error(
            `p4 diff2 @${baseRevision}..@${headRevision} inconsistency: content pair "${block.depotPath}" missing from -u output.`,
          );
        }
        unifiedLines.push(`diff --git a/${localPath} b/${localPath}`);
        unifiedLines.push(`--- a/${localPath}`);
        unifiedLines.push(`+++ b/${localPath}`);
        unifiedLines.push(...hunks);
        continue;
      }
      if (block.action === "add" || block.action === "delete") {
        const endpointRevision = block.action === "add" ? headRevision : baseRevision;
        const printed = await this.runP4(["print", "-q", `${block.depotPath}@${endpointRevision}`]);
        appendEndpointContentEntry(unifiedLines, localPath, block.action, printed.stdout);
        continue;
      }
      appendSyntheticUnifiedHeaders(unifiedLines, localPath, block.action);
    }
    return this.filterDiffToRange(parseUnifiedDiff(unifiedLines.join("\n")), files);
  }

  private async listBatchDiffBlocks(baseRevision: string, headRevision: string): Promise<P4Diff2Block[]> {
    if (!/^\d+$/u.test(baseRevision) || !/^\d+$/u.test(headRevision)) {
      throw new RangeError(
        `P4 batch diff requires numeric changelist endpoints, got base "${baseRevision}" head "${headRevision}".`,
      );
    }
    const depotBase = this.depot?.replace(/\/+$/u, "");
    if (!depotBase) {
      throw new RangeError(
        "P4 batch diff requires a configured depot scope (options.depot); refusing to diff2 the whole server.",
      );
    }
    const scope = `${depotBase}/...`;
    // A large depot's identical headers alone can exceed maxBuffer. Enumerate
    // differing headers only, then fetch content after candidate filtering.
    const enumerated = await this.runP4(["diff2", "-Od", "-q", `${scope}@${baseRevision}`, `${scope}@${headRevision}`]);
    return parseP4Diff2Pairs(enumerated.stdout, baseRevision, headRevision);
  }

  private parseDescribeOutput(stdout: string): string[] {
    const files: string[] = [];
    const lines = stdout.split(/\r?\n/u);
    const filePattern = /^\.{3}\s+(\/\/[^#]+)#\d+\s+(add|edit|delete|integrate|branch|move\/add|move\/delete)/u;

    for (const line of lines) {
      const match = filePattern.exec(line.trim());
      if (match) {
        const depotFile = match[1];
        if (depotFile) {
          const localPath = this.depotToLocalPath(depotFile);
          if (localPath) {
            files.push(localPath);
          }
        }
      }
    }

    return files;
  }


  private depotToLocalPath(depotPath: string): string | undefined {
    const depotBase = this.depot?.replace(/\/+$/u, "") ?? "";
    if (depotBase && depotPath.startsWith(`${depotBase}/`)) {
      return normalizePath(depotPath.slice(depotBase.length + 1));
    }

    const match = /\/\/([^/]+)\/(.+)/u.exec(depotPath);
    if (match?.[2]) {
      return normalizePath(match[2]);
    }

    return normalizePath(depotPath);
  }

  private toLocalPath(path: string): string {
    if (path.startsWith("//")) {
      return this.depotToLocalPath(path) ?? normalizePath(path);
    }

    return normalizePath(path);
  }

  private toDepotPrintPath(requestPath: string, localPath: string): string {
    if (requestPath.startsWith("//")) {
      const depotBase = this.depot?.replace(/\/+$/u, "");
      if (depotBase && requestPath !== depotBase && !requestPath.startsWith(`${depotBase}/`)) {
        throw new RangeError("path must stay within the configured P4 depot path.");
      }

      return requestPath;
    }

    if (!this.depot) {
      return localPath;
    }

    const depotBase = this.depot.replace(/\/+$/u, "");
    return `${depotBase}/${localPath.replace(/^\/+/u, "")}`;
  }

  private collectDescribeActions(lines: readonly string[]): ReadonlyMap<string, string> {
    const actions = new Map<string, string>();
    const filePattern = /^\.{3}\s+(\/\/[^#]+)#\d+\s+(\S+)/u;

    for (const line of lines) {
      const match = filePattern.exec(line.trim());
      if (!match) {
        continue;
      }

      const depotFile = match[1];
      const action = match[2];
      if (!depotFile || !action) {
        continue;
      }

      const localPath = this.depotToLocalPath(depotFile);
      if (localPath) {
        actions.set(localPath, action);
      }
    }

    return actions;
  }

  private filterDiffToRange(diff: ParsedDiff, files: readonly string[]): ParsedDiff {
    if (files.length === 0) {
      return diff;
    }

    const allowed = new Set(files.map((file) => this.toLocalPath(file)));
    return {
      files: diff.files.filter((file) =>
        [file.newPath, file.oldPath]
          .filter((path): path is string => Boolean(path))
          .some((path) => allowed.has(normalizePath(path))),
      ),
    };
  }

  private parseP4DiffOutput(stdout: string): ParsedDiff {
    const unifiedLines: string[] = [];
    const lines = stdout.split(/\r?\n/u);
    const describeActions = this.collectDescribeActions(lines);
    let inDiff = false;
    let oldIsDevNull = false;
    let pendingLocalPath: string | undefined;
    let pendingAction: string | undefined;

    for (const line of lines) {
      const separatorMatch = /^==== (\/\/[^#\s]+)(?:#\d+)?\s+.*====$/u.exec(line);
      if (separatorMatch?.[1]) {
        inDiff = false;
        oldIsDevNull = false;
        pendingLocalPath = this.depotToLocalPath(separatorMatch[1]) ?? normalizePath(separatorMatch[1]);
        pendingAction = describeActions.get(pendingLocalPath);
        continue;
      }

      const headerMatch = /^--- ((?:\/\/|\/)[^#\s]+)(?:#\d+)?(?:\s|####|$)/u.exec(line);
      if (headerMatch && !inDiff) {
        inDiff = true;
        oldIsDevNull = isDevNullPath(headerMatch[1]!);
        if (!oldIsDevNull) {
          const localPath = this.depotToLocalPath(headerMatch[1]!) ?? normalizePath(headerMatch[1]!);
          unifiedLines.push(`diff --git a/${localPath} b/${localPath}`);
          unifiedLines.push(`--- a/${localPath}`);
        }
        continue;
      }

      if (inDiff && /^\+\+\+ /u.test(line)) {
        if (/^\+\+\+ \/dev\/null/u.test(line) || /^\+\+\+ \/\/dev\/null\b/u.test(line)) {
          unifiedLines.push("+++ /dev/null");
        } else {
          const plusMatch = /^\+\+\+ ((?:\/\/|\/)[^#\s]+)(?:#\d+)?(?:\s|####|$)/u.exec(line);
          if (plusMatch?.[1]) {
            const localPath = this.depotToLocalPath(plusMatch[1]) ?? normalizePath(plusMatch[1]);
            if (oldIsDevNull) {
              unifiedLines.push(`diff --git a/${localPath} b/${localPath}`);
              unifiedLines.push("--- /dev/null");
              unifiedLines.push(`+++ b/${localPath}`);
            } else {
              unifiedLines.push(`+++ b/${localPath}`);
            }
          }
        }
        continue;
      }

      if (!inDiff && pendingLocalPath && /^@@ /u.test(line)) {
        appendSyntheticUnifiedHeaders(unifiedLines, pendingLocalPath, pendingAction);
        inDiff = true;
      }

      if (inDiff) {
        if (/^\d+[,\d]*[acd][,\d]*\d+$/u.test(line)) {
          continue;
        }
        if (line === "") {
          continue;
        }
        unifiedLines.push(line);
      }
    }

    return parseUnifiedDiff(unifiedLines.join("\n"));
  }

  /**
   * Bounded submitted-changelist metadata read for auto-commit scheduling
   * (design §6.1). The range `(base, head]` (or `(_, head]` without base)
   * is enumerated with one scope-limited `p4 changes -s submitted`, then
   * the page slice is read oldest-first; the cursor carries the last
   * emitted CL so the next page resumes at cursor+1 without overlap. CL
   * numbers are monotonic, so the padded CL is a globally sortable order
   * key. User and Client come from the changelist record itself (never
   * `-u`/`-c` filtered, never substituted); changed paths are an advisory
   * summary from one batched `p4 describe -s` under the byte budget.
   */
  async listReviewCommitMetadataPage(query: CommitMetadataQuery): Promise<CommitMetadataPage> {
    const scope = (this.depot ?? query.scopeRef).replace(/\/\.\.\.$/u, "").replace(/\/+$/u, "");
    const page = await this.listCommitMetadataPage({ ...query, scopeRef: scope,
      baseRevision: query.baseRevision ?? String(BigInt(query.headRevision) - 1n) });
    return { ...page, records: page.records.map(record => ({ ...record,
      changedPaths: this.applyFilters(record.changedPaths.filter(path => path.startsWith(`${scope}/`))
        .map(path => path.slice(scope.length + 1))) })) };
  }

  async listCommitMetadataPage(query: CommitMetadataQuery): Promise<CommitMetadataPage> {
    if (!/^\/\//u.test(query.scopeRef)) {
      throw new RangeError(`P4 metadata scope "${query.scopeRef}" must be a depot path (//...).`);
    }
    if (!/^\d+$/u.test(query.headRevision)) {
      throw new RangeError(`P4 metadata headRevision "${query.headRevision}" must be a changelist number.`);
    }
    if (query.baseRevision !== undefined && !/^\d+$/u.test(query.baseRevision)) {
      throw new RangeError(`P4 metadata baseRevision "${query.baseRevision}" must be a changelist number.`);
    }
    if (query.maxRecords < 1) {
      throw new RangeError("P4 metadata maxRecords must be at least 1.");
    }

    let rangeBase = query.baseRevision;
    if (query.cursor !== undefined) {
      if (!/^\d+$/u.test(query.cursor)) {
        throw new RangeError(`Invalid P4 metadata cursor "${query.cursor}".`);
      }
      // Resume after the last emitted CL: the cursor becomes the exclusive
      // lower endpoint, so the next page starts at cursor+1 with no overlap.
      rangeBase = query.cursor;
    }

    if (rangeBase !== undefined && Number(rangeBase) >= Number(query.headRevision)) {
      return { vcs: "p4", records: [], status: "complete" };
    }

    // Real p4d rejects a bare depot path with a revision range
    // ("//depot - must refer to client ... or a depot"); the range needs a
    // wildcard filespec (verified against p4d 2025.1).
    const scopeBase = query.scopeRef.replace(/\/\.\.\.$/u, "").replace(/\/+$/u, "");
    const range = rangeBase !== undefined
      ? `${scopeBase}/...@>${rangeBase},@<=${query.headRevision}`
      : `${scopeBase}/...@<=${query.headRevision}`;

    let listed: P4CommandResult;
    try {
      listed = await this.runP4(["changes", "-s", "submitted", "-m", String(P4_METADATA_ENUM_CAP), range]);
    } catch (error) {
      // Permission-hidden history, unreadable scopes, or transport/auth
      // failures are explicit blockers — never an empty range (design G08).
      return {
        vcs: "p4",
        records: [],
        status: "unavailable",
        unavailableReason: getErrorDiagnosticText(error).slice(0, 500),
      };
    }

    const enumerated = parseP4ChangesMetadata(listed.stdout);
    if (enumerated.length >= P4_METADATA_ENUM_CAP) {
      return {
        vcs: "p4",
        records: [],
        status: "unavailable",
        unavailableReason: `range ${range} exceeds the ${P4_METADATA_ENUM_CAP}-changelist enumeration cap`,
      };
    }
    // p4 changes lists newest-first; the page walks oldest-first.
    enumerated.reverse();
    const pageEntries = enumerated.slice(0, query.maxRecords);

    let pathsByChange: ReadonlyMap<string, readonly string[]> = new Map();
    if (pageEntries.length > 0 && query.maxBytes >= P4_METADATA_MIN_DESCRIBE_BYTES) {
      try {
        const described = await this.runP4(["describe", "-s", ...pageEntries.map((entry) => entry.change)]);
        pathsByChange = parseP4DescribeFilePaths(described.stdout);
      } catch {
        // changedPaths is advisory: a failed describe must not break
        // continuity or the recorded source fields.
      }
    }

    const records: CommitMetadataRecord[] = [];
    let bytes = 0;
    let budgetExhausted = false;
    for (const entry of pageEntries) {
      bytes += 160;
      const paths: string[] = [];
      if (!budgetExhausted) {
        for (const path of pathsByChange.get(entry.change) ?? []) {
          if (bytes + path.length + 16 > query.maxBytes) {
            budgetExhausted = true;
            break;
          }
          bytes += path.length + 16;
          paths.push(path);
        }
      }
      records.push({
        revision: entry.change,
        orderKey: entry.change.padStart(12, "0"),
        parents: [],
        ...(entry.user !== undefined ? { p4User: entry.user } : {}),
        ...(entry.client !== undefined ? { p4Client: entry.client } : {}),
        changedPaths: paths,
        ...(!pathsByChange.has(entry.change) || budgetExhausted ? { changedPathsComplete: false } : {}),
      });
    }

    const hasMore = enumerated.length > pageEntries.length;
    const last = records[records.length - 1];
    return {
      vcs: "p4",
      records,
      ...(hasMore && last ? { nextCursor: last.revision } : {}),
      status: hasMore ? "partial" : "complete",
    };
  }

  /**
   * Submit time of one changelist from `p4 -ztag describe -s` (`... time
   * <epoch-seconds>` — unambiguous, unlike the server-local text header).
   * Advisory: unknown changelists and unreadable output map to `undefined`.
   */
  async fetchRevisionCommittedAt(revision: string): Promise<string | undefined> {
    if (!/^\d+$/u.test(revision)) {
      return undefined;
    }
    try {
      const result = await this.runP4(["-ztag", "describe", "-s", revision]);
      if (!/^\.\.\. status submitted\r?$/mu.test(result.stdout)) {
        return undefined;
      }
      const match = /^\.\.\. time (\d+)\r?$/mu.exec(result.stdout);
      const epochSeconds = match?.[1];
      if (!epochSeconds) {
        return undefined;
      }
      return new Date(Number(epochSeconds) * 1000).toISOString();
    } catch {
      return undefined;
    }
  }

  private applyFilters(files: string[]): string[] {
    let result = filterFilesByWatchPath(files, this.watchPath);
    result = filterFilesByPatterns(result, this.includeCrFile, this.excludeCrFile);
    return result;
  }
}

export function createP4VcsAdapter(options: P4VcsAdapterOptions): P4VcsAdapter {
  return new P4VcsAdapter(options);
}
