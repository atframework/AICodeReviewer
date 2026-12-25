import { createSdkError, digestStructured, ErrorCode } from "@aicr/plugin-sdk";

export const P4_CHANGELIST = /^[1-9]\d{0,9}$/u;
const PINNED_SHELF = /^@=([1-9]\d{0,9})~([a-f0-9]{64})~([a-f0-9]{64})$/u;

export interface ShelfPin {
  readonly change: string;
  readonly inventoryDigest: string;
  readonly patchDigest: string;
}

export function shelfPin(revision: string): ShelfPin | undefined {
  if (!revision.startsWith("@=")) return undefined;
  const match = PINNED_SHELF.exec(revision);
  if (!match) throw createSdkError(ErrorCode.InvalidContract, "errors.vcs_p4_shelf_pin_required");
  return { change: match[1]!, inventoryDigest: match[2]!, patchDigest: match[3]! };
}

export function fixedShelfRevision(change: string, inventoryDigest: string, patchDigest: string): string {
  return `@=${change}~${inventoryDigest}~${patchDigest}`;
}

export interface ShelfFile {
  readonly depot: string;
  readonly action: string;
  readonly type: string;
  readonly revision: string;
  readonly digest?: string;
  readonly size?: number;
}

export function isP4Deleted(action: string): boolean {
  return action === "delete" || action === "move/delete";
}

export function readShelfInventory(output: string, change: string, include: (depot: string) => boolean) {
  try {
    const lines = output.trim().split(/\r?\n/u);
    const record = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry?.["change"] === change && entry["status"] === "pending" && Object.hasOwn(entry, "shelved"));
    if (!record) throw new Error("missing_shelf");
    const files: ShelfFile[] = [];
    const seen = new Set<string>();
    for (const [key, value] of Object.entries(record)) {
      const index = /^depotFile(\d+)$/u.exec(key)?.[1];
      if (index === undefined || typeof value !== "string" || !include(value)) continue;
      const action = record[`action${index}`];
      const type = record[`type${index}`];
      const revision = record[`rev${index}`];
      const digest = record[`digest${index}`];
      const size = record[`fileSize${index}`];
      if (seen.has(value) || typeof action !== "string" || typeof type !== "string" || typeof revision !== "string") {
        throw new Error("invalid_shelf_file");
      }
      seen.add(value);
      const file = { depot: value, action, type, revision };
      if (isP4Deleted(action)) files.push(file);
      else {
        if (typeof digest !== "string" || !/^[a-f0-9]{32}$/iu.test(digest) || typeof size !== "string" ||
            !/^\d+$/u.test(size) || !Number.isSafeInteger(Number(size))) throw new Error("missing_shelf_checksum");
        files.push({ ...file, digest: digest.toLowerCase(), size: Number(size) });
      }
    }
    if (!files.length) throw new Error("empty_shelf_view");
    files.sort((a, b) => a.depot < b.depot ? -1 : a.depot > b.depot ? 1 : 0);
    return { files, digest: digestStructured(files) };
  } catch (cause) {
    throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_shelf_inventory_unavailable", { cause });
  }
}
