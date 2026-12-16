import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { normalizeChangedPath, normalizePath, withTransientIoRetry, type ReviewEvent } from "@aicr/core";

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
  FixedSvnReviewTarget,
  ScopedTree,
  SvnReviewTarget,
  VcsAdapter,
  WorkspaceRef,
} from "./contracts.js";
import { SvnReviewTargetError } from "./contracts.js";
import { parseUnifiedDiff, type ParsedDiff } from "./diff.js";
import { filterFilesByPatterns, filterFilesByWatchPath } from "./path-filters.js";

export interface SvnCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type SvnCommandRunner = (args: readonly string[]) => Promise<SvnCommandResult>;

export interface SvnVcsAdapterOptions {
  readonly repositoryDir: string;
  readonly repositoryUrl?: string;
  readonly username?: string;
  readonly password?: string;
  readonly trustServerCert?: boolean;
  readonly nonInteractive?: boolean;
  readonly watchPath?: readonly string[];
  readonly includeCrFile?: readonly string[];
  readonly excludeCrFile?: readonly string[];
  readonly svn?: SvnCommandRunner;
}

const execFileAsync = promisify(execFile);

async function defaultSvnRunner(args: readonly string[]): Promise<SvnCommandResult> {
  const result = await execFileAsync("svn", [...args], {
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
  });

  return {
    stdout: String(result.stdout),
    stderr: String(result.stderr),
  };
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

function isUrlLike(value: string): boolean {
  try {
    const url = new URL(value);
    return ["http:", "https:", "svn:", "svn+ssh:", "file:"].includes(url.protocol);
  } catch {
    return false;
  }
}

const SVN_BLAME_LINE_RE = /^\s*(\d+)\s+(\S+)/u;

function isSvnBlameMissingError(error: unknown): boolean {
  const candidate = error as { readonly stdout?: unknown; readonly stderr?: unknown };
  const text = [
    error instanceof Error ? error.message : String(error),
    typeof candidate.stdout === "string" ? candidate.stdout : "",
    typeof candidate.stderr === "string" ? candidate.stderr : "",
  ].join("\n");

  return /(?:E160013|E200009|path not found|no such file|does not exist|not a working copy|is not under version control)/iu.test(
    text,
  );
}

export function parseSvnBlameForAttribution(stdout: string): AttributionEntry[] {
  const entries: AttributionEntry[] = [];
  let lineNumber = 0;

  for (const line of stdout.split(/\r?\n/u)) {
    const match = SVN_BLAME_LINE_RE.exec(line);
    if (!match) {
      continue;
    }

    lineNumber += 1;
    entries.push(
      buildAttributionEntry({
        line: lineNumber,
        revision: match[1],
        author: match[2],
      }),
    );
  }

  return entries;
}

function appendPathToRepositoryUrl(repositoryUrl: string, path: string): string {
  const base = repositoryUrl.replace(/\/+$/u, "");
  const suffix = normalizePath(path);
  return suffix ? `${base}/${suffix}` : base;
}

function stripRepositoryUrl(repositoryUrl: string | undefined, value: string): string | undefined {
  if (!repositoryUrl) {
    return undefined;
  }

  const base = repositoryUrl.replace(/\/+$/u, "");
  const candidate = value.replace(/\/+$/u, "");
  if (candidate === base) {
    return "";
  }

  if (candidate.startsWith(`${base}/`)) {
    return candidate.slice(base.length + 1);
  }

  return undefined;
}

function buildRevisionArgs(range: ChangeRange): string[] {
  if (range.baseRevision && range.headRevision) {
    return ["-r", `${range.baseRevision}:${range.headRevision}`];
  }

  if (range.headRevision) {
    return ["-c", range.headRevision];
  }

  throw new RangeError("SVN diff requires headRevision or a base/head revision pair.");
}

/** SVN's Git format uses repository-root paths and tab-delimited revision labels. */
function parseSvnDiff(patch: string, scopePath: string, repositoryDir: string): ParsedDiff {
  let inHeaders = false;
  const normalized = patch.split(/\r?\n/u).map(line => {
    if (line.startsWith("diff --git ")) inHeaders = true;
    if (line.startsWith("@@ ")) inHeaders = false;
    if (!inHeaders || (!line.startsWith("--- ") && !line.startsWith("+++ "))) return line;
    const label = /\t\((revision \d+|working copy|nonexistent)\)$/u.exec(line);
    if (!label) return line;
    return label[1] === "nonexistent" ? `${line.slice(0, 4)}/dev/null` : line.slice(0, label.index);
  }).join("\n");
  const relativePath = (path: string | undefined): string | undefined => {
    if (path === undefined) return undefined;
    if (scopePath && !path.startsWith(`${scopePath}/`)) {
      throw new RangeError("SVN diff path is outside the configured scope.");
    }
    return normalizeChangedPath(repositoryDir, scopePath ? path.slice(scopePath.length + 1) : path);
  };
  return { files: parseUnifiedDiff(normalized).files.map(({ oldPath, newPath, ...file }) => {
    const oldLocalPath = relativePath(oldPath);
    const newLocalPath = relativePath(newPath);
    return { ...file, ...(oldLocalPath !== undefined ? { oldPath: oldLocalPath } : {}),
      ...(newLocalPath !== undefined ? { newPath: newLocalPath } : {}) };
  }) };
}

function getSvnErrorText(error: unknown): string {
  const candidate = error as { readonly stdout?: unknown; readonly stderr?: unknown };
  return [
    error instanceof Error ? error.message : String(error),
    typeof candidate.stdout === "string" ? candidate.stdout : "",
    typeof candidate.stderr === "string" ? candidate.stderr : "",
  ].join("\n");
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/gu, (entity, body: string) => {
    switch (body) {
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const codePoint = body.startsWith("#x")
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
        return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : entity;
      }
    }
  });
}

