import { execFile } from "node:child_process";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { scrubText } from "@aicr/runtime";

import { normalizePath } from "./path-filters.js";

export interface ContextRepositorySpec {
  readonly alias: string;
  readonly kind: "git" | "svn" | "p4";
  readonly url?: string;
  readonly ref?: string;
  readonly token?: string;
  readonly token_env?: string;
  readonly repository_url?: string;
  readonly revision?: string | number;
  readonly port?: string;
  readonly user?: string;
  readonly user_env?: string;
  readonly password?: string;
  readonly password_env?: string;
  readonly depot_path?: string;
  readonly max_mb?: number;
}

export interface ContextRepoCommandResult {
  readonly stdout: string | Buffer;
  readonly stderr: string;
}

export type ContextRepoCommandRunner = (
  command: string,
  args: readonly string[],
  options?: {
    readonly env?: Readonly<Record<string, string>>;
    readonly stdin?: string;
    readonly stdout?: "text" | "buffer";
  },
) => Promise<ContextRepoCommandResult>;

export interface ContextRepoMaterialization {
  readonly alias: string;
  readonly kind: ContextRepositorySpec["kind"];
  readonly hostDir: string;
  readonly status: "ok" | "failed";
  readonly resolvedRevision?: string;
  readonly fileCount?: number;
  readonly totalBytes?: number;
  readonly error?: string;
}

export interface MaterializeContextReposOptions {
  readonly contextReposRoot: string;
  readonly repos: readonly ContextRepositorySpec[];
  readonly run?: ContextRepoCommandRunner;
  readonly resolveEnv?: (name: string) => string | undefined;
  readonly warn?: (entry: Readonly<Record<string, unknown>>) => void;
}

const DEFAULT_MAX_MB = 512;
const MAX_P4_FILES = 5000;
const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

async function defaultRunner(
  command: string,
  args: readonly string[],
  options?: { readonly env?: Readonly<Record<string, string>>; readonly stdin?: string; readonly stdout?: "text" | "buffer" },
): Promise<ContextRepoCommandResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      command,
      [...args],
      {
        encoding: options?.stdout === "buffer" ? "buffer" : "utf8",
        timeout: COMMAND_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 50 * 1024 * 1024,
        ...(options?.env ? { env: { ...process.env, ...options.env } } : {}),
      },
      (error, stdout, stderr) => {
        if (error) rejectPromise(error);
        else resolvePromise({ stdout, stderr: String(stderr) });
      },
    );
    if (options?.stdin !== undefined && child.stdin) {
      child.stdin.write(options.stdin);
      child.stdin.end();
    }
  });
}

function scrubError(error: unknown): Error {
  const text = error instanceof Error ? error.message : String(error);
  const redactedUrl = text.replace(/(https?:\/\/)[^@\s/]+@/giu, "$1***@");
  return new Error(scrubText(redactedUrl).text);
}

function toP4RelativePath(depotRoot: string, depotPath: string): string | undefined {
  const prefix = `${depotRoot}/`;
  if (!depotPath.startsWith(prefix)) return undefined;
  const relative = normalizePath(depotPath.slice(prefix.length));
  if (!relative || relative.startsWith("../") || relative.includes("/../") || relative === "..") return undefined;
  return relative;
}

async function measureDirectory(rootDir: string): Promise<{ fileCount: number; totalBytes: number }> {
  let fileCount = 0;
  let totalBytes = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile()) {
        fileCount += 1;
        totalBytes += (await stat(fullPath)).size;
      }
    }
  };
  await walk(rootDir);
  return { fileCount, totalBytes };
}

