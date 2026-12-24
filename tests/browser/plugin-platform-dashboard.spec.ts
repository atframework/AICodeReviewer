import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, test } from "@playwright/test";

const ADMIN_TOKEN = "tok_pw_plugin_platform_admin";
const TMP_DIR = resolve("build/tmp/pw-plugin-platform");

interface ReadyEvent {
  readonly event: "platform_ready";
  readonly url: string;
  readonly port: number;
  readonly schemaVersion: string;
  readonly configLoaded: boolean;
  readonly workspaces: readonly string[];
}

async function startStandalonePlatform(dataDir: string): Promise<{
  readonly proc: ChildProcessWithoutNullStreams;
  readonly ready: ReadyEvent;
}> {
  const proc = spawn(
    process.execPath,
    [
      resolve("packages/server/dist/platform-main.js"),
      "--config",
      resolve("example/config.plugin-platform.yaml"),
      "--data-dir",
      dataDir,
      "--port",
      "0",
      "--admin-token",
      ADMIN_TOKEN,
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );

  const ready = await new Promise<ReadyEvent>((resolveReady, rejectReady) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const timer = setTimeout(() => {
      rejectReady(new Error(`platform-main timed out. stdout=${stdoutBuf} stderr=${stderrBuf}`));
    }, 15_000);

    proc.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      for (const line of stdoutBuf.split(/\r?\n/u)) {
        if (line.includes('"event":"platform_ready"')) {
          clearTimeout(timer);
          resolveReady(JSON.parse(line) as ReadyEvent);
          return;
        }
      }
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`platform-main exited early with code ${String(code)}. stderr=${stderrBuf}`));
    });
  });

  return { proc, ready };
}

test.describe("New Plugin Platform Bilingual Dashboard (Chromium E2E)", () => {
  let platformProc: ChildProcessWithoutNullStreams | undefined;
  let platformUrl = "";
  let runDataDir = "";

  test.beforeAll(async () => {
    runDataDir = join(TMP_DIR, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(runDataDir, { recursive: true });
    const started = await startStandalonePlatform(runDataDir);
    platformProc = started.proc;
    platformUrl = started.ready.url;
    expect(started.ready.schemaVersion).toBe("platform-v1");
    expect(started.ready.configLoaded).toBe(true);
    expect(started.ready.workspaces).toEqual(expect.arrayContaining(["payments-core", "docs-sandbox"]));
  });

  test.afterAll(async () => {
    if (platformProc && platformProc.exitCode === null) {
      const exited = new Promise<void>((r) => platformProc!.once("exit", () => r()));
      platformProc.kill();
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 3_000))]);
    }
    if (runDataDir) {
      rmSync(runDataDir, { recursive: true, force: true });
    }
  });

  test("renders zh-CN and en plugin platform Admin UI at narrow viewport with live config API & 405 skill guard", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 1. Load Chinese Admin UI from standalone platform server
    await page.goto(`${platformUrl}/admin?locale=zh-CN`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("body")).toContainText("AICodeReviewer 插件平台管理端");
    await expect(page.locator("body")).toContainText("@aicr/plugin-knowledge-llm-wiki");
    await expect(page.locator("body")).toContainText("@aicr/plugin-knowledge-codegraph");
    await expect(page.locator("body")).toContainText("系统不自动应用或提交代码");

    // 2. Switch to English Admin UI and verify parity
    await page.goto(`${platformUrl}/admin?locale=en`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("body")).toContainText("AICodeReviewer Plugin Platform Admin");
    await expect(page.locator("body")).toContainText("never auto-applies or commits skill changes");

    // 3. Exercise real Admin API endpoints directly from the browser page context
    const apiCheck = await page.evaluate(
      async ({ baseUrl, token }) => {
        const hdrs = {
          authorization: `Bearer ${token}`,
          "x-aicr-workspace": "payments-core",
          "content-type": "application/json",
        };
        const health = await (await fetch(`${baseUrl}/healthz`)).json();
        const effPay = await (await fetch(`${baseUrl}/api/admin/effective-config?workspace=payments-core`)).json();
        const effDocs = await (await fetch(`${baseUrl}/api/admin/effective-config?workspace=docs-sandbox`)).json();

        const prev = await (
          await fetch(`${baseUrl}/api/admin/config/preview`, {
            method: "POST",
            headers: hdrs,
            body: JSON.stringify({ payload: { rolloutPercent: 75 } }),
          })
        ).json();
        const pub = await (
          await fetch(`${baseUrl}/api/admin/config/publish`, {
            method: "POST",
            headers: hdrs,
            body: JSON.stringify({ candidateId: prev.candidateId, expectedGeneration: prev.expectedGeneration }),
          })
        ).json();
        const applyResp = await fetch(`${baseUrl}/api/admin/skills/optimizations/sug-1/apply`, {
          method: "POST",
          headers: hdrs,
          body: "{}",
        });
        return {
          health,
          effPay,
          effDocs,
          publishedGen: pub.generation,
          applyStatus: applyResp.status,
        };
      },
      { baseUrl: platformUrl, token: ADMIN_TOKEN },
    );

    expect(apiCheck.health.emptyDbBoot).toBe(true);
    expect(apiCheck.health.legacyImporterLoaded).toBe(false);
    expect(apiCheck.effPay.skills.model_routing_ratio).toBe(0.8);
    expect(apiCheck.effPay.sources["skills.model_routing_ratio"]).toBe("workspace");
    expect(apiCheck.effPay.sources["retention.plugin_uninstall_days"]).toBe("default");
    expect(apiCheck.effDocs.language).toBe("en");
    expect(apiCheck.effDocs.background_budget.model_cost_ratio).toBe(0.2);
    expect(apiCheck.publishedGen).toMatch(/^gen-\d+$/u);
    expect(apiCheck.applyStatus).toBe(405);
    expect(pageErrors).toEqual([]);
  });
});
