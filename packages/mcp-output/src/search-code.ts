import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

/**
 * `aicr.search_code` — indexed repository search backed by tgrep.
 *
 * Shared by the MCP server process (external agent CLIs) and the in-process
 * tool registry (native-llm path), so both agents get identical search
 * behavior. The index itself is owned by the AICR server (per-workspace
 * persistent cache, refreshed on revision change / TTL, swept when unused);
 * this module only executes bounded read-only queries against it.
 *
 * tgrep binary and index are optional: when they are unavailable the tool
 * returns a degraded message instead of throwing, and the review prompt tells
 * the agent to fall back to `rg`.
 */

import { appendSearchReceipt, SEARCH_RECEIPTS_ENV, SEARCH_PLAN_RATE_ENV } from "./search-receipts.js";

export const TGREP_INDEX_DIR_ENV = "AICR_TGREP_INDEX_DIR";
export const TGREP_SOURCE_DIR_ENV = "AICR_TGREP_SOURCE_DIR";

export interface SearchCodeInput {
  /** Regular expression (tgrep/ripgrep syntax). */
  readonly pattern: string;
  /** Optional glob restricting matched files (e.g. "*.rs"). */
  readonly path_glob?: string;
  readonly case_insensitive?: boolean;
  /** Treat the pattern as literal text. */
  readonly literal?: boolean;
  /** Maximum matches returned; default 50, hard cap 200. */
  readonly max_results?: number;
}

export interface SearchCodeOptions {
  readonly indexDir: string;
  readonly sourceDir: string;
  readonly timeoutMs?: number;
  readonly spawnProcess?: typeof spawn;
  readonly signal?: AbortSignal | undefined;
  readonly samplePlan?: boolean;
  readonly observe?: (observation: TgrepQueryObservation) => void;
}

export type TgrepQueryOutcome = "matched" | "empty" | "timeout" | "error" | "cancelled" | "unknown";

export type TgrepQueryPlan = { readonly kind: "unknown" } | {
  readonly kind: "indexed" | "scan" | "mixed";
  readonly candidates: number;
  readonly rawCandidates: number;
  readonly total: number;
  readonly noNarrowing: boolean;
};

export interface TgrepQueryObservation {
  readonly queryId: string;
  readonly durationMs: number;
  readonly outcome: TgrepQueryOutcome;
  readonly truncated: boolean;
  /** Absent when query-plan collection was not sampled. */
  readonly plan?: TgrepQueryPlan;
  readonly indexCheck?: "valid" | "invalid" | "incomplete";
}

export type SearchCodeHandler = (input: SearchCodeInput) => Promise<string>;

export const searchCodeInputSchema = {
  type: "object",
  required: ["pattern"],
  properties: {
    pattern: { type: "string", minLength: 1, maxLength: 500 },
    path_glob: { type: "string", minLength: 1, maxLength: 500 },
    case_insensitive: { type: "boolean" },
    literal: { type: "boolean" },
    max_results: { type: "integer", minimum: 1, maximum: 200 },
  },
} as const;

export function parseSearchCodeInput(input: unknown): SearchCodeInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("aicr.search_code input must be an object.");
  }
  const raw = input as Record<string, unknown>;
  if (typeof raw.pattern !== "string" || raw.pattern.trim().length === 0) {
    throw new TypeError("aicr.search_code pattern must be a non-empty string.");
  }
  if (raw.pattern.length > 500) {
    throw new TypeError(
      "aicr.search_code pattern must not exceed 500 characters.",
    );
  }
  if (
    raw.path_glob !== undefined &&
    (typeof raw.path_glob !== "string" ||
      raw.path_glob.length === 0 ||
      raw.path_glob.length > 500)
  ) {
    throw new TypeError(
      "aicr.search_code path_glob must be a string of 1..500 characters.",
    );
  }
  if (
    raw.case_insensitive !== undefined &&
    typeof raw.case_insensitive !== "boolean"
  ) {
    throw new TypeError("aicr.search_code case_insensitive must be a boolean.");
  }
  if (raw.literal !== undefined && typeof raw.literal !== "boolean") {
    throw new TypeError("aicr.search_code literal must be a boolean.");
  }
  let maxResults: number | undefined;
  if (raw.max_results !== undefined) {
    if (
      !Number.isInteger(raw.max_results) ||
      Number(raw.max_results) < 1 ||
      Number(raw.max_results) > 200
    ) {
      throw new TypeError(
        "aicr.search_code max_results must be an integer in 1..200.",
      );
    }
    maxResults = Number(raw.max_results);
  }
  return {
    pattern: raw.pattern,
    ...(typeof raw.path_glob === "string" ? { path_glob: raw.path_glob } : {}),
    ...(typeof raw.case_insensitive === "boolean"
      ? { case_insensitive: raw.case_insensitive }
      : {}),
    ...(typeof raw.literal === "boolean" ? { literal: raw.literal } : {}),
    ...(maxResults !== undefined ? { max_results: maxResults } : {}),
  };
}

