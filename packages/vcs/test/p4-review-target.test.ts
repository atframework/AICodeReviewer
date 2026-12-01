import { describe, expect, it } from "vitest";

import { P4VcsAdapter } from "../src/p4.js";

function fixedTargetFixture(binaryType = "binary+l") {
  const calls: string[][] = [];
  const invalidUtf8 = Buffer.from([0xff, 0xfe, 0x41]).toString("utf8");
  const adapter = new P4VcsAdapter({
    repositoryDir: process.cwd(), port: "127.0.0.1:1666", user: "alice", depot: "//depot/...",
    p4: async args => {
      calls.push([...args]);
      if (args.includes("info")) return { stdout: JSON.stringify({ serverAddress: "127.0.0.1:1666", serverID: "server-one" }), stderr: "" };
      if (args.includes("changes")) return { stdout: JSON.stringify({ change: "7" }), stderr: "" };
      if (args.includes("describe")) {
        const deleted = args.at(-1) === "8";
        return { stdout: JSON.stringify({
          change: deleted ? "8" : "7", status: "submitted",
          depotFile0: "//depot/main/assets/raw.bin", action0: deleted ? "delete" : "add", rev0: deleted ? "2" : "1", type0: binaryType,
          depotFile1: "//depot/main/readme.txt", action1: deleted ? "delete" : "add", rev1: deleted ? "2" : "1", type1: "text",
        }), stderr: "" };
      }
      if (args.includes("print")) {
          return { stdout: args.at(-1)?.includes("raw.bin") ? invalidUtf8 : "plain text\n", stderr: "" };
      }
      throw new Error(`Unexpected P4 command: ${args.join(" ")}`);
    },
  });
  return { adapter, calls };
}

describe("fixed P4 review targets", () => {
  it("accepts a wildcard depot binding and a descendant scope but rejects siblings", async () => {
    const { adapter, calls } = fixedTargetFixture();
    const target = await adapter.resolveFixedReviewTarget({ kind: "branch", depotScope: "//depot/main/..." });
    expect(target).toMatchObject({ depotScope: "//depot/main/...", head: "7", files: [
      { path: "main/assets/raw.bin", binary: true },
      { path: "main/readme.txt", binary: false },
    ] });
    const count = calls.length;
    await expect(adapter.resolveFixedReviewTarget({ kind: "branch", depotScope: "//other/main/..." }))
      .rejects.toMatchObject({ code: "invalid_target" });
    expect(calls).toHaveLength(count);
  });

  it.each(["binary+l", "xbinary", "ubinary", "uxbinary", "tempobj", "ctempobj", "xtempobj", "apple", "resource"])(
    "keeps non-UTF8 %s additions and deletions hunkless without printing them", async (binaryType) => {
    const { adapter, calls } = fixedTargetFixture(binaryType);
    const added = await adapter.resolveFixedReviewTarget({ kind: "changelist", number: "7" });
    const deleted = await adapter.resolveFixedReviewTarget({ kind: "changelist", number: "8" });
    const addedDiff = await adapter.diffFixedReviewTarget(added);
    const deletedDiff = await adapter.diffFixedReviewTarget(deleted);
    expect(addedDiff.files).toHaveLength(2);
    expect(deletedDiff.files).toHaveLength(2);
    for (const [diff, status] of [[addedDiff, "added"], [deletedDiff, "deleted"]] as const) {
      const binary = diff.files.find(file => (file.newPath ?? file.oldPath)?.endsWith("raw.bin"));
      const text = diff.files.find(file => (file.newPath ?? file.oldPath)?.endsWith("readme.txt"));
      expect(binary).toMatchObject({ status, hunks: [] });
      expect(text).toMatchObject({ status });
      expect(text?.hunks.length).toBeGreaterThan(0);
    }
    const prints = calls.filter(args => args.includes("print"));
    expect(prints).toHaveLength(2);
    expect(prints.every(args => args.at(-1)?.includes("readme.txt"))).toBe(true);
  });
});
