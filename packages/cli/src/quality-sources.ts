import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { contentHashOf } from "@aicr/core";
import { qualityPatchId, type EvalExample, type QualitySource } from "@aicr/eval";

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/** Only an explicit operator-supplied file can select repositories. Pilot data never selects a local path. */
export function verifyQualitySources(file: string, fixtures: readonly EvalExample[]): ReadonlyMap<string, QualitySource> {
  const sources = new Map<string, QualitySource>();
  const projects = new Map<string, string>();
  const expected = new Map(fixtures.map(example => [example.id, example]));
  const fail = () => new TypeError("Quality source verification failed. Check the local repository, revisions, patch and changed files.");
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw fail();
  let entries: unknown;
  try { entries = JSON.parse(readFileSync(file, "utf8")); } catch { throw fail(); }
  if (!Array.isArray(entries) || !entries.length || entries.length > 2048 || entries.length !== fixtures.length) throw fail();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
  Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ALLOW_PROTOCOL: "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" });
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== "base,exampleId,head,project,repository") throw fail();
    const { exampleId, project, base, head, repository } = entry;
    const example = expected.get(exampleId);
    if (!example || typeof project !== "string" || !/^[a-z0-9][a-z0-9:._/-]{0,127}$/iu.test(project) ||
        typeof repository !== "string" || !repository.trim() || /^[\\/]{2}/u.test(repository) ||
        typeof base !== "string" || typeof head !== "string" || !oid.test(base) || !oid.test(head) ||
        base === head || base.length !== head.length) throw fail();
    expected.delete(exampleId);
    const root = resolve(dirname(file), repository);
    if (!existsSync(resolve(root, ".git"))) throw fail();
    function git(...args: string[]) {
      try {
        const bytes = execFileSync("git", ["-c", "core.fsmonitor=false", "-C", root, ...args], {
          env, windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 20 * 1024 * 1024,
        });
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch { throw fail(); }
    }
    // Linked worktrees share objects and cannot count as independent projects.
    const common = realpathSync(resolve(root, git("rev-parse", "--git-common-dir").trim()));
    const key = process.platform === "win32" ? common.toLowerCase() : common;
    if (projects.has(key) && projects.get(key) !== project.toLowerCase()) throw fail();
    projects.set(key, project.toLowerCase());
    const trees = [base, head].map(revision => {
      if (git("rev-parse", "--verify", revision + "^{commit}").trim() !== revision) throw fail();
      return git("rev-parse", "--verify", revision + "^{tree}").trim();
    });
    const diff = (...options: string[]) => git("diff", "--no-ext-diff", "--no-textconv", "--no-color",
      "--abbrev=7", ...options, base, head, "--");
    const files = diff("--name-only", "-z").split("\0").filter(Boolean).sort();
    const patch = qualityPatchId(example);
    const normalize = (value: string) => value.replace(/\r\n/gu, "\n").replace(/\n$/u, "");
    if (normalize(diff()) !== normalize(example.diff) ||
        JSON.stringify(files) !== JSON.stringify([...example.changedFiles].sort())) throw fail();
    sources.set(exampleId, { project, base, head, digest: contentHashOf(["git-v1", project, base, head, trees, files, patch]) });
  }
  return sources;
}