interface SvnLogEntry {
  readonly revision: string;
  readonly author: string | undefined;
  /** Commit time (`svn:date`) normalized to ISO-8601 UTC; undefined when the revprop is unset. */
  readonly date: string | undefined;
  readonly paths: readonly string[];
}

/** Descriptor URLs are identities, never credential carriers. */
export function sanitizeSourceUrl(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:", "svn:", "svn+ssh:", "file:"].includes(url.protocol)) throw new Error("Unsupported SVN source URL");
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.href.replace(/\/$/u, "");
}

export function parseSvnSourceInfo(xml: string): Readonly<Record<string, string | null>> {
  if (Buffer.byteLength(xml, "utf8") > 256 * 1024 || /<!DOCTYPE|<!ENTITY/iu.test(xml)) throw new Error("Invalid SVN info XML");
  const entries = [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gu)];
  if (!/<info[\s>]/u.test(xml) || entries.length !== 1) throw new Error("Expected one SVN info entry");
  const body = entries[0]![1]!;
  const field = (content: string, name: string): string | null => {
    const matches = [...content.matchAll(new RegExp(`<${name}>([^<]*)<\\/${name}>`, "gu"))];
    if (matches.length > 1) throw new Error("Conflicting SVN source metadata");
    return matches[0]?.[1] ? decodeXmlEntities(matches[0][1]) : null;
  };
  const repositories = [...body.matchAll(/<repository>([\s\S]*?)<\/repository>/gu)];
  if (repositories.length > 1) throw new Error("Conflicting SVN repository metadata");
  const repository = repositories[0]?.[1] ?? "";
  const url = field(body, "url");
  const root = field(repository, "root");
  return { repository_url: url ? sanitizeSourceUrl(url) : null,
    repository_root: root ? sanitizeSourceUrl(root) : null, repository_uuid: field(repository, "uuid") };
}

/**
 * Normalizes the `svn log --xml` `<date>` value (`2026-09-01T00:00:00.000000Z`)
 * to canonical ISO-8601 UTC with millisecond precision. A malformed or missing
 * value maps to undefined rather than throwing.
 */
