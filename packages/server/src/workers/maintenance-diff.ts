import { createHash } from "node:crypto";

import { createSdkError, digestStructured, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { KnowledgeObligation } from "@aicr/plugin-sdk/contracts/knowledge";
import { readDiff, sourceLines, type RevisionSource } from "@aicr/plugin-sdk/contracts/source";
import type { ReviewRunRecord } from "@aicr/review";

export interface EvidencePart {
  readonly digest: string;
  readonly start: number;
  readonly end: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly hunk?: string;
  readonly paths: readonly string[];
}

export interface EvidenceManifest {
  readonly digest: string;
  readonly bytes: number;
  readonly parts: readonly EvidencePart[];
  readonly uncovered: readonly string[];
  readonly binaryPaths?: readonly string[];
}

/** Decode quoted Git names (core.quotePath=false still quotes tabs and newlines). */
function gitName(name: string): string {
  if (!name.startsWith('"')) return name;
  return name.slice(1, -1).replace(/\\([0-7]{3}|.)/gu, (_, char: string) => {
    if (char.length === 3) return String.fromCharCode(Number.parseInt(char, 8));
    return ({ a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" } as Record<string, string>)[char] ?? char;
  });
}

function gitHeader(line: string, paths: ReadonlySet<string>) {
  const value = line.slice("diff --git ".length);
  // Spaces are not quoted by Git. Resolve possible separators against the
  // pinned path manifest, including both sides of a rename.
  const matches: string[][] = [];
  for (const match of value.matchAll(/ (?="?b\/)/gu)) {
    const before = gitName(value.slice(0, match.index)).slice(2);
    const after = gitName(value.slice(match.index + 1)).slice(2);
    if (paths.has(before) && paths.has(after)) matches.push(before === after ? [before] : [before, after]);
  }
  return matches.length === 1 ? matches[0]! : [];
}

export function diffReader(input: {
  readonly source: RevisionSource;
  readonly readBody: (id: string) => Buffer | undefined;
}, run: Pick<ReviewRunRecord, "revisions">, changedPaths: readonly string[], blockBytes: number) {
  const revisions = run.revisions;
  const base = revisions.diffBaseRevision ?? revisions.baseRevision;
  const allowed = new Set(changedPaths);
  const read = (call: Call) => readDiff(input.source, {
    repo: revisions.repositoryId, ...(revisions.repositoryPath ? { repositoryPath: revisions.repositoryPath } : {}),
    ...(base ? { base } : {}), head: revisions.headRevision, limit: { currency: "USD" },
  }, call, input.readBody);

  async function* parts(call: Call, binary?: Set<string>) {
    let startLine = 1;
    let offset = 0;
    let line = 1;
    let lastLine = 0;
    let current: readonly string[] = [];
    let hunk: string | undefined;
    let startHunk: string | undefined;
    let raw: Buffer[] = [];
    let size = 0;
    const visible = new Set<string>();
    const flush = () => {
      const buffer = Buffer.concat(raw, size);
      const part: EvidencePart = { start: offset, end: offset + size, startLine, endLine: lastLine,
        ...(startHunk ? { hunk: startHunk } : {}),
        paths: [...visible], digest: createHash("sha256").update(buffer).digest("hex") };
      offset += size;
      raw = [];
      visible.clear();
      size = 0;
      return { part, buffer };
    };
    // Leave space for the file header beside the first piece of an oversized
    // line. A header-only call would spend a model turn without source text.
    for await (const { bytes, lineStart } of sourceLines(read(call), Math.max(4, Math.floor(blockBytes / 2)))) {
      call.signal.throwIfAborted();
      const header = lineStart && [100, 73, 45, 64, 66, 67, 71].includes(bytes[0]!) ? bytes.toString().replace(/\r?\n$/u, "") : "";
      const next = revisions.kind === "git" && header.startsWith("diff --git ") ? gitHeader(header, allowed)
        : revisions.kind === "svn" && header.startsWith("Index: ") ? [header.slice(7)]
          : revisions.kind === "p4" && header.startsWith("--- a/") ? [header.slice(6)] : undefined;
      const hunkHeader = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/u.exec(header)?.[0];
      if (size && (size + bytes.byteLength > blockBytes ||
          ((next || hunkHeader) && size >= blockBytes / 2))) yield flush();
      if (next) {
        current = next.filter((path) => allowed.has(path));
        hunk = undefined;
      }
      if (binary && (bytes.includes(0) || /^Binary files .+ differ$|^GIT binary patch$|^Cannot display: file marked as a binary type/u.test(header))) {
        for (const path of current) binary.add(path);
      }
      if (hunkHeader) hunk = hunkHeader;
      if (!size) {
        startLine = line;
        startHunk = hunk;
      }
      for (const path of current) visible.add(path);
      raw.push(bytes);
      size += bytes.length;
      lastLine = line;
      if (bytes.at(-1) === 10) line++;
    }
    if (size) yield flush();
  }

  async function inspect(call: Call): Promise<EvidenceManifest> {
    const manifest: EvidencePart[] = [];
    const uncovered = new Set(changedPaths);
    const binary = new Set<string>();
    let bytes = 0;
    const hash = createHash("sha256");
    for await (const entry of parts(call, binary)) {
      hash.update(entry.buffer);
      manifest.push(entry.part);
      bytes += entry.buffer.length;
      for (const path of entry.part.paths) uncovered.delete(path);
    }
    // Headers prove that a binary changed, not which contents changed.
    for (const path of binary) uncovered.add(path);
    return { digest: hash.digest("hex"), parts: manifest, bytes, uncovered: [...uncovered],
      ...(binary.size ? { binaryPaths: [...binary] } : {}) };
  }

  return { inspect, parts };
}

export function obligationsFor(manifest: EvidenceManifest, paths: readonly string[], scope: string, revision: string) {
  if (manifest.uncovered.length || manifest.parts.some((part) => !part.paths.length)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.knowledge_coverage_incomplete");
  }
  const obligations: KnowledgeObligation[] = [];
  const batches = manifest.parts.map((part) => {
    // Keep receipt identity for small, complete v1.2.0 inputs. Larger inputs
    // carry explicit ranges so each evidence citation belongs to one request.
    const single = manifest.parts.length === 1;
    const current = single ? [...new Set(paths)] : part.paths;
    return current.map((path) => {
      const range = { start: part.start, end: part.end, unit: "bytes" as const };
      const obligation = {
        id: "changed-" + (obligations.length + 1),
        question: "What project knowledge does the pinned change to " + path + " confirm, invalidate or introduce?",
        sourceRefs: [{
          id: digestStructured(single ? [part.digest, path] : [part.digest, path, range]),
          kind: "inline", digest: part.digest, byteLength: part.end - part.start, mediaType: "text/x-diff; charset=utf-8",
          scope, revision, path, ...(single ? {} : { range }),
        }],
        relationType: "project_rule",
      };
      obligations.push(obligation);
      return obligation;
    });
  });
  return { obligations, batches };
}