/** Hard output bound: matches are line-oriented; keep the prompt budget safe. */
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_PLAN_BYTES = 8 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

const TRUNCATION_HINT =
  "\n… Search output truncated. Narrow the pattern or path_glob.";

function parseTgrepQueryPlan(stderr: string): TgrepQueryPlan {
  const diagnostics = stderr.split(/\r?\n/u).filter(line => line.startsWith("Query plan: "));
  if (diagnostics.length !== 1) return { kind: "unknown" };
  const match = /^Query plan: (.+) \(candidates: (\d+)\/(\d+); raw candidates: (\d+)\/(\d+)\)(?: \(no index narrowing\))?$/u.exec(diagnostics[0]!);
  if (!match) return { kind: "unknown" };
  const expression = match[1]!;
  const kind = expression === "MatchAll (full scan)" ? "scan" : expression.startsWith("OR(") && expression.includes("MatchAll") ? "mixed" :
    expression.startsWith("AND(") || expression.startsWith("OR(") ? "indexed" : undefined;
  const [candidates, total, rawCandidates, rawTotal] = match.slice(2, 6).map(Number) as [number, number, number, number];
  if (!kind || ![candidates, total, rawCandidates, rawTotal].every(Number.isSafeInteger) ||
      rawTotal !== total || candidates > rawCandidates || rawCandidates > total) return { kind: "unknown" };
  return { kind, candidates, rawCandidates, total, noNarrowing: kind !== "scan" && rawCandidates === total &&
    diagnostics[0]!.endsWith("(no index narrowing)") };
}

// Pinned ordinary tgrep warnings from search.rs. A legitimate MatchAll plan
// can also scan, without emitting any of these structural diagnostics.
const invalidIndexDiagnostic = /^warning: (?:no index at .+ - scanning every file|index coverage metadata unavailable |index lacks complete hidden-file coverage |atomic index visibility unavailable |index visibility, coverage, and path table differ |index root unavailable or unrelated |cannot (?:stat|read) indexed file )/mu;

/**
 * Execute one bounded tgrep query. Returns the raw matches, a "(no matches)"
 * marker, or a degraded guidance string when tgrep/index is unavailable.
 * Never throws for environment failures — search must not fail a review.
 */
