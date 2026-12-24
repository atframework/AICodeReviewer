import { execFile } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SDK_DIR = resolve(REPO_ROOT, "packages/plugin-sdk");
const PACK_WORK_DIR = resolve(REPO_ROOT, "build/tmp/p02-standalone-pack");

describe("P02 standalone blank-project SDK installation, compilation, and execution", () => {
  it(
    "packs @aicr/plugin-sdk, installs ONLY the tarball in an isolated blank project, compiles and runs independent output + scorer plugins",
    async () => {
      rmSync(PACK_WORK_DIR, { recursive: true, force: true });
      mkdirSync(PACK_WORK_DIR, { recursive: true });

      // 1. Pack @aicr/plugin-sdk into a real npm tarball via pnpm pack
      const packOut = await execFileAsync(
        process.platform === "win32" ? "cmd.exe" : "pnpm",
        process.platform === "win32"
          ? ["/c", "pnpm", "pack", "--pack-destination", PACK_WORK_DIR]
          : ["pack", "--pack-destination", PACK_WORK_DIR],
        { cwd: SDK_DIR, timeout: 60_000 },
      );
      const tgzName = packOut.stdout
        .trim()
        .split(/\r?\n/u)
        .map((l) => l.trim())
        .filter((l) => l.endsWith(".tgz"))
        .pop();
      expect(tgzName).toBeTruthy();
      const tarballPath = resolve(PACK_WORK_DIR, tgzName!);

      // 2. Create a completely isolated blank consumer project outside workspace globs
      const consumerDir = resolve(PACK_WORK_DIR, "blank-consumer");
      const srcDir = resolve(consumerDir, "src");
      mkdirSync(srcDir, { recursive: true });

      // Extract the packed tarball directly into node_modules/@aicr/plugin-sdk and copy zod
      // so the test works deterministically even in fully offline environments with zero workspace links.
      const sdkTarget = resolve(consumerDir, "node_modules/@aicr/plugin-sdk");
      mkdirSync(sdkTarget, { recursive: true });
      await execFileAsync("tar", ["-xzf", tarballPath, "-C", sdkTarget, "--strip-components=1"], {
        timeout: 30_000,
      });
      const zodSrc = resolve(SDK_DIR, "node_modules/zod");
      const zodTarget = resolve(consumerDir, "node_modules/zod");
      cpSync(zodSrc, zodTarget, { recursive: true, dereference: true });

      writeFileSync(
        resolve(consumerDir, "package.json"),
        JSON.stringify(
          {
            name: "external-blank-plugin-consumer",
            version: "0.0.1",
            type: "module",
            dependencies: {
              "@aicr/plugin-sdk": `file:${tarballPath.replace(/\\/gu, "/")}`,
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      writeFileSync(
        resolve(consumerDir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              module: "NodeNext",
              moduleResolution: "NodeNext",
              strict: true,
              outDir: "dist",
              rootDir: "src",
              skipLibCheck: true,
            },
            include: ["src/**/*.ts"],
          },
          null,
          2,
        ),
        "utf8",
      );

      // Write an independent external HTTP output plugin + Scorer-only plugin + runner
      writeFileSync(
        resolve(srcDir, "index.ts"),
        `import { definePlugin, Port, type BindingId, type ContributionId, type WorkspaceId } from "@aicr/plugin-sdk";
import type { Delivery, Method } from "@aicr/plugin-sdk/contracts/output";
import type { Scorer } from "@aicr/plugin-sdk/contracts/evaluation";
import { FakeClock, RecordingReceiver, TestHost, runDeliveryConformanceSuite, runScorerConformanceSuite } from "@aicr/plugin-sdk/testing";

const externalOutputPlugin = definePlugin<{ destination: BindingId; credential: BindingId; method: Method; template: BindingId }>({
  async activate(ctx) {
    const { destination, credential, method, template } = ctx.config;
    const egress = ctx.use(Port.Egress, destination);
    const status = egress.status?.bind(egress);
    const impl: Delivery = {
      prepare: (input, call) => egress.prepare({ resultRef: input.resultRef, destination, credential, method, template }, call),
      send: (intent, call) => egress.dispatch({ intentId: intent.id, digest: intent.digest }, call),
      ...(status ? { reconcile: (intent, call) => status({ intentId: intent.id, digest: intent.digest }, call) } : {}),
    };
    ctx.provide(Port.Output, "external-http" as ContributionId, impl);
  },
});

const externalScorerPlugin = definePlugin({
  async activate(ctx) {
    const scorer: Scorer = {
      async score({ trial, labels }) {
        return {
          trialId: trial.trialId,
          scorerId: "external.community.scorer",
          metricVersion: "1.0.0",
          comparable: true,
          points: [{ key: "checks", version: "1.0.0", numerator: labels.checklistIds.length, denominator: labels.checklistIds.length, value: 1, unit: "ratio" }],
        };
      },
    };
    ctx.provide(Port.Scorer, "community" as ContributionId, scorer);
  },
});

async function main() {
  const clock = new FakeClock();
  const receiver = new RecordingReceiver(clock);
  const host = new TestHost(clock);
  host.registerBinding(Port.Egress, "ci-target" as BindingId, receiver.createEgress({ supportsStatus: true }));

  await host.mount({
    manifest: {
      id: "ext.output.http",
      version: "1.0.0",
      sdk: "^1.0.0",
      wire: [1],
      entry: "./dist/index.js",
      provides: [{ port: "output", id: "external-http", version: 1 }],
      requires: [{ port: "egress", version: 1 }],
      permissions: ["delivery.send"],
    },
    plugin: externalOutputPlugin,
    config: { destination: "ci-target" as BindingId, credential: "cred-1" as BindingId, method: "POST", template: "tpl-1" as BindingId },
    workspaceId: "ws-ext" as WorkspaceId,
  });

  await host.mount({
    manifest: {
      id: "ext.scorer.community",
      version: "1.0.0",
      sdk: "^1.0.0",
      wire: [1],
      entry: "./dist/index.js",
      provides: [{ port: "scorer", id: "community", version: 1 }],
      permissions: [],
    },
    plugin: externalScorerPlugin,
    config: {},
    workspaceId: "ws-ext" as WorkspaceId,
  });

  const delivery = host.resolve(Port.Output, "external-http" as ContributionId, "ws-ext" as WorkspaceId);
  const delOutcome = await runDeliveryConformanceSuite({
    delivery,
    receiver,
    input: { resultRef: "res-1", resultVersion: "1", target: "pr/1", action: "publish", policy: {} },
    expectReconcile: true,
  });

  const scorer = host.resolve(Port.Scorer, "community" as ContributionId, "ws-ext" as WorkspaceId);
  const scoreOutcome = await runScorerConformanceSuite({
    scorer,
    trial: { trialId: "tr-1", caseId: "cs-1", changeId: "ch-1", arm: "graph", status: "completed", usageRefs: [], durationMs: 10 },
    labels: { caseId: "cs-1", checklistIds: ["k1", "k2"], confirmedDefectIds: [] },
  });

  await host.disposeAll();
  console.log(JSON.stringify({ ok: true, deliveries: receiver.deliveries.length, reconciled: delOutcome.reconciledReceipt?.state, scorerValue: scoreOutcome.points[0]?.value }));
}

main().catch((err) => {
  console.error(err);
  throw err;
});
`,
        "utf8",
      );

      // 3. Compile with TypeScript using ONLY the blank consumer's tsconfig & packed SDK
      const tscBin = resolve(REPO_ROOT, "node_modules/typescript/bin/tsc");
      await execFileAsync(process.execPath, [tscBin, "-p", resolve(consumerDir, "tsconfig.json")], {
        cwd: consumerDir,
        timeout: 30_000,
      });

      // 4. Run the compiled independent plugin outside the workspace
      const runOut = await execFileAsync(process.execPath, [resolve(consumerDir, "dist/index.js")], {
        cwd: consumerDir,
        timeout: 30_000,
      });
      const parsed = JSON.parse(runOut.stdout.trim()) as {
        readonly ok: boolean;
        readonly deliveries: number;
        readonly reconciled: string;
        readonly scorerValue: number;
      };
      expect(parsed).toEqual({ ok: true, deliveries: 1, reconciled: "confirmed", scorerValue: 1 });
    },
    60_000,
  );
});
