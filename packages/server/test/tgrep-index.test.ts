import { execFile, execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveSearchTgrepConfig, type WorkspaceLayout } from "@aicr/core";
import { executeTgrepSearch } from "@aicr/mcp-output";
import { closeStoreDb, createSearchSnapshotLeaseStore, createStoreDb } from "@aicr/store";
import { buildTgrepGuidance, TgrepIndexManager } from "../src/tgrep-index.js";
import { measureTgrepCacheRoots } from "../src/tgrep-cache-footprint.js";
import { chooseBuild, readBuildCosts, recordBuildCost } from "../src/tgrep-build-policy.js";
import { builderDirectory, type TgrepIncrementalHost } from "../src/tgrep-incremental-builder.js";
import { reconcileTgrep } from "../src/tgrep-reconcile-runner.js";

const exec = promisify(execFile);
const testTgrep = process.env.AICR_TGREP_TEST_EXECUTABLE;
const pgUrl = process.env.AICR_PG_TEST_URL;
const cacheDirectory = resolve("build/tmp");
const dayMs = 86_400_000;

function layoutFor(root: string): WorkspaceLayout {
  return {
    kind: "isolated_v2",
    workspacesRoot: root,
    instanceRoot: root,
    sourceRoot: join(root, "source"),
    agentDir: join(root, "agent"),
    tmpDir: join(root, "tmp"),
    contextReposDir: join(root, "context-repos"),
    templatesDir: join(root, "templates"),
    policyRoot: root,
  };
}

const fakeIndex = `
  const { mkdirSync, writeFileSync } = require("node:fs");
  const { join } = require("node:path");
  const [index, checkout] = process.argv.slice(1);
  mkdirSync(index, { recursive: true });
  for (const file of ["files.bin", "files-extra.bin", "index.bin", "lookup.bin"]) {
    writeFileSync(join(index, file), "fixture");
  }
  writeFileSync(join(index, "meta.json"), JSON.stringify({
    root_path: checkout, complete: true,
  }));
`;

