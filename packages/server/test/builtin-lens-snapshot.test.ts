import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { createBuiltinLensSnapshot } from "../src/builtin-lens-snapshot.js";

it("only copies changed text source from the fetched Git tree within the projection limits", async () => {
  const tmp = resolve("build/tmp");
  await mkdir(tmp, { recursive: true });
  const run = await mkdtemp(join(tmp, "lens-copy-"));
  const source = join(run, "checkout");
  const output = join(run, "snapshot");
  const outside = join(run, "outside");
  const files = ["fixed.ts", "unchanged.ts", "oversized.ts", "binary.ts", ".hidden.ts", "settings.json", "link/private.ts"];
  try {
    await mkdir(source);
    await mkdir(outside);
    await writeFile(join(outside, "private.ts"), "outside marker");
    await symlink(outside, join(source, "link"), "junction");
    await Promise.all(files.slice(0, -1).map(path => writeFile(join(source, path),
      path === "oversized.ts" ? Buffer.alloc(128 * 1024 + 1, 65) : path === "binary.ts" ? Buffer.from([65, 0, 66]) : path)));
    await writeFile(join(source, "unfetched.ts"), "unfetched marker");
    const revision = "a".repeat(40);
    const snapshot = await createBuiltinLensSnapshot({ workspaceId: "fixture", rootDir: source, fetchedFiles: files },
      [...files.filter(path => path !== "unchanged.ts"), "unfetched.ts"], revision, output);
    expect(snapshot).toEqual({ root: output, revision, paths: ["fixed.ts"] });
    expect(await readFile(join(output, "fixed.ts"), "utf8")).toBe("fixed.ts");
    expect(await readFile(join(outside, "private.ts"), "utf8")).toBe("outside marker");
  } finally {
    await rm(run, { recursive: true, force: true });
  }
});
