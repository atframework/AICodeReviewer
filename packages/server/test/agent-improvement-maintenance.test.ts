import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { contentHashOf, type AppConfig } from "@aicr/core";
import { closeStoreDb, createAgentOrchestrationStore, createReviewModelRequestStore, createStoreDb } from "@aicr/store";
import { describe, expect, it, vi } from "vitest";
import { createAgentOrchestrationRuntime } from "../src/agent-orchestration-runtime.js";

const pgUrl = process.env.AICR_PG_TEST_URL;

describe.each(["sqlite", "postgres"] as const)("idle knowledge exports (%s)", backend => {
  it.skipIf(backend === "postgres" && !pgUrl)("reclaims abandoned staging without opening or changing published versions", async () => {
    const parent = resolve("build/tmp/agent-improvement-maintenance");
    await mkdir(parent, { recursive: true });
    const scratch = await mkdtemp(join(parent, "fixture-"));
    const schema = `aicr_improvement_${randomUUID().replaceAll("-", "")}`;
    const db = backend === "sqlite" ? createStoreDb(join(scratch, "store.sqlite"))
      : await createStoreDb({ kind: "postgres", url: pgUrl!, schema });
    const namespace = "fixture";
    const queue = createAgentOrchestrationStore(db, namespace);
    const library = { edition: 2, cards: [], overflow: 0 };
    const knowledgeDir = join(scratch, "knowledge");
    const ownedId = contentHashOf(["fixture", "project"]);
    const otherId = contentHashOf(["other-namespace", "project"]);
    const unknownId = contentHashOf(["unregistered", "project"]);
    const linkedId = contentHashOf(["fixture", "linked"]);
    const ownedDir = join(knowledgeDir, ownedId);
    const externalDir = join(scratch, "external");
    const abandonedBytes = 1024 * 1024;
    const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
    async function stage(directory: string, name = ".export-old123", expires = true, bytes = 5) {
      const folder = join(directory, name);
      await mkdir(folder, { recursive: true });
      const file = join(folder, "INDEX.md");
      await writeFile(file, Buffer.alloc(bytes, "x"));
      if (expires) await utimes(folder, oldTime, oldTime);
      return file;
    }
    let runtime: ReturnType<typeof createAgentOrchestrationRuntime> | undefined;
    try {
      await queue.restoreImprovementLibrary(ownedId, library);
      await queue.restoreImprovementLibrary("../external", library);
      await queue.restoreImprovementLibrary(linkedId, library);
      await createAgentOrchestrationStore(db, "other-namespace").restoreImprovementLibrary(otherId, library);
      const abandoned = await stage(ownedDir, ".export-old123", true, abandonedBytes);
      const currentStage = await stage(ownedDir, ".export-new123", false);
      const published = await stage(ownedDir, "0000000002");
      const priorEdition = await stage(ownedDir, "0000000001");
      const unknown = await stage(join(knowledgeDir, unknownId));
      const otherDeployment = await stage(join(knowledgeDir, otherId));
      const linked = await stage(externalDir);
      const similarlyNamedFile = join(ownedDir, ".export-file12");
      await writeFile(similarlyNamedFile, "operator file");
      await utimes(similarlyNamedFile, oldTime, oldTime);
      await symlink(externalDir, join(knowledgeDir, linkedId), "junction");
      expect((await stat(abandoned)).size).toBe(abandonedBytes);
      const model = vi.fn(() => { throw new Error("No model call is necessary for cleanup."); });
      const onError = vi.fn();
      const config = { agent: { improvement_loop: { model_chain: "fixture", knowledge_dir: "knowledge" } } } as AppConfig;
      runtime = createAgentOrchestrationRuntime({
        queue, ledger: createReviewModelRequestStore(db, namespace), scratchRoot: scratch,
        config: { admission: async () => ({ config }) } as Parameters<typeof createAgentOrchestrationRuntime>[0]["config"],
        source: async () => "unavailable_source",
        policy: () => undefined,
        model,
        modelPolicy: () => { throw new Error("No review task is expected."); },
        prompts: async () => { throw new Error("No review prompt is expected."); },
        sandbox: () => { throw new Error("No review task is expected."); },
        improvement: { baseDir: scratch, namespace, maintainExports: true, prompt: async () => "", model },
        onError,
      });
      await vi.waitFor(async () => {
        expect(onError).toHaveBeenCalledTimes(1);
        await expect(stat(abandoned)).rejects.toMatchObject({ code: "ENOENT" });
      }, { timeout: 5_000 });
      for (const file of [currentStage, published, priorEdition, unknown, otherDeployment, linked]) {
        expect(await readFile(file, "utf8")).toBe("xxxxx");
      }
      expect(await readFile(similarlyNamedFile, "utf8")).toBe("operator file");
      expect(await queue.readImprovementLibrary(ownedId)).toEqual(library);
      expect(model).not.toHaveBeenCalled();
    } finally {
      await runtime?.close();
      if (db.kind === "postgres") await db.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await closeStoreDb(db);
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
