import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createLegacyArchive } from "@aicr/runtime/migration";

import { runCli } from "../src/app.js";

const TMP_ROOT = resolve("build/tmp/c04-cli");

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write(t: string) { stdout += t; } },
      stderr: { write(t: string) { stderr += t; } },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe("C04 — Plugin Platform CLI Commands", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = join(TMP_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("prints help and validates all real eval fixtures with --validate-only", async () => {
    const h = captureIo();
    expect(await runCli(["help"], h.io)).toBe(0);
    expect(h.getStdout()).toContain("AICodeReviewer CLI (Plugin Platform)");

    const ev = captureIo();
    expect(await runCli(["eval", "--validate-only", "--json"], ev.io)).toBe(0);
    const parsed = JSON.parse(ev.getStdout()) as { valid: boolean; fixtureCount: number };
    expect(parsed.valid).toBe(true);
    expect(parsed.fixtureCount).toBeGreaterThanOrEqual(7);
  });

  it("validates plugin-platform config, templates, doctor diagnostics, schema migrate, session, and offline import-legacy", async () => {
    const lintCfg = captureIo();
    expect(await runCli(["lint", "--config", "example/config.plugin-platform.yaml", "--json"], lintCfg.io)).toBe(0);
    expect(JSON.parse(lintCfg.getStdout())).toMatchObject({ ok: true, schemaVersion: "1.0.0" });

    const tplPath = join(tmpDir, "summary.md");
    writeFileSync(tplPath, "Repo {{ repo }} @ {{ revision }}: {{ summary }}", "utf8");
    const lintTpl = captureIo();
    expect(await runCli(["lint", "--template", tplPath, "--json"], lintTpl.io)).toBe(0);
    expect(JSON.parse(lintTpl.getStdout())).toMatchObject({ ok: true });

    const doc = captureIo();
    expect(await runCli(["doctor", "--config", "example/config.plugin-platform.yaml"], doc.io)).toBe(0);
    expect(JSON.parse(doc.getStdout())).toMatchObject({ schemaVersion: "platform-v1", configOk: true });

    const dataDir = join(tmpDir, "data");
    const chkFail = captureIo();
    expect(await runCli(["migrate", "--check", "--data-dir", dataDir], chkFail.io)).toBe(1);

    const applyMig = captureIo();
    expect(await runCli(["migrate", "--apply", "--data-dir", dataDir, "--json"], applyMig.io)).toBe(0);
    expect(JSON.parse(applyMig.getStdout())).toMatchObject({ ok: true, schemaVersion: "platform-v1" });

    const chkOk = captureIo();
    expect(await runCli(["migrate", "--check", "--data-dir", dataDir], chkOk.io)).toBe(0);

    const mem = captureIo();
    expect(await runCli(["memory", "--data-dir", dataDir, "--workspace", "payments"], mem.io)).toBe(0);
    expect(JSON.parse(mem.getStdout())).toMatchObject({ workspace: "payments", count: 0 });

    const sessFile = join(tmpDir, "session.jsonl");
    writeFileSync(sessFile, '{"type":"session","id":"s1"}\n{"type":"message","role":"assistant"}\n', "utf8");
    const sess = captureIo();
    expect(await runCli(["session", "--session-file", sessFile], sess.io)).toBe(0);
    expect(JSON.parse(sess.getStdout())).toMatchObject({ entryCount: 2 });

    // Offline import-legacy preview & apply
    const archiveDir = join(tmpDir, "legacy-archive");
    await createLegacyArchive(
      {
        archiveId: "arch-c04",
        legacySchemaVersion: "0.7.0",
        cutoverWatermark: "wm-1",
        legacyConfigText: "version: 1\n",
        knowledgeEntries: [
          {
            sourceId: "k1",
            version: "1",
            legacyWorkspaceId: "payments",
            title: "Auth rule",
            content: "Verify token",
            sourceRepo: "org/payments",
            sourceRevision: "abc123",
            sourcePath: "src/auth.ts",
          },
        ],
        reviewHistoryEntries: [
          {
            sourceId: "r1",
            version: "1",
            legacyWorkspaceId: "payments",
            repoRef: "org/payments",
            revision: "abc123",
            summary: "Clean",
            findingsCount: 0,
            createdAtMs: Date.now(),
          },
        ],
        deliveryReceipts: [],
      },
      archiveDir,
    );

    const prev = captureIo();
    expect(await runCli(["import-legacy", "--archive", archiveDir, "--workspace", "payments", "--preview"], prev.io)).toBe(0);
    const prevJson = JSON.parse(prev.getStdout()) as { mode: string; acceptedKnowledge: unknown[]; acceptedHistory: unknown[] };
    expect(prevJson.mode).toBe("preview");
    expect(prevJson.acceptedKnowledge).toHaveLength(1);
    expect(prevJson.acceptedHistory).toHaveLength(1);

    const app = captureIo();
    expect(await runCli(["import-legacy", "--archive", archiveDir, "--workspace", "payments", "--apply"], app.io)).toBe(0);
    const appJson = JSON.parse(app.getStdout()) as { mode: string; importedKnowledgeCount: number; importedHistoryCount: number };
    expect(appJson.mode).toBe("applied");
    expect(appJson.importedKnowledgeCount).toBe(1);
    expect(appJson.importedHistoryCount).toBe(1);
  });
});
