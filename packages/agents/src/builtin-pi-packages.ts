import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { DefaultPackageManager, SettingsManager, type PackageSource } from "@earendil-works/pi-coding-agent";
import type { BuiltinPiPackage } from "./builtin-protocol.js";

const kinds = ["extensions", "skills", "prompts", "themes"] as const;
const PACKAGE_ROOT = "/workspace/pi-packages";
type Resources = Record<typeof kinds[number], string[]>;

function within(base: string, target: string): boolean {
  const path = relative(base, target);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function safePattern(pattern: unknown): pattern is string {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > 256 || /[\\:]/u.test(pattern) ||
    [...pattern].some(character => character.charCodeAt(0) < 32)) return false;
  const path = pattern.replace(/^[!+-]/u, "");
  return !path.startsWith("/") && !path.split("/").includes("..");
}

/** Use Pi's own package resolver over sandbox-mounted immutable artifacts only. */
export async function resolveBuiltinPiPackages(packages: readonly BuiltinPiPackage[], agentDir: string,
  mountRoot = PACKAGE_ROOT): Promise<Resources> {
  const output: Resources = { extensions: [], skills: [], prompts: [], themes: [] };
  if (packages.length === 0) return output;
  if (packages.length > 12) throw new Error("Too many Pi packages in one review profile.");
  const roots: string[] = [];
  const sources: PackageSource[] = [];
  const platform = `${process.platform}-${process.arch}-node${process.versions.modules}`;
  const seen = new Set<string>();
  for (const entry of packages) {
    if (!/^[0-9a-f]{64}$/u.test(entry.id) || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(entry.name) ||
      entry.platform !== platform || seen.has(entry.name)) throw new Error("Invalid built-in package lock.");
    seen.add(entry.name);
    const artifact = join(mountRoot, entry.id);
    const source = await realpath(join(artifact, "node_modules", ...entry.name.split("/")));
    if (!within(await realpath(artifact), source)) throw new Error("Pi package root escapes its immutable artifact.");
    const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8")) as { name?: string; version?: string; pi?: Record<string, unknown> };
    if (manifest.name !== entry.name || manifest.version !== entry.version) throw new Error("Pi package lock identity mismatch.");
    const pathConfig: Record<string, string[]> = {};
    for (const kind of kinds) {
      const entries = manifest.pi?.[kind];
      const filters = entry.resources[kind];
      if ((entries !== undefined && (!Array.isArray(entries) || entries.length > 64 || !entries.every(safePattern))) ||
        (filters !== undefined && !filters.every(safePattern))) throw new Error("Pi package resource is outside its package.");
      if (filters !== undefined) pathConfig[kind] = [...filters];
      const convention = await realpath(join(source, kind)).catch(() => undefined);
      if (convention !== undefined && !within(source, convention)) throw new Error("Pi resource directory escapes its package.");
    }
    roots.push(source);
    sources.push({ source, ...pathConfig });
  }
  const settings = SettingsManager.inMemory({ packages: sources });
  const manager = new DefaultPackageManager({ cwd: mountRoot, agentDir, settingsManager: settings, commandOutput: "capture" });
  const resolved = await manager.resolve(async () => "error");
  if (resolved.installFailures?.length) throw new Error("A pinned Pi package could not be resolved.");
  for (const kind of kinds) {
    for (const item of resolved[kind]) {
      if (!item.enabled || item.metadata.origin !== "package") continue;
      const path = await realpath(item.path);
      if (!roots.some(root => within(root, path))) throw new Error("Pi package resource escapes its artifact.");
      if (!output[kind].includes(path)) output[kind].push(path);
      if (output[kind].length > 32) throw new Error("The Pi package resources exceed the review profile limit.");
    }
  }
  return output;
}
