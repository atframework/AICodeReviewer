import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { contentHashOf, scrubText } from "@aicr/core";
import { z } from "zod";
import { readRange } from "./builtin-long-task-execution.js";

const idSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const entrySchema = z.strictObject({
  id: idSchema,
  revision: z.string().min(1).max(256),
  expires: z.int().positive(),
  hints: z.array(z.string().max(64)).max(64),
  citations: z.array(readRange).min(1).max(8),
  sourceRunId: z.uuid(),
});
type Citation = z.infer<typeof readRange>;
const maxEntries = 256;
const maxHints = 3;
const hintLength = 384;
function words(text: string) {
  return [...new Set(text.toLowerCase().match(/[\p{L}\p{N}_-]{2,64}/gu) ?? [])].slice(0, 64);
}
function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
function isFileContended(error: unknown) {
  return error instanceof Error && "code" in error && (error.code === "EEXIST" || error.code === "EPERM" || error.code === "EBUSY");
}

async function publishImmutable(path: string, value: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, value, { flag: "wx", mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        if (await readFile(path, "utf8") === value) return;
        throw new Error("Memory entry ID already holds different content.");
      } catch (error) {
        if (!isMissing(error) && !isFileContended(error)) throw error;
      }
      try {
        await rename(temporary, path);
        return;
      } catch (error) {
        // Windows can briefly deny a concurrent publish or a replacement.
        if (!isFileContended(error) || attempt >= 4) throw error;
        await delay(10 * (attempt + 1));
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
async function hasTombstone(path: string) {
  try { await readFile(path + ".revoked"); return true; }
  catch (error) { if (isMissing(error)) return false; throw error; }
}

/** One index document and one immutable Markdown body per version. */
export function createAgentFileMemory(root: string) {
  const directory = (scope: string) => join(root, contentHashOf(scope));
  async function list(scope: string) {
    const folder = directory(scope);
    const entries = await readdir(folder).catch(error => { if (isMissing(error)) return []; throw error; });
    const revoked = new Set(entries.filter(name => name.endsWith(".revoked")).map(name => name.slice(0, -8)));
    const index = entries.filter(name => /^[a-f0-9]{64}\.json$/u.test(name));
    const parsed = await Promise.all(index.map(async name => {
      try {
        const raw: unknown = JSON.parse(await readFile(join(folder, name), "utf8"));
        const entry = entrySchema.safeParse(raw);
        if (entry.success && entry.data.id + ".json" === name && !revoked.has(entry.data.id)) return entry.data;
      } catch (error) {
        if (!(error instanceof SyntaxError) && !isMissing(error)) throw error;
      }
      return undefined;
    }));
    return parsed.flatMap(entry => entry ? [entry] : []);
  }
  return {
    async remember(input: { scope: string; revision: string; sourceRunId: string; subject: string;
      conclusion: string; citations: readonly Citation[]; expires: number }) {
      const folder = directory(input.scope);
      const scrubbed = scrubText(input.conclusion);
      const sanitized = scrubbed.text.replace(/\s+/gu, " ").trim().slice(0, hintLength);
      if (!sanitized || scrubbed.text !== input.conclusion || /\x60{3}|https?:\/\//u.test(sanitized)) return;
      if (input.citations.some(citation => scrubText(citation.path).text !== citation.path)) return;
      const hints = words(scrubText([input.subject, ...input.citations.map(citation => citation.path)].join(" ")).text);
      const id = contentHashOf([input.sourceRunId, input.revision, input.citations, sanitized, hints, input.expires]);
      const entry = entrySchema.parse({ id, revision: input.revision, sourceRunId: input.sourceRunId,
        citations: input.citations, expires: input.expires, hints });
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const target = join(folder, id);
      if (await hasTombstone(target)) return;
      await publishImmutable(target + ".md", sanitized);
      await publishImmutable(target + ".json", JSON.stringify(entry));
      if (await hasTombstone(target)) {
        await rm(target + ".json", { force: true });
        await rm(target + ".md", { force: true });
      }
    },
    async search(scope: string, revision: string, text: string) {
      const query = new Set(words(text));
      const folder = directory(scope);
      const entries = (await list(scope)).filter(entry => entry.revision === revision && entry.expires > Date.now());
      const matching = entries.map(entry => ({ entry, score: entry.hints.filter(hint => query.has(hint)).length }))
        .filter(item => item.score > 0).sort((a, b) => b.score - a.score || b.entry.expires - a.entry.expires || a.entry.id.localeCompare(b.entry.id))
        .slice(0, maxHints);
      const hints = [];
      for (const { entry } of matching) {
        const target = join(folder, entry.id);
        const body = await readFile(target + ".md", "utf8").catch(error => {
          if (isMissing(error)) return undefined;
          throw error;
        });
        if (body && !await hasTombstone(target)) hints.push({ id: entry.id, source_run_id: entry.sourceRunId,
          citations: entry.citations, hint: body.slice(0, hintLength) });
      }
      return hints;
    },
    async revoke(scope: string, entryId: string) {
      const id = idSchema.parse(entryId);
      const folder = directory(scope);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await publishImmutable(join(folder, id + ".revoked"), "revoked");
      await rm(join(folder, id + ".json"), { force: true });
      await rm(join(folder, id + ".md"), { force: true });
    },
    async prune(scope: string) {
      const entries = (await list(scope)).sort((a, b) => b.expires - a.expires || a.id.localeCompare(b.id));
      for (const [index, entry] of entries.entries()) {
        if (index < maxEntries && entry.expires > Date.now()) continue;
        await rm(join(directory(scope), entry.id + ".json"), { force: true });
        await rm(join(directory(scope), entry.id + ".md"), { force: true });
      }
    },
  };
}
