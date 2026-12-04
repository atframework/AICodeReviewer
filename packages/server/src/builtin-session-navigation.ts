import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { forkBuiltinPiSession, type BuiltinSessionCheckpoint } from "@aicr/agents";
import { contentHashOf } from "@aicr/core";

import { readBuiltinSessionFile, writeBuiltinSessionFile } from "./builtin-session-files.js";

export interface BuiltinSessionScope {
  readonly workspaceId: string;
  readonly repoRef: string;
  readonly revision: string;
}

export async function listBuiltinSessionEntries(directory: string, checkpoint: BuiltinSessionCheckpoint) {
  const transcript = await readBuiltinSessionFile(directory, checkpoint);
  if (transcript === undefined) throw new Error("The Pi session exceeds the inspection limit.");
  return transcript.trimEnd().split("\n").slice(1).map(line => {
    const entry = JSON.parse(line) as { readonly id: string; readonly parentId: string | null; readonly type: string };
    return { entryId: entry.id, parentEntryId: entry.parentId, type: entry.type, current: entry.id === checkpoint.leafId };
  });
}

export async function prepareBuiltinSessionFork(options: {
  readonly sourceDir: string;
  readonly checkpoint: BuiltinSessionCheckpoint;
  readonly leafId: string;
  readonly targetDirectory: string;
  readonly targetCwd: string;
  readonly authorize: () => Promise<void>;
  readonly scope?: BuiltinSessionScope;
}): Promise<BuiltinSessionCheckpoint> {
  const { sourceDir, targetDirectory, targetCwd, checkpoint, authorize } = options;
  await authorize();
  const transcript = await readBuiltinSessionFile(sourceDir, checkpoint);
  if (transcript === undefined) throw new Error("The Pi session exceeds the fork limit.");
  const previousScope = (JSON.parse(transcript.slice(0, transcript.indexOf("\n"))) as { aicr_scope?: unknown }).aicr_scope;
  if (previousScope !== undefined && (!options.scope || contentHashOf(previousScope) !== contentHashOf(options.scope))) {
    throw new Error("The Pi session belongs to a different review source or workspace.");
  }
  await mkdir(targetDirectory, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(targetDirectory, ".fork-"));
  try {
    const source = join(staging, "source");
    const result = join(staging, "result");
    await mkdir(result, { mode: 0o700 });
    await writeBuiltinSessionFile(source, checkpoint, transcript);
    const fork = await forkBuiltinPiSession(join(source, checkpoint.file), result, targetCwd, options.leafId);
    const forked = await readBuiltinSessionFile(result, fork);
    if (forked === undefined) throw new Error("The fork exceeds the saved session limit.");
    const [headerLine, ...entries] = forked.trimEnd().split("\n");
    const header = JSON.parse(headerLine!) as Record<string, unknown>;
    // Pi records the parent filename. A scratch path is meaningless to a later host.
    delete header.parentSession;
    if (options.scope) header.aicr_scope = options.scope;
    await authorize();
    await writeBuiltinSessionFile(targetDirectory, fork, `${[JSON.stringify(header), ...entries].join("\n")}\n`);
    return fork;
  } finally { await rm(staging, { recursive: true, force: true }); }
}
