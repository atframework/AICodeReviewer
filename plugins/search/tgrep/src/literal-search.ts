import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";

const execFileAsync = promisify(execFile);
const MAX_SEARCH_OUTPUT_BYTES = 8 * 1024 * 1024;

function within(root: string, path: string): boolean {
  const local = relative(root, path);
  return local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

export async function findTgrepCandidatePaths(input: {
  readonly executable: string;
  readonly checkoutDir: string;
  readonly indexDir: string;
  readonly pathPrefix?: string;
  readonly query: string;
  readonly maxHits: number;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}) {
  const root = await realpath(input.checkoutDir);
  const target = resolve(root, input.pathPrefix ?? ".");
  if (!within(root, target) || relative(target, await realpath(target)) !== "") {
    throw createSdkError(ErrorCode.Denied, "errors.search_path_outside_snapshot");
  }
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(input.executable, [
      "search", "--json", "--fixed-strings", "--ignore-case", "--hidden", "--no-ignore",
      "--index-path", input.indexDir, "--max-count", String(input.maxHits), "--", input.query, target,
    ], { encoding: "utf8", maxBuffer: MAX_SEARCH_OUTPUT_BYTES, signal: input.signal, timeout: input.timeoutMs, windowsHide: true }));
  } catch (error) {
    input.signal.throwIfAborted();
    const exit = error as { code?: number; stdout?: string; stderr?: string };
    // Exit 1 is a complete negative match only when the JSON stream finished.
    if (exit.code !== 1 || !exit.stdout || exit.stderr?.trim()) {
      throw createSdkError(ErrorCode.TransportError, "errors.tgrep_query_failed");
    }
    stdout = exit.stdout;
  }
  const paths = new Set<string>();
  let complete = false;
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line) continue;
    const event = JSON.parse(line) as { type: string; data?: { path?: { text?: string } } };
    if (event.type === "summary") complete = true;
    if (event.type !== "match") continue;
    const path = event.data?.path?.text;
    if (typeof path !== "string" || !path || !isAbsolute(path)) {
      throw createSdkError(ErrorCode.InvalidContract, "errors.tgrep_match_invalid");
    }
    const relativePath = relative(root, path);
    if (!relativePath || !within(root, path) || !within(target, path)) {
      throw createSdkError(ErrorCode.Denied, "errors.search_path_outside_snapshot");
    }
    if (paths.size < input.maxHits) paths.add(relativePath.split(sep).join("/"));
  }
  if (!complete) throw createSdkError(ErrorCode.TransportError, "errors.tgrep_search_incomplete");
  return [...paths];
}
