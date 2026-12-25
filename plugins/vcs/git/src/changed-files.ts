import type { ChangedFileEntry } from "@aicr/plugin-sdk/contracts/source";

/** Parse Git's NUL-delimited raw records followed by its numstat records. */
export function parseGitChangedFiles(output: Buffer): readonly ChangedFileEntry[] {
  const fields = output.toString("utf8").split("\0");
  const changes: Omit<ChangedFileEntry, "binary">[] = [];
  let index = 0;
  while (fields[index]?.startsWith(":")) {
    const header = fields[index++]!;
    const status = header.charAt(header.lastIndexOf(" ") + 1);
    const firstPath = fields[index++];
    if (!firstPath) break;
    if (status === "R" || status === "C") {
      const path = fields[index++];
      if (!path) break;
      changes.push({ path, oldPath: firstPath, status: status === "R" ? "renamed" : "copied" });
    } else {
      changes.push({ path: firstPath, status: status === "A" ? "added" : status === "D" ? "deleted" : "modified" });
    }
  }
  const binary = new Set<string>();
  while (fields[index]) {
    const row = fields[index++]!;
    const separator = row.indexOf("\t", row.indexOf("\t") + 1);
    if (separator < 0) break;
    // Renames put a NUL after the two counters, then give each path separately.
    let path = row.slice(separator + 1);
    if (!path) {
      path = fields[index + 1] ?? "";
      index += 2;
    }
    if (path && row.startsWith("-\t-\t")) binary.add(path);
  }
  return changes.map((change) => ({ ...change, binary: binary.has(change.path) }));
}
