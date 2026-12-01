import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBuiltinPiPackages } from "../src/builtin-pi-packages.js";
import type { BuiltinPiPackage } from "../src/builtin-protocol.js";

const id = "a".repeat(64);
const entry: BuiltinPiPackage = {
  id, name: "@fixture/review", version: "1.2.3",
  platform: `${process.platform}-${process.arch}-node${process.versions.modules}`,
  resources: { extensions: ["index.js"], skills: [] },
};

async function withPackage(action: (root: string, manifestRoot: string) => Promise<void>) {
  await mkdir("build/tmp", { recursive: true });
  const root = await mkdtemp(join(process.cwd(), "build/tmp/pi-resources-"));
  const manifestRoot = join(root, id, "node_modules", "@fixture", "review");
  try {
    await mkdir(join(manifestRoot, "skills", "review"), { recursive: true });
    await writeFile(join(manifestRoot, "package.json"), JSON.stringify({
      name: entry.name, version: entry.version, pi: { extensions: ["index.js", "other.js"], skills: ["skills"] },
    }));
    await writeFile(join(manifestRoot, "index.js"), "export default () => {};");
    await writeFile(join(manifestRoot, "other.js"), "export default () => {};");
    await writeFile(join(manifestRoot, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Temporary review fixture.\n---\n");
    await action(root, manifestRoot);
  } finally { await rm(root, { recursive: true, force: true }); }
}

describe("Pi package worker locks", () => {
  it("uses Pi resource filters so a private package and only its permitted resource appear", () => withPackage(async (root, manifest) => {
    const cwd = join(root, "agent");
    await mkdir(cwd);
    const all = await resolveBuiltinPiPackages([entry], cwd, root);
    expect(all.extensions).toEqual([join(manifest, "index.js")]);
    expect(all.skills).toEqual([]);
    expect(await resolveBuiltinPiPackages([], cwd, root)).toEqual({ extensions: [], skills: [], themes: [], prompts: [] });
  }));

  it("rejects escaped metadata paths and ABI-mismatched artifacts", () => withPackage(async (root, manifest) => {
    const cwd = join(root, "agent");
    await expect(resolveBuiltinPiPackages([{ ...entry, platform: "elsewhere" }], cwd, root)).rejects.toThrow(/lock/u);
    await writeFile(join(manifest, "package.json"), JSON.stringify({
      name: entry.name, version: entry.version, pi: { extensions: ["../../injected.js"] },
    }));
    await expect(resolveBuiltinPiPackages([entry], cwd, root)).rejects.toThrow(/outside/u);
  }));
});
