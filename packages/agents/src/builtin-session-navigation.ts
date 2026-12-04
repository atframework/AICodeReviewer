import { basename } from "node:path";

import { isBuiltinSessionCheckpoint, type BuiltinSessionCheckpoint } from "./builtin-protocol.js";

/** Pi owns entry traversal and construction of a new session identity. */
export async function forkBuiltinPiSession(sourceFile: string, sessionDir: string, cwd: string, leafId: string): Promise<BuiltinSessionCheckpoint> {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const source = SessionManager.open(sourceFile, sessionDir, cwd);
  if (!source.getEntry(leafId)) throw new Error("The requested Pi session leaf is outside the committed tree.");
  const path = source.createBranchedSession(leafId);
  const result = { file: path && basename(path), leafId };
  if (!isBuiltinSessionCheckpoint(result)) throw new Error("Pi did not create a portable session fork.");
  return result;
}