export async function materializeContextRepositories(
  options: MaterializeContextReposOptions,
): Promise<readonly ContextRepoMaterialization[]> {
  const run = options.run ?? defaultRunner;
  const resolveEnv = options.resolveEnv ?? ((name) => process.env[name]);
  const warn = options.warn ?? (() => {});

  await mkdir(options.contextReposRoot, { recursive: true });
  const activeAliases = new Set(options.repos.map((r) => r.alias));
  for (const entry of await readdir(options.contextReposRoot, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory() && !activeAliases.has(entry.name)) {
      warn({ msg: "removing stale context repository directory", alias: entry.name });
      await rm(join(options.contextReposRoot, entry.name), { recursive: true, force: true }).catch(() => {});
    }
  }

  const results: ContextRepoMaterialization[] = [];
  for (const repo of options.repos) {
    if (!/^[A-Za-z0-9._-]+$/u.test(repo.alias) || repo.alias === "." || repo.alias === "..") {
      results.push({ alias: repo.alias, kind: repo.kind, hostDir: "", status: "failed", error: "Invalid context repository alias" });
      continue;
    }
    const targetDir = join(options.contextReposRoot, repo.alias);
    const maxMb = repo.max_mb ?? DEFAULT_MAX_MB;
    const maxBytes = maxMb * 1024 * 1024;
    try {
      await rm(targetDir, { recursive: true, force: true });
      await mkdir(targetDir, { recursive: true });

      let resolvedRevision: string | undefined;
      if (repo.kind === "git") {
        const token = repo.token ?? (repo.token_env ? resolveEnv(repo.token_env) : undefined);
        const env = token && /^https?:\/\//iu.test(repo.url ?? "")
          ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: token ${token}` }
          : undefined;
        const cloneArgs = ["clone", "--depth", "1", ...(repo.ref ? ["--branch", repo.ref] : []), repo.url!, targetDir];
        await run("git", cloneArgs, env ? { env } : {});
        const head = await run("git", ["-C", targetDir, "rev-parse", "HEAD"], env ? { env } : {});
        resolvedRevision = String(head.stdout).trim() || undefined;
      } else if (repo.kind === "svn") {
        const revision =
          repo.revision !== undefined
            ? String(repo.revision)
            : String((await run("svn", ["info", "--non-interactive", "--no-auth-cache", "--show-item", "revision", repo.repository_url!])).stdout).trim();
        await run("svn", ["export", "--force", "--quiet", "--non-interactive", "--no-auth-cache", "--revision", revision, repo.repository_url!, targetDir]);
        resolvedRevision = revision;
      } else {
        const depot = (repo.depot_path ?? "").replace(/\/+$/u, "");
        const revSuffix = repo.revision !== undefined ? `@${repo.revision}` : "";
        const baseArgs: string[] = [...(repo.port ? ["-p", repo.port] : []), ...(repo.user ? ["-u", repo.user] : [])];
        const filesList = await run("p4", [...baseArgs, "files", "-e", `${depot}${revSuffix}`]);
        const depotPaths: string[] = [];
        for (const line of String(filesList.stdout).split(/\r?\n/u)) {
          const match = /^(\S+)#\d+\s+-\s+(\S+)\s/u.exec(line.trim());
          if (match && !/delete/iu.test(match[2]!)) depotPaths.push(match[1]!);
        }
        if (depotPaths.length > MAX_P4_FILES) throw new RangeError(`context repository '${repo.alias}' exceeds ${MAX_P4_FILES} file cap`);
        const depotRoot = depot.endsWith("/...") ? depot.slice(0, -4) : depot;
        let cumulativeBytes = 0;
        for (const depotPath of depotPaths) {
          const rel = toP4RelativePath(depotRoot, depotPath);
          if (!rel) continue;
          const printed = await run("p4", [...baseArgs, "print", "-q", `${depotPath}${revSuffix}`], { stdout: "buffer" });
          cumulativeBytes += printed.stdout.length;
          if (cumulativeBytes > maxBytes) throw new RangeError(`context repository '${repo.alias}' exceeded ${maxMb}MB cap`);
          const dest = join(targetDir, rel);
          await mkdir(dirname(dest), { recursive: true });
          await writeFile(dest, printed.stdout);
        }
        resolvedRevision = repo.revision !== undefined ? String(repo.revision) : undefined;
      }

      const { fileCount, totalBytes } = await measureDirectory(targetDir);
      if (totalBytes > maxBytes) {
        throw new RangeError(`context repository '${repo.alias}' materialized ${Math.ceil(totalBytes / (1024 * 1024))}MB, exceeding ${maxMb}MB cap`);
      }
      results.push({
        alias: repo.alias,
        kind: repo.kind,
        hostDir: targetDir,
        status: "ok",
        ...(resolvedRevision ? { resolvedRevision } : {}),
        fileCount,
        totalBytes,
      });
    } catch (error) {
      const scrubbed = scrubError(error);
      await rm(targetDir, { recursive: true, force: true }).catch(() => {});
      warn({ msg: "context repository materialization failed", alias: repo.alias, error: scrubbed.message.slice(0, 500) });
      results.push({ alias: repo.alias, kind: repo.kind, hostDir: targetDir, status: "failed", error: scrubbed.message.slice(0, 500) });
    }
  }
  return results;
}
