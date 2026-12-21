import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { TgrepIndexManager } from "../dist/tgrep-index.js";
import { arch, cpus, platform, release } from "node:os";
import { improvementBuild } from "../dist/improvement-build.js";
import { evaluateTgrepStrategy, loadTgrepStrategyEvaluation, strategyReportDigest } from "../dist/tgrep-strategy-evaluation.js";
import { executeTgrepSearch } from "../../mcp-output/dist/search-code.js";

const { values } = parseArgs({ options: {
  repository: { type: "string" },
  output: { type: "string" },
  "revision-a": { type: "string" },
  "revision-b": { type: "string" },
  pairs: { type: "string", default: "8" },
  query: { type: "string", default: "function createSearchSnapshotLeaseStore" },
  "query-expect": { type: "string", default: "search-snapshot-leases\\.ts:" },
  "build-timeout-ms": { type: "string", default: "40000" },
} });
if (!values.repository || !values.output) throw new Error("--repository and --output are required.");
const source = await realpath(resolve(values.repository));
const output = resolve(values.output);
const pairCount = Number(values.pairs);
const buildTimeoutMs = Number(values["build-timeout-ms"]);
if (!Number.isSafeInteger(pairCount) || pairCount < 1 || pairCount > 64 || !Number.isSafeInteger(buildTimeoutMs) || buildTimeoutMs < 1) {
  throw new Error("pairs must be 1..64 and build-timeout-ms must be positive.");
}
process.env.GIT_CONFIG_COUNT = "1";
process.env.GIT_CONFIG_KEY_0 = "safe.directory";
process.env.GIT_CONFIG_VALUE_0 = source;
const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
const revisionA = values["revision-a"] ?? git("rev-parse", "HEAD^1");
const revisionB = values["revision-b"] ?? git("rev-parse", "HEAD");
const tree = git("ls-tree", "-rl", revisionB).split("\n").filter(Boolean);
const entries = tree.length;
const blobBytes = tree.reduce((sum, line) => sum + Number(/^\d+\s+blob\s+\w+\s+(\d+)/.exec(line)?.[1] ?? 0), 0);
const queryExpected = new RegExp(values["query-expect"], "u");

async function measure(incremental) {
  const instanceRoot = await mkdtemp("/tmp/aicr-tgrep-strategy-");
  try {
    const manager = new TgrepIndexManager({ config: { enabled: true, incremental, buildTimeoutMs,
      indexTtlMs: 86_400_000, cleanupAfterMs: 604_800_000 }, logger: () => {} });
    const prepare = revision => manager.prepare({ workspaceId: "strategy-evaluation", layout: { instanceRoot }, sourceRoot: source, revision });
    let started = performance.now();
    const seed = await prepare(revisionA);
    const fullFirstMs = performance.now() - started;
    assert.equal(seed.state, "ready", seed.detail);
    started = performance.now();
    const next = await prepare(revisionB);
    const fullUpdateMs = performance.now() - started;
    assert.equal(next.state, "ready", next.detail);
    const counters = manager.statistics().evaluation.incremental;
    if (incremental) {
      assert.equal(counters.seeded, 1, JSON.stringify(counters));
      assert.equal(counters.published, 1, JSON.stringify(counters));
    }
    // Request the stable first page on both paths. Parallel, unsorted results can arrive in a different order.
    const reply = await executeTgrepSearch({ pattern: values.query, literal: true, offset: 0 }, {
      sourceDir: next.checkoutDir, indexDir: next.indexDir,
    });
    assert.match(reply, queryExpected);
    return { fullFirstMs, fullUpdateMs, reply, indexBytes: (await stat(join(next.indexDir, "index.bin"))).size,
      fallbacks: Math.max(0, counters.requested - counters.seeded - counters.published) };
  } finally {
    await rm(instanceRoot, { recursive: true, force: true });
  }
}

const pairs = [];
let fallbackCount = 0;
for (let pair = -1; pair < pairCount; pair++) {
  const order = pair % 2 ? [true, false] : [false, true];
  const observed = {};
  for (const incremental of order) observed[incremental ? "incremental" : "full"] = await measure(incremental);
  const queryEqual = observed.full.reply === observed.incremental.reply;
  assert.equal(observed.full.indexBytes, observed.incremental.indexBytes);
  if (pair < 0) continue;
  fallbackCount += observed.incremental.fallbacks;
  pairs.push({
    fullFirstMs: observed.full.fullFirstMs,
    fullUpdateMs: observed.full.fullUpdateMs,
    incrementalFirstMs: observed.incremental.fullFirstMs,
    incrementalUpdateMs: observed.incremental.fullUpdateMs,
    queryEqual,
    indexBytes: observed.full.indexBytes,
  });
  console.log(JSON.stringify({ pair: pair + 1, ...pairs.at(-1), fallbacks: observed.incremental.fallbacks }));
}
const evaluationCase = {
  generatedAt: new Date().toISOString(),
  repositoryHash: createHash("sha256").update(source).digest("hex"),
  revisionA,
  revisionB,
  entries,
  blobBytes,
  fallbacks: fallbackCount,
  pairs,
};
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const context = {
  build: await improvementBuild(),
  tool: execFileSync("tgrep", ["--version"], { encoding: "utf8" }).trim(),
  environment: digest([platform(), release(), arch(), cpus()[0]?.model, cpus().length, process.version]),
  strategy: digest(["full-vs-incremental-v2", buildTimeoutMs, values.query, values["query-expect"]]),
};
const reportDigest = strategyReportDigest(context, evaluationCase);
await mkdir(dirname(output), { recursive: true });
const staging = `${output}.${process.pid}.tmp`;
await writeFile(staging, JSON.stringify({ schemaVersion: 2, context, case: evaluationCase }, null, 2), { flag: "wx", mode: 0o600 });
await rename(staging, output);
// Re-evaluate only explicitly co-located, compatible offline reports. A directory cap
// must never replace today's measurement with an older one.
const root = resolve(dirname(output), "../..");
const scoped = dirname(output) === join(root, "evaluations", "tgrep")
  ? await loadTgrepStrategyEvaluation(root, Date.now(), { ...context, repositoryHash: evaluationCase.repositoryHash })
  : undefined;
const evaluation = scoped?.digests?.includes(reportDigest) ? scoped : evaluateTgrepStrategy([evaluationCase]);
console.log(JSON.stringify({ decision: evaluation.decision, context, reportDigest, digests: evaluation.digests ?? [reportDigest], reasons: evaluation.reasons, entries, blobBytes, pairs: pairs.length }));
