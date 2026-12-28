import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
    const manifest = await createLegacyArchive(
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
          { sourceId: "k1", version: "1", legacyWorkspaceId: "payments", title: "Repeat", content: "Duplicate" },
          { sourceId: "k2", version: "1", legacyWorkspaceId: "payments", title: "Uncited", content: "Pending" },
          { sourceId: "k3", version: "1", legacyWorkspaceId: "__proto__", title: "Unmapped", content: "Rejected" },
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

    const importDir = join(tmpDir, "offline");
    const cmd = ["import-legacy", "--data-dir", importDir, "--workspace", "payments"];
    const manifestPath = join(archiveDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      ...manifest, files: manifest.files.filter((file) => file.relativePath !== "knowledge.json"),
    }));
    const invalid = captureIo();
    expect(await runCli([...cmd, "--archive", archiveDir, "--apply"], invalid.io)).toBe(1);
    expect(invalid.getStderr()).toContain("missing_digest: knowledge.json");
    expect(existsSync(importDir)).toBe(false);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const prev = captureIo();
    expect(await runCli([...cmd, "--archive", archiveDir, "--preview"], prev.io)).toBe(0);
    expect(existsSync(importDir)).toBe(false);
    const prevJson = JSON.parse(prev.getStdout()) as { mode: string; acceptedKnowledge: unknown[]; acceptedHistory: unknown[] };
    expect(prevJson.mode).toBe("preview");
    expect(prevJson.acceptedKnowledge).toHaveLength(2);
    expect(prevJson.acceptedHistory).toHaveLength(1);

    const app = captureIo();
    expect(await runCli([...cmd, "--archive", archiveDir, "--apply"], app.io)).toBe(0);
    expect(JSON.parse(app.getStdout())).toMatchObject({
      mode: "applied", importedKnowledgeCount: 2, importedHistoryCount: 1, skippedDuplicateCount: 1, rejectedCount: 1,
    });

    const rerun = captureIo();
    expect(await runCli([...cmd, "--archive", archiveDir, "--apply"], rerun.io)).toBe(0);
    expect(JSON.parse(rerun.getStdout())).toMatchObject({
      mode: "applied", importedKnowledgeCount: 0, importedHistoryCount: 0, skippedDuplicateCount: 4,
    });
    const again = captureIo();
    expect(await runCli([...cmd, "--archive", archiveDir, "--preview"], again.io)).toBe(0);
    expect(JSON.parse(again.getStdout())).toMatchObject({ acceptedKnowledge: [], acceptedHistory: [] });

    rmSync(archiveDir, { recursive: true });
    const saved = captureIo();
    expect(await runCli([...cmd, "--list"], saved.io)).toBe(0);
    expect(JSON.parse(saved.getStdout())).toMatchObject({ mode: "list", entries: [
      { sourceId: "k1", content: "Verify token", verificationStatus: "verified" },
      { sourceId: "k2", verificationStatus: "pending_verification" },
      { sourceId: "r1", summary: "Clean", readOnlyHistory: true, canPublish: false, canReplay: false, canLearnKnowledge: false },
    ] });
    const other = captureIo();
    expect(await runCli(["import-legacy", "--data-dir", importDir, "--workspace", "other", "--list"], other.io)).toBe(0);
    expect(JSON.parse(other.getStdout())).toMatchObject({ entries: [] });
  });
});