function normalizeSvnLogDate(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/u.exec(raw.trim());
  if (!match) {
    return undefined;
  }
  const millis = (match[2] ?? "0").padEnd(3, "0").slice(0, 3);
  const parsed = Date.parse(`${match[1]}.${millis}Z`);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

/**
 * Parses `svn log --xml -v` output. `svn:author` is unset on commits made
 * without an authenticated user; a missing, self-closing, or empty <author>
 * element maps to undefined — never a substituted default.
 */
function parseSvnLogMetadata(stdout: string): SvnLogEntry[] {
  const entries: SvnLogEntry[] = [];
  const logentryRe = /<logentry\b[^>]*\brevision="(\d+)"[^>]*>([\s\S]*?)<\/logentry>/gu;
  for (const match of stdout.matchAll(logentryRe)) {
    const body = match[2] ?? "";
    const authorMatch = /<author>([\s\S]*?)<\/author>/u.exec(body);
    const author = authorMatch ? decodeXmlEntities(authorMatch[1] ?? "") : undefined;
    const dateMatch = /<date>([\s\S]*?)<\/date>/u.exec(body);
    const paths: string[] = [];
    const pathsMatch = /<paths>([\s\S]*?)<\/paths>/u.exec(body);
    if (pathsMatch) {
      for (const pathMatch of (pathsMatch[1] ?? "").matchAll(/<path\b[^>]*>([\s\S]*?)<\/path>/gu)) {
        paths.push(decodeXmlEntities(pathMatch[1] ?? ""));
      }
    }
    entries.push({
      revision: match[1] ?? "",
      author: author !== undefined && author.length > 0 ? author : undefined,
      date: normalizeSvnLogDate(dateMatch?.[1]),
      paths,
    });
  }
  return entries;
}

function redactSvnSecret(text: string, secret: string | undefined): string {
  return secret ? text.replaceAll(secret, "***") : text;
}

function isFixedRevision(value: string): boolean {
  // Keep the accepted range portable across SVN clients with 32-bit revnums.
  return /^[1-9][0-9]{0,9}$/u.test(value) && Number(value) <= 2_147_483_647;
}

function fixedSvnBranchUrl(boundUrl: string, relativePath: string): string {
  const parts = relativePath.split("/");
  if (relativePath.length > 1024 || /[\\\p{Cc}]/u.test(relativePath) ||
      parts.some(part => part === "" || part === "." || part === "..")) {
    throw new SvnReviewTargetError("invalid_target", "Invalid configured SVN branch path.");
  }
  return `${boundUrl}/${parts.map(part => encodeURIComponent(part)).join("/")}`;
}

function isSvnPathAbsent(error: unknown): boolean {
  return /\b(?:W170000|E160006|E160013)\b/u.test(getSvnErrorText(error));
}

export class SvnVcsAdapter implements VcsAdapter {
  readonly kind = "svn" as const;

  private readonly repositoryDir: string;
  private readonly repositoryUrl: string | undefined;
  /**
   * Effective repository URL this adapter queries (options.repositoryUrl as
   * bound by the factory from the event repoRef — project-root scope URLs
   * included). Diagnostic surface for scope-routing correctness.
   */
  readonly boundScope: string | undefined;
  private readonly username: string | undefined;
  private readonly password: string | undefined;
  private readonly trustServerCert: boolean;
  private readonly nonInteractive: boolean;
  private readonly watchPath: readonly string[] | undefined;
  private readonly includeCrFile: readonly string[] | undefined;
  private readonly excludeCrFile: readonly string[] | undefined;
  private readonly svn: SvnCommandRunner;

  constructor(options: SvnVcsAdapterOptions) {
    this.repositoryDir = resolve(options.repositoryDir);
    this.repositoryUrl = options.repositoryUrl;
    this.boundScope = options.repositoryUrl;
    this.username = options.username;
    this.password = options.password;
    this.trustServerCert = options.trustServerCert ?? false;
    this.nonInteractive = options.nonInteractive ?? true;
    this.watchPath = options.watchPath;
    this.includeCrFile = options.includeCrFile;
    this.excludeCrFile = options.excludeCrFile;
    this.svn = options.svn ?? defaultSvnRunner;
  }

  private buildBaseArgs(): string[] {
    const args: string[] = [];
    if (this.nonInteractive) {
      args.push("--non-interactive");
    }
    if (this.trustServerCert) {
      args.push("--trust-server-cert");
    }
    if (this.username) {
      args.push("--username", this.username);
    }
    if (this.password) {
      args.push("--password", this.password, "--no-auth-cache");
    }
    return args;
  }

  private async runSvn(args: readonly string[]): Promise<SvnCommandResult> {
    return withTransientIoRetry(async () => {
      try {
        return await this.svn([...this.buildBaseArgs(), ...args]);
      } catch (error) {
        const source = error as { readonly stdout?: unknown; readonly stderr?: unknown };
        const sanitized = new Error(redactSvnSecret(error instanceof Error ? error.message : String(error), this.password));
        sanitized.name = error instanceof Error ? error.name : "Error";
        const target = sanitized as Error & Record<string, unknown>;
        if (typeof source.stdout === "string") {
          target.stdout = redactSvnSecret(source.stdout, this.password);
        }
        if (typeof source.stderr === "string") {
          target.stderr = redactSvnSecret(source.stderr, this.password);
        }
        throw sanitized;
      }
    });
  }

  async describeSource(revision: string): Promise<Readonly<Record<string, string | null>>> {
    if (!/^[1-9][0-9]*$/u.test(revision) || !this.repositoryUrl) throw new RangeError("SVN source requires a configured URL and numeric revision");
    const result = await this.runSvn(["info", "--xml", "-r", revision, `${this.repositoryUrl}@${revision}`]);
    const fields = parseSvnSourceInfo(result.stdout);
    if (fields.repository_url !== null && fields.repository_url !== sanitizeSourceUrl(this.repositoryUrl)) {
      throw new Error("SVN info URL conflicts with configured source");
    }
    return fields;
  }

  /** Resolve only a bound URL or its configured subdirectory against fixed SVN revisions. */
  async resolveFixedReviewTarget(target: SvnReviewTarget, expectedUuid?: string): Promise<FixedSvnReviewTarget> {
    if (!this.repositoryUrl) {
      throw new SvnReviewTargetError("source_unavailable", "SVN review requires a configured repository URL.");
    }
    if (target.kind === "revision" && !isFixedRevision(target.number)) {
      throw new SvnReviewTargetError("invalid_target", "SVN revision is outside the supported positive integer range.");
    }
    try {
      const boundUrl = sanitizeSourceUrl(this.repositoryUrl);
      const scopeUrl = target.kind === "branch" ? fixedSvnBranchUrl(boundUrl, target.relativePath) : boundUrl;
      let peg = target.kind === "branch" ? "HEAD" : target.number;
      const infoAt = async (revision: string): Promise<string> =>
        (await this.runSvn(["info", "--xml", "-r", revision, "--", `${scopeUrl}@${revision}`])).stdout;
      let info: string;
      try {
        info = await infoAt(peg);
      } catch (error) {
        if (!isSvnPathAbsent(error)) throw error;
        if (target.kind === "branch") {
          throw new SvnReviewTargetError("target_not_found", "The configured SVN branch is unavailable at HEAD.");
        }
        // The revision may itself delete the authorized scope. Its previous peg
        // establishes the repository identity without following the old name.
        peg = String(Number(target.number) - 1);
        try {
          info = await infoAt(peg);
        } catch (previousError) {
          if (!isSvnPathAbsent(previousError)) throw previousError;
          throw new SvnReviewTargetError("target_not_found", "SVN revision or configured path was not found.");
        }
      }
      const location = parseSvnSourceInfo(info);
      const repositoryRoot = location.repository_root;
      const repositoryUuid = location.repository_uuid;
      const scopePath = stripRepositoryUrl(repositoryRoot ?? undefined, scopeUrl);
      const pegRevision = /<entry\b[^>]*\brevision="(\d+)"/u.exec(info)?.[1];
      if (!repositoryRoot || !repositoryUuid || (expectedUuid !== undefined && expectedUuid !== repositoryUuid) ||
          location.repository_url !== scopeUrl || scopePath === undefined ||
          !pegRevision || (pegRevision !== "0" && !isFixedRevision(pegRevision)) || (peg !== "HEAD" && peg !== pegRevision)) {
        throw new SvnReviewTargetError("source_unavailable", "SVN source identity did not match the configured scope.");
      }
      let head: string | undefined;
      if (target.kind === "branch") {
        if (pegRevision !== "0") {
          const history = await this.runSvn([
            "log", "--xml", "--stop-on-copy", "--limit", "1", "-r", `${pegRevision}:1`, "--", `${scopeUrl}@${pegRevision}`,
          ]);
          head = parseSvnLogMetadata(history.stdout)[0]?.revision;
        }
      } else {
        head = target.number;
      }
      if (!head || !isFixedRevision(head)) {
        throw new SvnReviewTargetError("target_not_found", "The configured SVN path has no visible revision.");
      }
      const base = String(Number(head) - 1);
      const diff = await this.runSvn([
        "diff", "--summarize", "--xml", `--old=${scopeUrl}@${base}`, `--new=${scopeUrl}@${head}`, "--",
      ]);
      const files: string[] = [];
      const deletedFiles = new Set<string>();
      let visiblePaths = 0;
      for (const match of diff.stdout.matchAll(/<path\s+([^>]*)>([^<]*)<\/path>/gu)) {
        const url = decodeXmlEntities(match[2]!);
        const relative = stripRepositoryUrl(boundUrl, url);
        if (relative === undefined || stripRepositoryUrl(scopeUrl, url) === undefined) continue;
        visiblePaths++;
        if (/\bkind="file"/u.test(match[1]!) && relative !== "") {
          const path = normalizeChangedPath(this.repositoryDir, decodeURIComponent(relative));
          files.push(path);
          if (/\bitem="deleted"/u.test(match[1]!)) deletedFiles.add(path);
        }
      }
      if (visiblePaths === 0) {
        throw new SvnReviewTargetError("target_not_found", "This SVN revision has no visible changes in the configured path.");
      }
      const included = this.applyFilters(files);
      const deleted = included.filter(file => deletedFiles.has(file));
      return { vcs: "svn", repositoryUuid, repositoryRoot, scopeUrl, pegRevision, head, base, files: included,
        ...(deleted.length > 0 ? { deletedFiles: deleted } : {}) };
    } catch (error) {
      if (error instanceof SvnReviewTargetError) throw error;
      if (isSvnPathAbsent(error)) {
        throw new SvnReviewTargetError("target_not_found", "SVN revision or configured path was not found.");
      }
      throw new SvnReviewTargetError("source_unavailable", "The configured SVN source could not resolve this revision.", { cause: error });
    }
  }

  private async verifyFixedReviewTarget(target: FixedSvnReviewTarget): Promise<{ boundPath: string; prefix: string }> {
    const boundUrl = this.repositoryUrl && sanitizeSourceUrl(this.repositoryUrl);
    const boundPath = boundUrl && stripRepositoryUrl(target.repositoryRoot, boundUrl);
    const scope = boundUrl && stripRepositoryUrl(boundUrl, target.scopeUrl);
    if (!boundUrl || boundPath === undefined || scope === undefined || sanitizeSourceUrl(target.scopeUrl) !== target.scopeUrl || !isFixedRevision(target.head) ||
        !isFixedRevision(target.pegRevision) || target.base !== String(Number(target.head) - 1)) {
      throw new SvnReviewTargetError("invalid_target", "The fixed SVN target does not match this adapter.");
    }
    const info = await this.runSvn(["info", "--xml", "-r", target.pegRevision, "--", `${target.scopeUrl}@${target.pegRevision}`]);
    const source = parseSvnSourceInfo(info.stdout);
    if (source.repository_uuid !== target.repositoryUuid || source.repository_root !== target.repositoryRoot || source.repository_url !== target.scopeUrl) {
      throw new SvnReviewTargetError("source_unavailable", "The fixed SVN source identity has changed.");
    }
    return { boundPath: decodeURIComponent(boundPath), prefix: scope === "" ? "" : `${decodeURIComponent(scope)}/` };
  }

  /** Read the fixed two-tree diff, even when its scoped directory was removed. */
  async diffFixedReviewTarget(target: FixedSvnReviewTarget): Promise<ParsedDiff> {
    const { boundPath, prefix } = await this.verifyFixedReviewTarget(target);
    const files = this.applyFilters(target.files.map(file => normalizeChangedPath(this.repositoryDir, file)))
      .filter(file => file.startsWith(prefix) && file.length > prefix.length)
      .map(file => file.slice(prefix.length));
    if (files.length === 0) return { files: [] };
    const patch = await this.runSvn([
      "diff", "--git", `--old=${target.scopeUrl}@${target.base}`, `--new=${target.scopeUrl}@${target.head}`, "--", ...files,
    ]);
    return parseSvnDiff(patch.stdout, boundPath, this.repositoryDir);
  }

  /** Materialize API reviews from the admitted tree even if HEAD now has a different path. */
  forFixedReviewTarget(target: FixedSvnReviewTarget, beforeRead?: () => Promise<void>): VcsAdapter & Pick<SvnVcsAdapter, "diff"> {
    let prefix: string;
    const files = target.files.map(file => normalizeChangedPath(this.repositoryDir, file));
    const deleted = new Set(target.deletedFiles);
    const range = { baseRevision: target.base, headRevision: target.head, files };
    const selectedFiles = (selected: ChangeRange) => {
      const requested = new Set(selected.files);
      return files.filter(file => requested.has(file));
    };
    const read = async <T>(operation: () => Promise<T>): Promise<T> => {
      await beforeRead?.();
      prefix ??= (await this.verifyFixedReviewTarget(target)).prefix;
      return operation();
    };
    const specFor = (path: string) => {
      if (!path.startsWith(prefix) || path.length <= prefix.length || !this.applyFilters([path]).length) {
        throw new SvnReviewTargetError("invalid_target", "SVN context is outside the fixed review scope.");
      }
      // Address the operative tree directly to avoid following a later replacement.
      return `${fixedSvnBranchUrl(target.scopeUrl, path.slice(prefix.length))}@${target.head}`;
    };
    const materialize = async (path: string, root: string) => {
      const spec = specFor(path);
      const content = (await this.runSvn(["cat", "-r", target.head, "--", spec])).stdout;
      const destination = join(root, normalizeChangedPath(root, path));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, content, "utf8");
      return content;
    };
    return {
      kind: "svn",
      fixedEvidenceRevision: target.head,
      ...(beforeRead ? { authorizeCachedContext: beforeRead } : {}),
      listChanges: () => read(async () => range),
      diff: selected => read(() => this.diffFixedReviewTarget({ ...target, files: selectedFiles(selected) })),
      fetchScoped: (selected, workspace) => read(async () => {
        const rootDir = resolve(workspace.sourceDir);
        const fetchedFiles: string[] = [];
        for (const file of selectedFiles(selected)) {
          if (deleted.has(file)) continue;
          await materialize(file, rootDir);
          fetchedFiles.push(file);
        }
        return { workspaceId: workspace.id, rootDir, fetchedFiles };
      }),
      fetchExtraContext: (request, workspace) => read(async () => {
        const root = resolve(workspace.sourceDir);
        const path = normalizeChangedPath(root, request.path);
        const content = await materialize(path, root);
        return { path, content: selectLineRange(content, request.startLine, request.endLine) };
      }),
      fetchAttribution: (request, workspace) => read(() => {
        const path = normalizeChangedPath(resolve(workspace.sourceDir), request.path);
        return this.attributePath(request, path, ["blame", "-r", `1:${target.head}`, "--", specFor(path)]);
      }),
      fetchRevisionCommittedAt: () => read(async () => {
        const log = await this.runSvn(["log", "--xml", "-r", `${target.head}:${target.head}`, "--", `${target.scopeUrl}@${target.pegRevision}`]);
        return parseSvnLogMetadata(log.stdout)[0]?.date;
      }),
      listReviewCommitMetadataPage: query => read(async () => {
        const page = await this.readCommitMetadataPage({ ...query, scopeRef: target.scopeUrl,
          headRevision: target.head, baseRevision: target.base }, target.pegRevision);
        return { ...page, records: page.records.map(record => ({ ...record, changedPaths: files })) };
      }),
    };
  }

  private targetForPath(path = ""): string {
    if (this.repositoryUrl) {
      return appendPathToRepositoryUrl(this.repositoryUrl, path);
    }

    return path ? join(this.repositoryDir, normalizePath(path)) : this.repositoryDir;
  }

  private toLocalPath(path: string): string {
    const trimmed = path.trim();
    const fromUrl = stripRepositoryUrl(this.repositoryUrl, trimmed);
    if (fromUrl !== undefined) {
      return normalizePath(fromUrl);
    }

    if (isUrlLike(trimmed)) {
      throw new RangeError("SVN path must stay within the configured repository_url.");
    }

    return normalizeChangedPath(this.repositoryDir, trimmed);
  }

  private parseSummarizeOutput(stdout: string): string[] {
    const files: string[] = [];
    for (const rawLine of stdout.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }

      const match = /^[A-Z!~?\s]{1,8}\s+(.+)$/u.exec(line);
      const rawPath = match?.[1]?.trim();
      if (!rawPath) {
        continue;
      }

      files.push(this.toLocalPath(rawPath));
    }

    return files;
  }

  private applyFilters(files: readonly string[]): string[] {
    let result = filterFilesByWatchPath(files, this.watchPath);
    result = filterFilesByPatterns(result, this.includeCrFile, this.excludeCrFile);
    return Array.from(new Set(result));
  }

  async listChanges(ev: ReviewEvent): Promise<ChangeRange> {
    const eventFiles = ev.changedFiles ? this.applyFilters(ev.changedFiles.map((file) => this.toLocalPath(file))) : [];

    if (!ev.headSha) {
      if (eventFiles.length > 0) {
        return { files: eventFiles };
      }

      throw new RangeError("SVN listChanges requires headSha or ReviewEvent.changedFiles.");
    }

    try {
      const result = await this.runSvn([
        "diff",
        "--summarize",
        ...buildRevisionArgs({
          ...(ev.baseSha ? { baseRevision: ev.baseSha } : {}),
          headRevision: ev.headSha,
          files: [],
        }),
        this.targetForPath(),
      ]);
      const files = this.applyFilters(this.parseSummarizeOutput(result.stdout));
      return {
        ...(ev.baseSha ? { baseRevision: ev.baseSha } : {}),
        headRevision: ev.headSha,
        files: files.length > 0 ? files : eventFiles,
      };
    } catch (error) {
      if (eventFiles.length === 0) {
        throw error;
      }
      return {
        ...(ev.baseSha ? { baseRevision: ev.baseSha } : {}),
        headRevision: ev.headSha,
        files: eventFiles,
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

    for (const filePath of this.applyFilters(range.files.map((file) => this.toLocalPath(file)))) {
      const safeLocalPath = normalizeChangedPath(workspaceSourceDir, filePath);
      const destinationPath = join(workspaceSourceDir, safeLocalPath);

      try {
        await rm(destinationPath, { recursive: true, force: true });
        const result = await this.runSvn([
          "cat",
          "-r",
          revision,
          this.targetForPath(safeLocalPath),
        ]);
        await mkdir(dirname(destinationPath), { recursive: true });
        await writeFile(destinationPath, result.stdout, "utf8");
        fetchedFiles.push(safeLocalPath);
      } catch (error) {
        console.warn(JSON.stringify({
          level: "warn",
          msg: "svn cat failed",
          path: filePath,
          revision,
          error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
        }));
      }
    }

    return {
      workspaceId: ws.id,
      rootDir: workspaceSourceDir,
      fetchedFiles,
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

      const result = await this.runSvn([
        "cat",
        "-r",
        req.revision,
        this.targetForPath(normalizedPath),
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

    const blameArgs = [
      ...(req.revision ? ["-r", req.revision] : []),
      this.targetForPath(normalizedPath),
    ];

    return this.attributePath(req, normalizedPath, ["blame", ...blameArgs]);
  }

  private async attributePath(req: AttributionRequest, normalizedPath: string, args: readonly string[]): Promise<AttributionResult> {
    let stdout: string;
    try {
      const result = await this.runSvn(args);
      stdout = result.stdout;
    } catch (error) {
      if (isSvnBlameMissingError(error)) {
        return { path: normalizedPath, status: "not_found", entries: [] };
      }
      throw error;
    }

    const parsed = parseSvnBlameForAttribution(stdout);
    if (parsed.length === 0) {
      return { path: normalizedPath, status: "not_found", entries: [] };
    }

    const filtered = filterAttributionByLineRange(parsed, req.startLine, req.endLine);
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
    const files = this.applyFilters(range.files.map((file) => this.toLocalPath(file)));
    if (files.length === 0) return { files: [] };
    const head = range.headRevision;
    if (!head || !/^[1-9][0-9]*$/u.test(head) ||
      (range.baseRevision !== undefined && !/^(0|[1-9][0-9]*)$/u.test(range.baseRevision))) {
      throw new RangeError("SVN diff requires numeric base/head revisions.");
    }
    const base = range.baseRevision ?? String(BigInt(head) - 1n);
    // Summarize includes added directories and their children. Keep the most
    // specific paths: parent targets duplicate patches and SVN can omit that
    // parent's name in Git headers for newly added subdirectories. Two trees avoid
    // following a copied file's URL back to its source path at the old revision.
    const targets = files.filter(file => !files.some(child => child !== file && child.startsWith(`${file}/`)));
    const result = await this.runSvn([
      "diff",
      "--git",
      `--old=${this.targetForPath()}@${base}`,
      `--new=${this.targetForPath()}@${head}`,
      "--",
      ...targets,
    ]);

    if (!result.stdout.trim()) return { files: [] };
    // Discover the prefix from the authenticated source, never from a matching
    // basename in an untrusted diff. Pin info to the same revision as the run.
    const info = await this.runSvn(["info", "--xml", "-r", head, `${this.targetForPath()}@${head}`]);
    const source = parseSvnSourceInfo(info.stdout);
    const scope = source.repository_url;
    const root = source.repository_root;
    if (!scope || !root || (this.repositoryUrl && scope !== sanitizeSourceUrl(this.repositoryUrl))) {
      throw new Error("SVN diff requires matching source scope metadata.");
    }
    const prefix = stripRepositoryUrl(root, scope);
    if (prefix === undefined) throw new Error("SVN source scope is outside its repository root.");
    return parseSvnDiff(result.stdout, decodeURIComponent(prefix), this.repositoryDir);
  }

  /**
   * Bounded commit-history metadata read for auto-commit scheduling (design
   * §6.1). `svn log` emits entries in traversal order, so `-r LOW:HIGH`
   * walks the range oldest-first and `--limit` caps from the range start;
   * a HIGH:LOW traversal would page from the head side and could not resume
   * without gaps. The `--limit maxRecords + 1` entry detects whether the
   * range continues past the page, and entries are additionally re-sorted
   * ascending client-side so record order never depends on server traversal
   * direction. Verified against a real SlikSVN 1.14.5 repository
   * (svn-live-repo.test.ts): `--limit` with an explicit `-r LOW:HIGH`
   * traverses ascending, and a deleted svn:author revprop surfaces as a
   * missing <author> element (revprop changes need a pre-revprop-change
   * hook, E165006). A URL pegged at `@head` keeps the scope readable
   * even if it was moved or deleted after head. Read failures (missing URL,
   * authorization-hidden history, unknown endpoint revision — svn E160013,
   * E170001, E175002, E200009, …) surface as `unavailable` with the error
   * text, never as a silently empty range.
   */
  async listReviewCommitMetadataPage(query: CommitMetadataQuery): Promise<CommitMetadataPage> {
    return this.listCommitMetadataPage({ ...query, scopeRef: this.targetForPath(),
      baseRevision: query.baseRevision ?? String(BigInt(query.headRevision) - 1n) });
  }

  async listCommitMetadataPage(query: CommitMetadataQuery): Promise<CommitMetadataPage> {
    return this.readCommitMetadataPage(query, query.headRevision);
  }

  private async readCommitMetadataPage(query: CommitMetadataQuery, pegRevision: string): Promise<CommitMetadataPage> {
    if (!/^\d+$/u.test(query.headRevision)) {
      throw new RangeError(`Invalid SVN metadata head revision "${query.headRevision}".`);
    }
    if (query.baseRevision !== undefined && !/^\d+$/u.test(query.baseRevision)) {
      throw new RangeError(`Invalid SVN metadata base revision "${query.baseRevision}".`);
    }
    if (query.cursor !== undefined && !/^\d+$/u.test(query.cursor)) {
      throw new RangeError(`Invalid SVN metadata cursor "${query.cursor}".`);
    }

    // The page covers (low - 1, head]: cursor resumes after the last emitted
    // revision, base is exclusive, and a base-less query walks from r1.
    const head = Number(query.headRevision);
    const low = query.cursor !== undefined
      ? Number(query.cursor) + 1
      : query.baseRevision !== undefined
        ? Number(query.baseRevision) + 1
        : 1;
    if (low > head) {
      return { vcs: "svn", records: [], status: "complete" };
    }

    let entries: SvnLogEntry[];
    try {
      const result = await this.runSvn([
        "log",
        "--xml",
        "-v",
        "--limit",
        String(query.maxRecords + 1),
        "-r",
        `${low}:${head}`,
        `${query.scopeRef}@${pegRevision}`,
      ]);
      if (!/<log[\s>]/u.test(result.stdout)) {
        return {
          vcs: "svn",
          records: [],
          status: "unavailable",
          unavailableReason: `unexpected svn log --xml output: ${result.stdout.slice(0, 200)}`,
        };
      }
      entries = parseSvnLogMetadata(result.stdout);
    } catch (error) {
      return {
        vcs: "svn",
        records: [],
        status: "unavailable",
        unavailableReason: getSvnErrorText(error),
      };
    }

    entries = entries
      .slice(0, query.maxRecords + 1)
      .sort((a, b) => Number(a.revision) - Number(b.revision));
    const pageEntries = entries.slice(0, query.maxRecords);
    if (pageEntries.length === 0) {
      return { vcs: "svn", records: [], status: "complete" };
    }

    const records: CommitMetadataRecord[] = [];
    let bytes = 0;
    let truncated = false;
    for (const entry of pageEntries) {
      const paths: string[] = [];
      for (const path of entry.paths) {
        if (bytes + path.length + 16 > query.maxBytes) {
          truncated = true;
          break;
        }
        bytes += path.length + 16;
        paths.push(path);
      }
      bytes += 160;
      if (bytes > query.maxBytes && records.length > 0) {
        truncated = true;
        break;
      }
      records.push({
        revision: entry.revision,
        orderKey: entry.revision.padStart(12, "0"),
        parents: [],
        ...(entry.author !== undefined ? { svnAuthor: entry.author } : {}),
        changedPaths: paths,
      });
    }

    const hasMore = entries.length > records.length || truncated;
    const last = records[records.length - 1];
    const nextCursor = hasMore ? last?.revision ?? String(low - 1) : undefined;
    return {
      vcs: "svn",
      records,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      status: nextCursor !== undefined ? "partial" : "complete",
    };
  }

  /**
   * Commit time (`svn:date`) of one revision, read with a pegged `svn log`
   * against the monitored root so the revision resolves even after the path
   * moved. Advisory: read failures and unset revprops map to `undefined`.
   */
  async fetchRevisionCommittedAt(revision: string): Promise<string | undefined> {
    if (!/^\d+$/u.test(revision)) {
      return undefined;
    }
    try {
      const result = await this.runSvn([
        "log",
        "--xml",
        "--limit",
        "1",
        "-r",
        `${revision}:${revision}`,
        `${this.targetForPath()}@${revision}`,
      ]);
      return parseSvnLogMetadata(result.stdout)[0]?.date;
    } catch {
      return undefined;
    }
  }
}

export function createSvnVcsAdapter(options: SvnVcsAdapterOptions): SvnVcsAdapter {
  return new SvnVcsAdapter(options);
}
