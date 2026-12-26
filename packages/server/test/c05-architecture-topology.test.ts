import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { parseManifest } from "@aicr/plugin-sdk/manifest";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(".");

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && /\.(?:ts|mts|js|mjs)$/u.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe("C05 — Strict Plugin Platform Topology & Zero Legacy Monolith Invariants", () => {
  it("validates the shipping manifests and their declared templates, prompts and locales", () => {
    const ids = new Set<string>();
    const manifests = globSync("plugins/*/*/aicr.plugin.json", { cwd: REPO_ROOT });
    expect(manifests.length).toBeGreaterThan(30);
    for (const path of manifests) {
      const manifest = parseManifest(JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8")));
      expect(ids.has(manifest.id), path).toBe(false);
      ids.add(manifest.id);
      for (const asset of [...manifest.templates, ...manifest.prompts, ...Object.values(manifest.locales)]) {
        expect(existsSync(join(REPO_ROOT, dirname(path), asset)), `${path} references ${asset}`).toBe(true);
      }
      const pkg = JSON.parse(readFileSync(join(REPO_ROOT, dirname(path), "package.json"), "utf8")) as {
        readonly files?: readonly string[];
      };
      expect(pkg.files, `${path} package.json must whitelist dist and aicr.plugin.json for release packs`).toEqual(
        expect.arrayContaining(["dist", "aicr.plugin.json"]),
      );
    }
  });

  it("retains ONLY the 9 target core packages under packages/ per docs/design/plugin-platform/packages.md", () => {
    const dirs = readdirSync(join(REPO_ROOT, "packages"), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    expect(dirs).toEqual([
      "cli",
      "dashboard",
      "eval",
      "knowledge",
      "plugin-host",
      "plugin-sdk",
      "review",
      "runtime",
      "server",
    ]);
  });

  it("keeps packages/server/src strictly as a thin host with ZERO hardcoded platform routes or legacy monolith files", () => {
    const serverSrcRoot = join(REPO_ROOT, "packages/server/src");
    const topEntries = readdirSync(serverSrcRoot).sort();
    expect(topEntries).toEqual(["bootstrap", "health", "http", "index.ts", "platform-main.ts", "workers"]);

    const forbiddenPlatformUrls = [
      "/webhooks/github",
      "/webhooks/gitea",
      "/webhooks/forgejo",
      "/webhooks/gitlab",
      "/callbacks/im",
      "/triggers/svn",
      "/triggers/p4",
    ];
    for (const file of walkTsFiles(serverSrcRoot)) {
      const content = readFileSync(file, "utf8");
      for (const route of forbiddenPlatformUrls) {
        expect(content, `${file} must not hardcode ${route}`).not.toContain(route);
      }
      expect(content, `${file} must not import offline legacy importer`).not.toMatch(/(?:from|import\()\s*["']@aicr\/runtime\/migration["']/u);
    }
  });

  it("confirms all 8 split integration plugins and tgrep search plugin exist, and transitional bundles are deleted", () => {
    const expectedIntegrations = ["discord", "feishu", "gitea", "github", "gitlab", "slack", "telegram", "wecom"];
    const actualIntegrations = readdirSync(join(REPO_ROOT, "plugins/integration"), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    expect(actualIntegrations).toEqual(expectedIntegrations);

    expect(existsSync(join(REPO_ROOT, "plugins/search/tgrep/src/index.ts"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "plugins/ingress/triggers"))).toBe(false);
    expect(existsSync(join(REPO_ROOT, "plugins/integration/channels"))).toBe(false);
  });

  it("enforces SDK zero-host dependency, dashboard browser zero-node imports, zero plugins depending on server, zero legacy imports, and acyclic workspace graph", () => {
    const sdkPkg = JSON.parse(readFileSync(join(REPO_ROOT, "packages/plugin-sdk/package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(sdkPkg.dependencies ?? {})).toEqual(["zod"]);

    for (const browserFile of ["renderer.ts", "login.ts", "live-review.ts", "ops-panels.ts", "eval-panels.ts", "plugin-data-panel.ts", "locales.ts"]) {
      const src = readFileSync(join(REPO_ROOT, "packages/dashboard/src", browserFile), "utf8");
      expect(src, `packages/dashboard/src/${browserFile} must remain browser-safe with ZERO node:* imports`).not.toMatch(/from\s+["']node:/u);
    }

    // Collect all workspace package.json dependency edges and verify acyclicity & no retired/forbidden deps
    const retiredPkgs = new Set([
      "@aicr/core",
      "@aicr/agents",
      "@aicr/llm",
      "@aicr/outputs",
      "@aicr/mcp-output",
      "@aicr/vcs",
      "@aicr/store",
      "@aicr/sandbox",
    ]);

    const pkgDirs: string[] = [];
    for (const d of readdirSync(join(REPO_ROOT, "packages"), { withFileTypes: true })) {
      if (d.isDirectory()) pkgDirs.push(join(REPO_ROOT, "packages", d.name));
    }
    for (const domain of readdirSync(join(REPO_ROOT, "plugins"), { withFileTypes: true })) {
      if (!domain.isDirectory()) continue;
      for (const p of readdirSync(join(REPO_ROOT, "plugins", domain.name), { withFileTypes: true })) {
        if (p.isDirectory()) pkgDirs.push(join(REPO_ROOT, "plugins", domain.name, p.name));
      }
    }

    const graph = new Map<string, string[]>();
    for (const dir of pkgDirs) {
      const pkgJsonPath = join(dir, "package.json");
      if (!existsSync(pkgJsonPath)) continue;
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
        name: string;
        dependencies?: Record<string, string>;
      };
      const deps = Object.keys(pkg.dependencies ?? {});
      for (const dep of deps) {
        expect(retiredPkgs.has(dep), `${pkg.name} must not depend on retired ${dep}`).toBe(false);
        if (pkg.name.startsWith("@aicr/plugin-")) {
          expect(dep, `Plugin ${pkg.name} must never depend on @aicr/server`).not.toBe("@aicr/server");
        }
      }
      graph.set(pkg.name, deps.filter((d) => d.startsWith("@aicr/")));
    }

    // Cycle detection (DFS 3-color)
    const color = new Map<string, 0 | 1 | 2>();
    const dfs = (node: string, stack: string[]): void => {
      color.set(node, 1);
      for (const next of graph.get(node) ?? []) {
        if (!graph.has(next)) continue;
        const state = color.get(next) ?? 0;
        if (state === 1) {
          throw new Error(`Circular dependency detected: ${[...stack, node, next].join(" -> ")}`);
        }
        if (state === 0) dfs(next, [...stack, node]);
      }
      color.set(node, 2);
    };
    for (const node of graph.keys()) {
      if ((color.get(node) ?? 0) === 0) dfs(node, []);
    }
  });
});
