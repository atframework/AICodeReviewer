import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";
import { SIDECAR_SCHEMA_VERSION, sidecarProducer, type BcpBlockV1, type BcpSidecarV1 } from "billion-context-pi/contract";
import { Check } from "typebox/value";

const blockSchema = JSON.parse(readFileSync(new URL(import.meta.resolve("billion-context-pi/contract/schema")), "utf8")) as Parameters<typeof Check>[0];
const permissionFlags = ["--permission", "--no-allow-net"];
const workerEnv = process.env["SystemRoot"] ? { SystemRoot: process.env["SystemRoot"] } : {};
let isolationSupported: boolean | undefined;

export function supportsBillionContextIsolation(): boolean {
  isolationSupported ??= spawnSync(process.execPath, [...permissionFlags, "-e",
    "process.exit(process.permission?.has('net') === false && process.permission.has('child') === false ? 0 : 1)"],
  { timeout: 5_000, stdio: "ignore", env: workerEnv, windowsHide: true }).status === 0;
  return isolationSupported;
}

export interface BillionContextCandidate {
  readonly messages: readonly SessionMessageEntry[];
  readonly cutIds: readonly string[];
  readonly summary: string;
  readonly contextWindow: number;
}

export type BillionContextWorkerInput =
  | (BillionContextCandidate & { readonly operation: "compact" })
  | { readonly operation: "search"; readonly query: string; readonly blocks: readonly BcpBlockV1[] };

function dependencyDirectory(specifier: string): string {
  let directory = dirname(fileURLToPath(import.meta.resolve(specifier)));
  let modules: string | undefined;
  for (;;) {
    if (basename(directory) === ".pnpm") return directory;
    if (basename(directory) === "node_modules") modules = directory;
    const parent = dirname(directory);
    if (directory === parent) return modules ?? dirname(fileURLToPath(import.meta.resolve(specifier)));
    directory = parent;
  }
}

async function runWorker(input: BillionContextWorkerInput, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const directory = fileURLToPath(new URL(".", import.meta.url));
  const packageRoot = dirname(directory);
  const worker = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./upstream-worker.ts" : "./upstream-worker.js", import.meta.url));
  const dependencies = new Set(["billion-context-pi", "@earendil-works/pi-coding-agent"].map(dependencyDirectory));
  // Node's --permission ESM resolver reads the plugin's own package.json and
  // pnpm node_modules symlinks before dereferencing into node_modules/.pnpm.
  for (const extra of [join(packageRoot, "package.json"), join(packageRoot, "node_modules")]) {
    if (existsSync(extra)) dependencies.add(extra);
  }
  const args = [...permissionFlags, `--allow-fs-read=${directory}`,
    ...[...dependencies].map((dir) => `--allow-fs-read=${dir}`), worker];
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, args, {
      cwd: directory, encoding: "utf8", env: workerEnv,
      maxBuffer: 16 * 1024 * 1024, timeout: 30_000, signal, windowsHide: true,
    }, (error, stdout) => {
      if (error) reject(signal.aborted ? signal.reason : createSdkError(ErrorCode.Conflict, "errors.billion_context_worker_failed"));
      else resolve(stdout);
    });
    // A permission or version check may close stdin before the branch is sent.
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(input));
  });
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throw createSdkError(ErrorCode.InvalidContract, "errors.billion_context_candidate_invalid");
  }
}

/** Run the approved kernel against a read-only copy of one conversation branch. */
export async function prepareBillionContextCandidate(input: BillionContextCandidate, signal: AbortSignal): Promise<BcpSidecarV1> {
  if (!input.cutIds.length) throw createSdkError(ErrorCode.InvalidContract, "errors.billion_context_empty_cut");
  const sidecar = await runWorker({ ...input, operation: "compact" }, signal) as BcpSidecarV1;
  const block = sidecar?.blocks?.[0];
  if (sidecar?.schemaVersion !== SIDECAR_SCHEMA_VERSION || sidecar.producer !== sidecarProducer() || sidecar.blocks?.length !== 1 ||
      !block || !Check(blockSchema, block) || !block.active || block.summary !== input.summary || block.directBlockIds.length !== 0 ||
      block.directMessageIds.length !== input.cutIds.length ||
      !block.directMessageIds.every((id, index) => id === input.cutIds[index]) ||
      new Set(block.effectiveMessageIds).size !== input.cutIds.length || !block.effectiveMessageIds.every((id) => input.cutIds.includes(id))) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.billion_context_candidate_invalid");
  }
  return sidecar;
}

export function isBillionContextSidecar(value: unknown): value is BcpSidecarV1 {
  const sidecar = value as Partial<BcpSidecarV1> | null | undefined;
  return sidecar?.schemaVersion === SIDECAR_SCHEMA_VERSION && sidecar.producer === sidecarProducer() &&
    Array.isArray(sidecar.blocks) && sidecar.blocks.every((block) => Check(blockSchema, block));
}

export async function searchBillionContextBlocks(blocks: readonly BcpBlockV1[], query: string, signal: AbortSignal): Promise<readonly number[]> {
  if (!blocks.length) return [];
  // Every compaction is isolated and can produce b1. The kernel only uses these temporary IDs to rank summaries.
  const indexed = blocks.map((block, index) => ({ ...block, blockId: `b${index + 1}` }));
  const result = await runWorker({ operation: "search", blocks: indexed, query }, signal);
  if (!Array.isArray(result) || result.some((index: unknown) =>
    typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= blocks.length)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.billion_context_search_invalid");
  }
  return result as number[];
}