export async function executeTgrepSearch(
  input: SearchCodeInput,
  options: SearchCodeOptions,
): Promise<string> {
  const maxResults = input.max_results ?? 50;
  const queryId = options.observe ? randomUUID() : undefined;
  const startedAt = performance.now();
  const args = [
    "--index-path",
    options.indexDir,
    "--no-heading",
    "--line-number",
    "--with-filename",
    "--path-separator",
    "/",
    "--hidden",
    ...(options.samplePlan ? ["--stats"] : []),
    "--max-count",
    String(maxResults + 1),
    ...(input.literal ? ["--fixed-strings"] : []),
    ...(input.case_insensitive ? ["--ignore-case"] : []),
    ...(input.path_glob ? ["--glob", input.path_glob] : []),
    "--",
    input.pattern,
    ".",
  ];
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let lines = 0;
    let truncated = false;
    let settled = false;
    const diagnostics: Buffer[] = [];
    let planBytes = 0;
    let planOverflow = false;
    const finish = (outcome: TgrepQueryOutcome, text: string): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", cancel);
        if (queryId && options.observe) {
          const stderr = Buffer.concat(diagnostics).toString("utf8");
          const indexCheck = invalidIndexDiagnostic.test(stderr) ? "invalid"
            : (!truncated && !planOverflow && (outcome === "matched" || outcome === "empty") ? "valid" : "incomplete");
          const plan = options.samplePlan ?
            (truncated || planOverflow || (outcome !== "matched" && outcome !== "empty") ? { kind: "unknown" } as const :
              parseTgrepQueryPlan(stderr)) : undefined;
          try { options.observe({ queryId, outcome, durationMs: performance.now() - startedAt, truncated, indexCheck,
            ...(plan ? { plan } : {}) }); } catch { /* Observation failures cannot change a tool result. */ }
        }
        resolve(text);
      }
    };
    let child: ReturnType<typeof spawn> | undefined;
    const cancel = () => {
      finish("cancelled", "tgrep search cancelled.");
      child?.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      finish("timeout",
        "tgrep search timed out; narrow the pattern or use `rg` on the materialized files.",
      );
      child?.kill("SIGKILL");
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (options.signal?.aborted) { cancel(); return; }
    try {
      child = (options.spawnProcess ?? spawn)("tgrep", args, {
        cwd: options.sourceDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      finish("error",
        "tgrep is unavailable in this environment; use `rg` on the materialized files instead.",
      );
      return;
    }
    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled || planOverflow) return;
      const bounded = chunk.subarray(0, MAX_PLAN_BYTES - planBytes);
      if (bounded.length !== chunk.length) planOverflow = true;
      planBytes += bounded.length;
      diagnostics.push(bounded);
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || truncated) return;
      let end = Math.min(
        chunk.length,
        MAX_OUTPUT_BYTES - Buffer.byteLength(TRUNCATION_HINT) - bytes,
      );
      for (let offset = 0; offset < end;) {
        if (lines === maxResults) {
          end = offset;
          break;
        }
        const newline = chunk.indexOf(10, offset);
        if (newline < 0 || newline >= end) break;
        lines += 1;
        offset = newline + 1;
      }
      chunks.push(chunk.subarray(0, end));
      bytes += end;
      if (end < chunk.length) {
        truncated = true;
        child?.kill("SIGKILL");
      }
    });
    child.on("error", () => {
      finish("error",
        "tgrep is unavailable in this environment; use `rg` on the materialized files instead.",
      );
    });
    child.on("close", (code) => {
      if (invalidIndexDiagnostic.test(Buffer.concat(diagnostics).toString("utf8")) || planOverflow) {
        finish("error", "tgrep index could not be verified. Use read-only search on the materialized files or aicr.fetch_more_context.");
        return;
      }
      const stdout = new TextDecoder()
        .decode(Buffer.concat(chunks), { stream: truncated })
        .trimEnd();
      if (truncated) {
        finish(lines > 0 ? "matched" : "unknown", stdout + TRUNCATION_HINT);
        return;
      }
      if (code === 0) {
        finish(stdout ? "matched" : "empty", stdout || "(no matches)");
        return;
      }
      if (code === 1 && stdout.trim().length === 0) {
        finish("empty", "(no matches)");
        return;
      }
      finish("error",
        `tgrep search failed (exit ${code}). Use read-only shell search or aicr.fetch_more_context.`,
      );
    });
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
  });
}

/** Resolve the handler from process env (MCP server side) or undefined. */
export function searchCodeHandlerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SearchCodeHandler | undefined {
  const indexDir = env[TGREP_INDEX_DIR_ENV];
  const sourceDir = env[TGREP_SOURCE_DIR_ENV];
  if (!indexDir || !sourceDir) return undefined;
  const path = env[SEARCH_RECEIPTS_ENV];
  if (!path) return input => executeTgrepSearch(input, { indexDir, sourceDir });
  const rate = Number(env[SEARCH_PLAN_RATE_ENV] ?? 0);
  return async input => {
    let receipt: TgrepQueryObservation | undefined;
    const result = await executeTgrepSearch(input, { indexDir, sourceDir,
      samplePlan: rate === 1 || (rate > 0 && rate < 1 && Math.random() < rate),
      observe: observation => { receipt = observation; },
    });
    if (receipt) await appendSearchReceipt(path, { observedAt: Date.now(), observation: receipt }).catch(() => {});
    return result;
  };
}