describe("TgrepIndexManager", () => {
  let root: string;
  let sourceRoot: string;
  let now: number;
  let revision: string;
  // A timed-out hook may continue while its fixture is being removed. Never discover an ancestor repository.
  const fixtureGit = (cwd: string, args: string[]) => ["--git-dir", join(cwd, ".git"), "--work-tree", cwd, ...args];
  const runGit = async (args: string[], cwd = sourceRoot) =>
    (await exec("git", fixtureGit(cwd, args), { cwd })).stdout.trim();

  async function commit(contents: string): Promise<string> {
    await writeFile(join(sourceRoot, "app.ts"), contents);
    await runGit(["add", "app.ts"]);
    await runGit([
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "user.name=Fixture",
      "commit",
      "-qm",
      "fixture",
    ]);
    return runGit(["rev-parse", "HEAD"]);
  }

  function spawnIndexer(
    command: string,
    args: string[],
    options: SpawnOptions,
  ) {
    if (command !== "tgrep") return spawn(command, args, options);
    return args[0] === "index"
      ? spawn(process.execPath, ["-e", fakeIndex, args[4]!, args[5]!], options)
      : spawn(process.execPath, ["--version"], options);
  }

  function prepareInput(head = revision, rootDir = root) {
    return {
      workspaceId: "shared-rule",
      layout: layoutFor(rootDir),
      sourceRoot,
      revision: head,
    };
  }

  beforeEach(async () => {
    await mkdir(cacheDirectory, { recursive: true });
    root = await mkdtemp(join(cacheDirectory, "aicr-tgrep-"));
    const fixture = join(root, "source");
    sourceRoot = fixture;
    await mkdir(fixture);
    await runGit(["init", "-q", "-b", "main"], fixture);
    await runGit(["config", "core.autocrlf", "false"], fixture);
    const initial = "first.revision\n";
    const commands = ["commit refs/heads/main", "mark :1", "committer Fixture <fixture@example.com> 946684800 +0000",
      "data 8", "fixture", "M 100644 inline app.ts", `data ${Buffer.byteLength(initial)}`, initial,
      "get-mark :1", "done", ""].join("\n");
    const imported = execFileSync("git", fixtureGit(fixture, ["fast-import", "--quiet"]),
      { cwd: fixture, input: commands, encoding: "utf8" }).trim();
    await runGit(["checkout", "--quiet", "HEAD", "--", "app.ts"], fixture);
    if (sourceRoot !== fixture) throw new Error("Index fixture changed during setup");
    revision = imported;
    now = Date.now();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it("does not fall back to an ancestor repository when fixture metadata disappears", async () => {
    expect(await runGit(["rev-parse", "HEAD"])).toBe(revision);
    await rename(join(sourceRoot, ".git"), join(root, "detached-fixture-metadata"));
    await expect(runGit(["rev-parse", "HEAD"])).rejects.toThrow();
  });

  for (const kind of ["sqlite", "postgres"] as const) {
    it.skipIf(kind === "postgres" && !pgUrl)(`keeps shared snapshots while another ${kind} replica holds a reader`, async () => {
      const schema = `aicr_tgrep_${randomUUID().replaceAll("-", "")}`;
      const open = () => kind === "sqlite" ? Promise.resolve(createStoreDb(join(root, "search.sqlite"))) :
        createStoreDb({ kind: "postgres", url: pgUrl!, schema });
      const primary = await open();
      const replica = await open();
      const primaryLeases = createSearchSnapshotLeaseStore(primary, "fixture");
      const replicaLeases = createSearchSnapshotLeaseStore(replica, "fixture");
      const options = { config: resolveSearchTgrepConfig(undefined), now: () => now,
        spawnProcess: ((command: string, args: string[], spawnOptions: SpawnOptions) => testTgrep
          ? spawn(command === "tgrep" ? testTgrep : command, args, spawnOptions)
          : spawnIndexer(command, args, spawnOptions)) as typeof spawn };
      const first = new TgrepIndexManager({ ...options, snapshotLeases: primaryLeases });
      const second = new TgrepIndexManager({ ...options, snapshotLeases: replicaLeases });
      const key = { root: "lease-fixture", snapshot: "one" };
      try {
        const held = await first.prepare(prepareInput());
        const alsoHeld = await first.prepare(prepareInput());
        try {
          expect(held.state).toBe("ready");
          expect(alsoHeld.cacheRoot).toEqual(held.cacheRoot);
          now += options.config.cleanupAfterMs + dayMs;
          await second.sweepWorkspacesRoot(root);
          await held.release?.();
          await second.sweepWorkspacesRoot(root);
          expect(await readFile(join(held.checkoutDir, "app.ts"), "utf8")).toBe("first.revision\n");
        } finally {
          await held.release?.();
          await alsoHeld.release?.();
        }
        await second.sweepWorkspacesRoot(root);
        await expect(readFile(join(held.checkoutDir, "app.ts"))).rejects.toMatchObject({ code: "ENOENT" });

        const abandoned = await primaryLeases.acquire(key);
        const other = await primaryLeases.acquire({ ...key, snapshot: "two" });
        expect(await abandoned.renew()).toBe(true);
        expect(await replicaLeases.retire(key, () => true)).toBe(false);
        const expire = "UPDATE review_search_snapshot_readers SET expires_at = 0 WHERE namespace = 'fixture' AND root_id = 'lease-fixture' AND snapshot_id = 'one'";
        if (primary.kind === "sqlite") primary.sqlite.exec(expire);
        else await primary.pool.query(expire);
        expect(await abandoned.renew()).toBe(false);
        expect(await replicaLeases.retire(key, () => true)).toBe(true);
        await replicaLeases.prune();
        expect(await other.renew()).toBe(true);
        await other.release();
      } finally {
        await closeStoreDb(replica);
        if (primary.kind === "postgres") await primary.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
        await closeStoreDb(primary);
      }
    }, 20_000);
  }

  it("archives a normal Git repository and rebases only sandbox index metadata", async () => {
    const manager = new TgrepIndexManager({
      config: resolveSearchTgrepConfig(undefined),
      spawnProcess: spawnIndexer as typeof spawn,
    });
    const handle = await manager.prepare(prepareInput());
    expect(handle.state).toBe("ready");
    expect(await readFile(join(handle.checkoutDir, "app.ts"), "utf8")).toBe(
      "first.revision\n",
    );
    const host = JSON.parse(
      await readFile(join(handle.indexDir, "meta.json"), "utf8"),
    );
    const sandbox = JSON.parse(
      await readFile(join(handle.sandboxIndexDir!, "meta.json"), "utf8"),
    );
    expect(host.root_path).toBe(handle.checkoutDir);
    expect(sandbox).toEqual({
      ...host,
      root_path: "/workspace/tgrep-cache/checkout",
    });
    expect(
      await readFile(join(handle.sandboxIndexDir!, "index.bin"), "utf8"),
    ).toBe("fixture");
  });

  it("measures ready and residual data without counting hard links twice", async () => {
    const cacheRoot = join(root, ".tgrep-cache");
    const snapshot = join(cacheRoot, "aicr-tgrep-ready");
    await mkdir(join(snapshot, "checkout"), { recursive: true });
    await mkdir(join(snapshot, "index"));
    await mkdir(join(snapshot, "sandbox-index"));
    await writeFile(join(snapshot, "ready.json"), "{}");
    await writeFile(join(snapshot, "checkout", "file.txt"), "abc");
    const index = join(snapshot, "index", "files.bin");
    await writeFile(index, "index");
    await link(index, join(snapshot, "sandbox-index", "files.bin"));
    const unready = join(cacheRoot, "aicr-tgrep-incomplete");
    await mkdir(unready);
    await writeFile(join(unready, "partial"), "four");
    expect(await measureTgrepCacheRoots([cacheRoot, cacheRoot], "aicr-tgrep-", "ready.json")).toEqual({
      bytes: { checkout: 3n, index: 7n, residual: 4n }, readySnapshots: 1, incomplete: false,
    });
    for (const reason of [new Error("cancelled"), new DOMException("deadline", "TimeoutError")]) {
      expect(await measureTgrepCacheRoots([cacheRoot], "aicr-tgrep-", "ready.json", AbortSignal.abort(reason))).toEqual({
        bytes: { checkout: 0n, index: 0n, residual: 0n }, readySnapshots: 0, incomplete: true,
      });
    }
    const manager = new TgrepIndexManager({ config: resolveSearchTgrepConfig(undefined), now: () => now });
    await manager.sweepAndMeasure(root);
    expect(manager.prometheus()).toContain('aicr_tgrep_cache_bytes{component="index",accounting="logical_unique"} 7');
    expect(manager.prometheus()).toContain("aicr_tgrep_snapshots 1");
    expect(manager.prometheus()).toContain(`aicr_tgrep_cache_sample_timestamp_seconds ${now / 1000}`);
  });

  it("retains a partial inventory at the entry limit and separates sweep failures", async () => {
    const cacheRoot = join(root, "limited-cache");
    await mkdir(cacheRoot);
    await writeFile(join(cacheRoot, "a"), "a");
    await writeFile(join(cacheRoot, "b"), "b");
    expect(await measureTgrepCacheRoots([cacheRoot], "aicr-tgrep-", "ready.json", undefined, 2)).toEqual({
      bytes: { checkout: 0n, index: 0n, residual: 1n }, readySnapshots: 0, incomplete: true,
    });

    const empty = join(root, "empty");
    await mkdir(empty);
    const logs: string[] = [];
    const measureFailure = vi.fn(async () => { throw new Error("measurement failed"); });
    const manager = new TgrepIndexManager({ config: resolveSearchTgrepConfig(undefined), measureCacheRoots: measureFailure,
      logger: record => { logs.push(record.msg); } });
    await expect(manager.sweepAndMeasure(empty)).resolves.toBeUndefined();
    expect(logs).toEqual(["tgrep cache inventory failed"]);
    expect(manager.prometheus()).toContain("aicr_tgrep_cache_inventory_errors_total 1");
    const notDirectory = join(root, "not-directory");
    await writeFile(notDirectory, "x");
    await expect(manager.sweepAndMeasure(notDirectory)).rejects.toThrow();
    expect(measureFailure).toHaveBeenCalledOnce();
    expect(manager.prometheus()).toContain("aicr_tgrep_cache_inventory_errors_total 1");

    const partialLogs: string[] = [];
    const partial = new TgrepIndexManager({ config: resolveSearchTgrepConfig(undefined), now: () => now,
      measureCacheRoots: async () => ({ bytes: { checkout: 0n, index: 0n, residual: 1n }, readySnapshots: 0, incomplete: true }),
      logger: record => { partialLogs.push(record.msg); } });
    await expect(partial.sweepAndMeasure(empty)).resolves.toBeUndefined();
    expect(partialLogs).toEqual(["tgrep cache inventory incomplete"]);
    expect(partial.prometheus()).toContain("aicr_tgrep_cache_inventory_errors_total 1");
    expect(partial.prometheus()).toContain("aicr_tgrep_cache_inventory_complete 0");
  });

  it.each([0, 2])(
    "drains delayed Git archive padding before handling exit %i",
    async (exitCode) => {
      const archivePath = join(root, "fixture.tar");
      const { stdout } = await exec(
        "git",
        ["archive", "--format=tar", revision],
        { cwd: sourceRoot, encoding: "buffer" },
      );
      await writeFile(archivePath, stdout);
      const producer = `
      process.stdout.write(require("node:fs").readFileSync(process.argv[1]));
      setTimeout(() => {
        process.exitCode = Number(process.argv[2]);
        process.stdout.end(Buffer.alloc(10_240));
      }, 250);
    `;
      const manager = new TgrepIndexManager({
        config: resolveSearchTgrepConfig(undefined),
        spawnProcess: ((
          command: string,
          args: string[],
          options: SpawnOptions,
        ) =>
          command === "git"
            ? spawn(
                process.execPath,
                ["-e", producer, archivePath, String(exitCode)],
                options,
              )
            : spawnIndexer(command, args, options)) as typeof spawn,
        logger: () => {},
      });

      const input = prepareInput();
      const handle = await manager.prepare(input);
      if (exitCode === 0) {
        expect(handle.state).toBe("ready");
        expect(await readFile(join(handle.checkoutDir, "app.ts"), "utf8")).toBe(
          "first.revision\n",
        );
      } else {
        expect(handle).toMatchObject({
          state: "degraded",
          detail: "git archive failed (exit 2)",
        });
        expect(await readdir(manager.cacheRootFor(input))).toEqual([]);
      }
    },
  );

  it("reuses fresh snapshots, separates concurrent revisions and renews on TTL in full-build mode", async () => {
    const spawnProcess = vi.fn(spawnIndexer);
    const manager = new TgrepIndexManager({
      config: { ...resolveSearchTgrepConfig(undefined), incremental: false },
      spawnProcess: spawnProcess as typeof spawn,
      now: () => now,
    });
    const secondRevision = await commit("second.revision\n");
    const [first, duplicate, second] = await Promise.all([
      manager.prepare(prepareInput()),
      manager.prepare(prepareInput()),
      manager.prepare(prepareInput(secondRevision)),
    ]);
    expect(duplicate.indexDir).toBe(first.indexDir);
    expect(second.indexDir).not.toBe(first.indexDir);
    expect(await readFile(join(first.checkoutDir, "app.ts"), "utf8")).toBe(
      "first.revision\n",
    );
    expect(await readFile(join(second.checkoutDir, "app.ts"), "utf8")).toBe(
      "second.revision\n",
    );
    expect(
      spawnProcess.mock.calls.filter(([, args]) => args[0] === "index"),
    ).toHaveLength(2);

    now += dayMs;
    const renewed = await manager.prepare(prepareInput());
    expect(renewed.indexDir).not.toBe(first.indexDir);
    expect(manager.statistics().evaluation.lookup).toMatchObject({ hit: 1, absent: 2, ttl: 1, measured: 4, expiryRate: 0.25 });
    await manager.sweepAndMeasure(root);
    expect(manager.statistics().cache).toMatchObject({ readySnapshots: 3, expiredSnapshots: 2 });

    const metrics = manager.metrics.prometheus();
    expect(metrics).toContain('aicr_tgrep_snapshot_lookups_total{outcome="hit"} 1');
    expect(metrics).toContain('aicr_tgrep_snapshot_lookups_total{outcome="miss"} 3');
    expect(metrics).toContain('aicr_tgrep_build_duration_seconds_count{outcome="ready"} 3');
    expect(metrics).toContain('aicr_tgrep_snapshot_wait_duration_seconds_count 4');
    expect(await readFile(join(first.checkoutDir, "app.ts"), "utf8")).toBe(
      "first.revision\n",
    );
    first.release?.();
    duplicate.release?.();
    await manager.sweepWorkspacesRoot(root);
    await expect(readdir(first.cacheRoot)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readdir(renewed.cacheRoot)).toContain("ready.json");
  });

  it("separates instances sharing one workspace definition in an external cache", () => {
    const manager = new TgrepIndexManager({
      config: resolveSearchTgrepConfig({
        tgrep: { data_dir: join(root, "external") },
      }),
    });
    expect(
      manager.cacheRootFor(prepareInput(revision, join(root, "instance-a"))),
    ).not.toBe(
      manager.cacheRootFor(prepareInput(revision, join(root, "instance-b"))),
    );
  });

  it("expires idle generations and legacy caches while protecting leased snapshots", async () => {
    const manager = new TgrepIndexManager({
      config: resolveSearchTgrepConfig(undefined),
      spawnProcess: spawnIndexer as typeof spawn,
      now: () => now,
    });
    const instanceRoot = join(root, "nested", "workspace", "instance");
    const input = prepareInput(revision, instanceRoot);
    const [first, second] = await Promise.all([
      manager.prepare(input),
      manager.prepare(input),
    ]);
    const legacy = manager.cacheRootFor(input);
    await mkdir(join(legacy, "checkout"));
    await writeFile(
      join(legacy, "meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        lastUsedAt: new Date(now).toISOString(),
        serverPid: process.pid,
      }),
    );
    first.release?.();
    first.release?.();
    now += 8 * dayMs;
    await manager.sweepWorkspacesRoot(root);
    expect(await readdir(first.cacheRoot)).toContain("ready.json");
    await expect(readdir(join(legacy, "checkout"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    second.release?.();
    await manager.sweepWorkspacesRoot(root);
    await expect(readdir(first.cacheRoot)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("cleans failed builds and allows the same revision to retry", async () => {
    let fail = true;
    const manager = new TgrepIndexManager({
      config: resolveSearchTgrepConfig(undefined),
      spawnProcess: ((
        command: string,
        args: string[],
        options: SpawnOptions,
      ) =>
        fail && command === "tgrep" && args[0] === "index"
          ? spawn(process.execPath, ["-e", "process.exit(2)"], options)
          : spawnIndexer(command, args, options)) as typeof spawn,
      logger: () => {},
    });
    const input = prepareInput();
    expect((await manager.prepare(input)).state).toBe("degraded");
    expect(await readdir(manager.cacheRootFor(input))).toEqual([]);
    fail = false;
    expect((await manager.prepare(input)).state).toBe("ready");
    const metrics = manager.metrics.prometheus();
    expect(metrics).toContain('aicr_tgrep_snapshot_lookups_total{outcome="miss"} 2');
    expect(metrics).toContain('aicr_tgrep_snapshot_lookups_total{outcome="error"} 0');
    expect(metrics).toContain('aicr_tgrep_build_duration_seconds_count{outcome="failed"} 1');
  });

  it("degrades without spawning for disabled and cancelled reviews", async () => {
    const spawnProcess = vi.fn(spawnIndexer);
    const disabled = new TgrepIndexManager({
      config: resolveSearchTgrepConfig({ tgrep: { enabled: false } }),
      spawnProcess: spawnProcess as typeof spawn,
    });
    expect(await disabled.prepare(prepareInput())).toMatchObject({
      state: "degraded",
      detail: "disabled",
    });
    const enabled = new TgrepIndexManager({
      config: resolveSearchTgrepConfig(undefined),
      spawnProcess: spawnProcess as typeof spawn,
      logger: () => {},
    });
    expect(
      await enabled.prepare({ ...prepareInput(), signal: AbortSignal.abort() }),
    ).toMatchObject({ state: "degraded" });
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(disabled.metrics.prometheus()).toContain('aicr_tgrep_snapshot_lookups_total{outcome="bypass"} 1');
    expect(enabled.metrics.prometheus()).toContain('aicr_tgrep_snapshot_lookups_total{outcome="bypass"} 1');
    expect(await enabled.prepare({ ...prepareInput(), sourceRoot: join(root, "missing") })).toMatchObject({ state: "degraded" });
    expect(enabled.metrics.prometheus()).toContain('aicr_tgrep_snapshot_lookups_total{outcome="error"} 1');
  });

  it("aborts an in-flight index build without publishing a snapshot", async () => {
    const controller = new AbortController();
    const startIndex = vi.fn();
    const manager = new TgrepIndexManager({
      config: resolveSearchTgrepConfig(undefined),
      spawnProcess: ((
        command: string,
        args: string[],
        options: SpawnOptions,
      ) => {
        if (command !== "tgrep" || args[0] !== "index")
          return spawnIndexer(command, args, options);
        const child = spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 1000)"],
          options,
        );
        child.once("spawn", () => {
          startIndex();
          controller.abort();
        });
        return child;
      }) as typeof spawn,
      logger: () => {},
    });
    const input = { ...prepareInput(), signal: controller.signal };
    expect(await manager.prepare(input)).toMatchObject({ state: "degraded" });
    expect(startIndex).toHaveBeenCalledOnce();
    expect(await readdir(manager.cacheRootFor(input))).toEqual([]);
  });

  it.skipIf(!testTgrep)(
    "queries a real v1.2.7 index with host and remapped metadata",
    async () => {
      const spawnProcess = ((
        command: string,
        args: string[],
        options: SpawnOptions,
      ) =>
        spawn(
          command === "tgrep" ? testTgrep! : command,
          args,
          options,
        )) as typeof spawn;
      const manager = new TgrepIndexManager({
        config: resolveSearchTgrepConfig(undefined),
        spawnProcess,
        now: () => now,
      });
      const handle = await manager.prepare(prepareInput());
      expect(handle.state).toBe("ready");
      const reused = await manager.prepare(prepareInput());
      expect(reused.cacheRoot).toBe(handle.cacheRoot);
      now += dayMs;
      const rebuilt = await manager.prepare(prepareInput());
      expect(rebuilt.state).toBe("ready");
      expect(rebuilt.cacheRoot).not.toBe(handle.cacheRoot);
      expect(manager.metrics.prometheus()).toContain('aicr_tgrep_snapshot_lookups_total{outcome="hit"} 1');
      expect(manager.metrics.prometheus()).toContain('aicr_tgrep_snapshot_lookups_total{outcome="miss"} 2');
      const query = { pattern: "first.revision", literal: true };
      const searchOptions = { indexDir: handle.indexDir, sourceDir: handle.checkoutDir, spawnProcess };
      const plain = await executeTgrepSearch(query, searchOptions);
      const observed = vi.fn();
      const sampled = await executeTgrepSearch(query, { ...searchOptions, samplePlan: true, observe: observed });
      expect(plain).toMatch(/app\.ts:1:first\.revision/u);
      expect(sampled).toBe(plain);
      expect(observed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: "matched", truncated: false,
        plan: expect.objectContaining({ kind: "indexed", candidates: 1, total: 1 }) }));

      // Reproduce a container's different mount destination on the test host.
      const mountedCheckout = join(root, "mounted-checkout");
      await mkdir(mountedCheckout);
      await writeFile(join(mountedCheckout, "app.ts"), "first.revision\n");
      const indexDir = handle.sandboxIndexDir!;
      const metaPath = join(indexDir, "meta.json");
      const meta = JSON.parse(await readFile(metaPath, "utf8"));
      await writeFile(
        metaPath,
        JSON.stringify({ ...meta, root_path: mountedCheckout }),
      );
      const result = await exec(
        testTgrep!,
        [
          "--stats",
          "--hidden",
          "--index-path",
          indexDir,
          "--",
          query.pattern,
          ".",
        ],
        { cwd: mountedCheckout },
      );
      expect(result.stdout).toMatch(/app\.ts.*first\.revision/u);
      expect(result.stderr).toContain("Query plan:");
    },
  );

  it("quarantines corrupted sealed generations once and preserves existing leases", async () => {
    const input = prepareInput();
    const observe = vi.fn();
    const manager = new TgrepIndexManager({
      config: { ...resolveSearchTgrepConfig(undefined), incremental: true },
      spawnProcess: spawnIndexer as typeof spawn, now: () => now, observe,
    });
    const faultCases = [
      async (handle: Awaited<ReturnType<typeof manager.prepare>>) => rm(join(handle.indexDir, "lookup.bin")),
      async (handle: Awaited<ReturnType<typeof manager.prepare>>) => writeFile(join(handle.indexDir, "index.bin"), "damaged"),
      async (handle: Awaited<ReturnType<typeof manager.prepare>>) => writeFile(join(handle.indexDir, "meta.json"),
        JSON.stringify({ complete: true, root_path: join(root, "wrong-checkout") })),
      async (handle: Awaited<ReturnType<typeof manager.prepare>>) => {
        const file = join(handle.cacheRoot, "seal.json");
        const seal = JSON.parse(await readFile(file, "utf8"));
        seal.ready.revision = "f".repeat(40);
        await writeFile(file, JSON.stringify(seal));
      },
    ];
    let handle = await manager.prepare(input);
    for (const inject of faultCases) {
      expect(handle.state).toBe("ready");
      await inject(handle);
      const next = await manager.prepare(input);
      expect(next.state).toBe("ready");
      expect(next.cacheRoot).not.toBe(handle.cacheRoot);
      expect(await readFile(join(handle.checkoutDir, "app.ts"), "utf8")).toBe("first.revision\n");
      await handle.release?.();
      handle = next;
    }
    const again = await manager.prepare(input);
    expect(again.cacheRoot).toBe(handle.cacheRoot);
    expect(observe.mock.calls.map(([event]) => event).filter(event => event.kind === "quarantine")).toHaveLength(faultCases.length);
    expect(manager.statistics().evaluation.validation.lookup).toMatchObject({
      missing: 1, content: 1, binding: 2, completed: 5, required: 5, detectionRate: 0.8, coverage: 1,
    });
    await again.release?.();
    await handle.release?.();
  });

  it("learns from successful builds by scope, re-probes and ignores stale or damaged history", async () => {
    const state = await readBuildCosts(root, "repo-A", now, dayMs);
    const record = (outcome: string, duration: number) => recordBuildCost(root, state, outcome, duration, now);
    await record("seeded", 3000);
    await record("attempt_cancelled", 100);
    expect(state.incremental).toEqual([]);
    for (let i = 0; i < 2; i++) {
      expect(chooseBuild(state)).toBe("incremental");
      await record("published", 900);
    }
    for (let i = 0; i < 2; i++) {
      expect(chooseBuild(state)).toBe("control_full");
      await record("control_full", 350);
    }
    expect(chooseBuild(await readBuildCosts(root, "repo-A", now, dayMs))).toBe("adaptive_full");
    expect(chooseBuild(await readBuildCosts(root, "repo-B", now, dayMs))).toBe("incremental");
    expect(chooseBuild(await readBuildCosts(root, "repo-A", now + dayMs, dayMs))).toBe("incremental");
    const noisy = { ...state, incremental: [758, 951], full: [510, 538, 845] };
    expect(chooseBuild(noisy)).toBe("adaptive_full");
    expect(chooseBuild({ ...noisy, full: [510, 845] })).toBe("incremental");
    for (let n = 0; n < 5; n++) await record("adaptive_full", 320);
    expect(chooseBuild(state)).toBe("incremental");
    await record("fallback_ready", 1100);
    await record("fallback_failed", 1200);
    expect(chooseBuild(state)).toBe("adaptive_full");
    expect(state.incremental).toEqual([900, 900]);
    expect(state.full).toHaveLength(7);
    const good = { ...state, failures: 0, consecutive: 1, full: Array(8).fill(1000), incremental: Array(8).fill(800) };
    expect(chooseBuild(good)).toBe("incremental");
    expect(chooseBuild({ ...good, consecutive: 7 })).toBe("control_full");
    expect(chooseBuild({ ...good, incremental: [...good.incremental.slice(1), 1001] })).toBe("adaptive_full");
    expect(chooseBuild({ ...good, incremental: Array(8).fill(901) })).toBe("adaptive_full");
    await writeFile(join(root, ".aicr-tgrep-cost-v1.json"), "bad entry");
    expect((await readBuildCosts(root, "repo-A", now, dayMs)).full).toEqual([]);
  });

  it("caches a failed isolation probe briefly and keeps full builds and hits usable", async () => {
    let now = Date.now();
    const probe = vi.fn(async () => false);
    const update = vi.fn();
    const manager = new TgrepIndexManager({ config: resolveSearchTgrepConfig(undefined), now: () => now,
      spawnProcess: spawnIndexer as typeof spawn, incrementalHost: {
        lock: async () => ({ release: async () => {} }), probe, update }, logger: () => {} });
    for (const id of [revision, await commit("second"), await commit("third")]) {
      if (id !== revision && probe.mock.calls.length && manager.statistics().builds.ready === 2) now += 61_000;
      const input = prepareInput(id);
      const first = await manager.prepare(input);
      expect(first.state).toBe("ready");
      const hit = await manager.prepare(input);
      expect(hit.indexDir).toBe(first.indexDir);
      await hit.release?.();
      await first.release?.();
    }
    expect(probe).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
    expect(manager.statistics().evaluation.incremental.isolation_unavailable).toBe(3);
    expect(manager.statistics().evaluation.lookup.sameRevisionRate).toBe(0.5);
  });

  it("runs a full control without updating the private predecessor and serves the resulting cache hit", async () => {
    const modes: string[] = [];
    const host: TgrepIncrementalHost = {
      lock: async () => ({ release: async () => {} }), probe: async () => true,
      update: async (mode, checkout, index) => {
        modes.push(mode);
        await exec(process.execPath, ["-e", fakeIndex, index, checkout]);
      },
    };
    const create = () => new TgrepIndexManager({ config: resolveSearchTgrepConfig(undefined),
      spawnProcess: spawnIndexer as typeof spawn, incrementalHost: host, logger: () => {} });
    const manager = create();
    for (let i = 0; i < 3; i++) {
      const handle = await manager.prepare(prepareInput(i ? await commit("revision " + i) : revision));
      expect(handle.state).toBe("ready");
      await handle.release?.();
    }
    const restarted = create();
    const input = prepareInput(await commit("revision three"));
    const control = await restarted.prepare(input);
    expect(control.state).toBe("ready");
    const reused = await restarted.prepare(input);
    expect(reused.indexDir).toBe(control.indexDir);
    expect(await readFile(join(control.checkoutDir, "app.ts"), "utf8")).toBe("revision three");
    expect(modes).toEqual(["seed", "reconcile", "reconcile"]);
    expect(restarted.statistics()).toMatchObject({ evaluation: { incremental: {
      requested: 1, control_full: 1, attempts: 0, fallback_ready: 0 } }, lookups: { hit: 1, miss: 1 } });
    await Promise.all([control.release?.(), reused.release?.()]);
  });

  it("falls back once after an interrupted reconciliation and cannot reuse the dirty builder", async () => {
    const modes: string[] = [];
    const host: TgrepIncrementalHost = {
      lock: async () => ({ release: async () => {} }), probe: async () => true,
      update: async (mode, checkout, index) => {
        modes.push(mode);
        if (mode === "reconcile") throw new Error("interrupted");
        await exec(process.execPath, ["-e", fakeIndex, index, checkout]);
      },
    };
    const spawnProcess = vi.fn(spawnIndexer);
    const manager = new TgrepIndexManager({
      config: { ...resolveSearchTgrepConfig(undefined), incremental: true },
      spawnProcess: spawnProcess as unknown as typeof spawn, incrementalHost: host,
    });
    const a = await manager.prepare(prepareInput());
    const b = await manager.prepare(prepareInput(await commit("second.revision\n")));
    const c = await manager.prepare(prepareInput(await commit("third.revision\n")));
    expect([a.state, b.state, c.state]).toEqual(["ready", "ready", "ready"]);
    expect(modes).toEqual(["seed", "reconcile", "seed"]);
    expect(spawnProcess.mock.calls.filter(([name, args]) => name === "tgrep" && args[0] === "index")).toHaveLength(1);
    expect(await readFile(join(a.checkoutDir, "app.ts"), "utf8")).toBe("first.revision\n");
    expect(await readFile(join(b.checkoutDir, "app.ts"), "utf8")).toBe("second.revision\n");
    expect(manager.statistics().evaluation.incremental).toMatchObject({
      requested: 3, attempts: 1, successRate: 0, seeded: 2, fallback_ready: 1,
    });
    await Promise.all([a.release?.(), b.release?.(), c.release?.()]);
  });

  it("rejects a modified private predecessor instead of reusing its verified manifest", async () => {
    const modes: string[] = [];
    const host: TgrepIncrementalHost = {
      lock: async () => ({ release: async () => {} }), probe: async () => true,
      update: async (mode, checkout, index) => {
        modes.push(mode);
        await exec(process.execPath, ["-e", fakeIndex, index, checkout]);
      },
    };
    const manager = new TgrepIndexManager({
      config: { ...resolveSearchTgrepConfig(undefined), incremental: true },
      spawnProcess: spawnIndexer as typeof spawn, incrementalHost: host, logger: () => {},
    });
    const a = await manager.prepare(prepareInput());
    const b = await manager.prepare(prepareInput(await commit("second.revision\n")));
    expect(modes).toEqual(["seed", "reconcile"]);
    const predecessor = join(a.cacheRoot, "..", builderDirectory, "checkout", "app.ts");
    const original = await stat(predecessor);
    await writeFile(predecessor, "forged.revision\n");
    await utimes(predecessor, original.atime, original.mtime);
    expect((await stat(predecessor)).size).toBe(original.size);
    const c = await manager.prepare(prepareInput(await commit("third.revision\n")));
    expect([a.state, b.state, c.state]).toEqual(["ready", "ready", "ready"]);
    expect(modes).toEqual(["seed", "reconcile", "seed"]);
    expect(await readFile(join(c.checkoutDir, "app.ts"), "utf8")).toBe("third.revision\n");
    await Promise.all([a.release?.(), b.release?.(), c.release?.()]);
  });

  it.skipIf(!testTgrep)("reuses a real private index across changed archives and preserves old readers", async () => {
    const exe = testTgrep!;
    const spawnProcess = ((command: string, args: string[], opts: SpawnOptions) =>
      spawn(command === "tgrep" ? exe : command, args, opts)) as typeof spawn;
    const update = vi.fn<TgrepIncrementalHost["update"]>(async (mode, checkout, index, _lock, signal) => {
      if (mode === "reconcile") await reconcileTgrep(exe, checkout, index, signal);
      else await exec(exe, ["index", "--no-ignore", "--hidden", "--index-path", index, checkout], { signal });
    });
    const host: TgrepIncrementalHost = { lock: async () => ({ release: async () => {} }), probe: async () => true, update };
    const manager = new TgrepIndexManager({
      config: resolveSearchTgrepConfig(undefined),
      spawnProcess, incrementalHost: host, logger: () => {},
    });
    await writeFile(join(sourceRoot, ".gitattributes"), "excluded.txt export-ignore\nexpand.txt export-subst\n");
    await writeFile(join(sourceRoot, "excluded.txt"), "excluded-token\n");
    await writeFile(join(sourceRoot, "expand.txt"), "hash:$Format:%H$\n");
    await writeFile(join(sourceRoot, "old.txt"), "rename-token\n");
    await writeFile(join(sourceRoot, "drop.txt"), "deleted-token\n");
    await runGit(["add", "-A"]);
    const a = await commit("equal-older\n");
    const original = await manager.prepare(prepareInput(a));
    await rename(join(sourceRoot, "old.txt"), join(sourceRoot, "new.txt"));
    await rm(join(sourceRoot, "drop.txt"));
    await writeFile(join(sourceRoot, ".hidden.txt"), "hidden-token\n");
    await runGit(["add", "-A"]);
    const b = await commit("equal-newer\n");
    const next = await manager.prepare(prepareInput(b));
    expect([original.state, next.state]).toEqual(["ready", "ready"]);
    const actual = (handle: typeof original, pattern: string) => executeTgrepSearch({ pattern, literal: true }, {
      sourceDir: handle.checkoutDir, indexDir: handle.indexDir, spawnProcess,
    });
    for (const pattern of ["equal-older", "equal-newer", "excluded-token", "deleted-token", "rename-token", "hidden-token", b]) {
      const plain = await exec(exe, ["--no-index", "--no-ignore", "--no-heading", "--line-number", "--with-filename",
        "--path-separator", "/", "--hidden", "--fixed-strings", "--", pattern, "."], { cwd: next.checkoutDir })
        .then(value => value.stdout.trimEnd(), (error: { code: number; stdout: string }) => {
          if (error.code !== 1 || error.stdout) throw error;
          return "(no matches)";
        });
      expect(await actual(next, pattern), pattern).toBe(plain);
    }
    expect(await actual(original, "equal-older")).toContain("app.ts:1:equal-older");
    expect((await manager.prepare(prepareInput(a))).cacheRoot).toBe(original.cacheRoot);
    expect(update.mock.calls.map(([mode]) => mode)).toEqual(["seed", "reconcile"]);
    expect(manager.statistics().evaluation.incremental).toMatchObject({ requested: 2, published: 1, seeded: 1, attempts: 1,
      coverage: 0.5, successRate: 1 });
    await original.release?.();
    await next.release?.();
  }, 30_000);
});

describe("buildTgrepGuidance", () => {
  const ready = {
    enabled: true,
    state: "ready" as const,
    cacheRoot: "/cache",
    checkoutDir: "/cache/checkout",
    indexDir: "/cache/index",
    sandboxIndexDir: "/cache/sandbox-index",
  };

  it("advertises only the current route's capabilities", () => {
    expect(buildTgrepGuidance(ready, "native")).toContain('"/cache/index"');
    expect(buildTgrepGuidance(ready, "container")).toContain(
      '"/workspace/tgrep-cache/index"',
    );
    expect(buildTgrepGuidance(ready, "container")).toContain(
      "wait for the host result",
    );
    const nativeLlm = buildTgrepGuidance(ready, "host-tools");
    expect(nativeLlm).toContain("next pass");
    expect(nativeLlm).not.toContain("/cache");
    const builtin = buildTgrepGuidance(ready, "builtin");
    expect(builtin).toContain("aicr.search_code when available");
    expect(builtin).not.toContain("/cache");
    expect(buildTgrepGuidance(undefined, "builtin")).toBe(builtin);
    expect(buildTgrepGuidance(undefined, "host-tools")).toContain(
      "aicr.fetch_more_context",
    );
  });
});
