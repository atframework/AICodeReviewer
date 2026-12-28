import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { expect, it } from "vitest";

import type { Entry, TreeQuery } from "@aicr/plugin-sdk/agent-resources";
import { createTestCall } from "@aicr/plugin-sdk/testing";

import { createP4RevisionSource } from "../src/index.js";

const main = "//depot/main";
const repo = { depotPrefix: main, streamName: main, viewMappings: ["share ..."] };

it("bounds P4 tree downloads, keeps byte ceilings and drains writers before cleanup", async () => {
  const root = resolve("build/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "p4-index-"));
  let active = 0;
  let peak = 0;
  let fail = false;
  const { source } = createP4RevisionSource({ repositories: { repo }, materializeRootDir: dir, runCommand: async (args, signal) => {
    const spec = args.at(-1)!;
    peak = Math.max(peak, ++active);
    try {
      if (fail && spec.endsWith("0.ts@9")) throw new Error("read failed");
      await delay(4);
      signal?.throwIfAborted();
      return Buffer.from(spec);
    } finally { active--; }
  } });
  const input = { repo: "repo", snapshot: "@9", paths: Array.from({ length: 20 }, (_, i) => "src/" + i + ".ts") };
  const call = createTestCall();
  try {
    const tree = await source.materialize(input, call);
    expect(peak).toBe(4);
    for (const path of input.paths) expect(readFileSync(join(tree.rootRef, path), "utf8")).toBe(main + "/" + path + "@9");
    await source.release(tree, call);
    peak = 0;
    await expect(source.materialize({ ...input, maxBytes: 32 }, call)).rejects.toThrow("errors.vcs_materialize_bytes_exceeded");
    expect(peak).toBe(1);
    fail = true;
    await expect(source.materialize(input, call)).rejects.toThrow("read failed");
    expect(active).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("finds the previous submitted CL in a bounded range and falls back for sparse history", async () => {
  const ranges: string[] = [];
  let previous: number | undefined = 9991;
  const { source } = createP4RevisionSource({ repositories: { repo }, runCommand: async (args) => {
    if (args.includes("describe")) return Buffer.from(JSON.stringify({
      status: "submitted", change: "10000", user: "author", depotFile0: main + "/file",
    }));
    expect(args.slice(0, -1)).toEqual(["changes", "-m", "1", "-s", "submitted"]);
    const spec = args.at(-1)!;
    ranges.push(spec);
    const from = Number(spec.split("@")[1]!.split(",")[0]);
    return Buffer.from(previous && previous >= from ? "Change " + previous + " by user" : "");
  } });
  const pin = () => source.resolve({ repo: "repo", target: { head: "@10000" } }, createTestCall());
  const recent = main + "/...@9872,9999";
  const full = main + "/...@1,9999";
  await expect(pin()).resolves.toMatchObject({ baseRevision: "@9991", diffBaseRevision: "@9991" });
  expect(ranges.splice(0)).toEqual([recent]);
  previous = 77;
  await expect(pin()).resolves.toMatchObject({ baseRevision: "@77", diffBaseRevision: "@77" });
  expect(ranges.splice(0)).toEqual([recent, full]);
  previous = undefined;
  expect((await pin()).baseRevision).toBeUndefined();
  expect(ranges).toEqual([recent, full]);
});

it("distinguishes verified out-of-view submissions from unreadable or pending P4 changes", async () => {
  const submitted = { status: "submitted", change: "1", user: "author", depotFile0: "//depot/other/readme" };
  const rows = [JSON.stringify(submitted), JSON.stringify({ ...submitted, status: "pending" }),
    JSON.stringify({ ...submitted, user: undefined }), JSON.stringify({ ...submitted, change: "2" }), "broken"];
  const { source } = createP4RevisionSource({ repositories: { repo }, runCommand: async () => Buffer.from(rows.shift()!) });
  const resolve = () => source.resolve({ repo: "repo", target: { head: "@1" } }, createTestCall());
  await expect(resolve()).resolves.toMatchObject({ headAuthor: "author", hasVisibleChanges: false });
  while (rows.length) await expect(resolve()).rejects.toThrow("errors.vcs_p4_revision_unresolved");
});

const listing: TreeQuery = { root: ".", limit: { currency: "USD", maxCalls: 67 },
  pin: { binding: "source", kind: "p4", repository: "repo", version: "@9", viewDigest: "view",
    proof: { id: "proof", kind: "pin", digest: "digest", byteLength: 0, mediaType: "application/json", scope: "test" } } };
const file = (name: string, bytes: number, overrides: Record<string, unknown> = {}) => JSON.stringify({
  depotFile: main + "/" + name, headChange: "9", headRev: "2", headAction: "edit",
  fileSize: String(bytes), headType: "text", ...overrides,
});

it("restricts P4 directory searches at the depot for simple views and filters the returned rows", async () => {
  const requests: string[] = [];
  const { source } = createP4RevisionSource({ repositories: { repo }, runCommand: async (args) => {
    requests.push(args.at(-1)!);
    return Buffer.from([file("src/file", 1), file("src2/file", 2), file("lib%40v/file", 3)].join("\n"));
  } });
  const list = async (root: string) => (await source.listTree({ ...listing, root }, createTestCall())).items.map(item => item.path);
  expect(await list("src/")).toEqual(["src/file"]);
  expect(await list("lib@v")).toEqual(["lib@v/file"]);
  expect(await list(".")).toHaveLength(3);
  expect(requests).toEqual([main + "/src/...@9", main + "/lib%40v/...@9", main + "/...@9"]);
});

it("S02 inventories a large fixed CL once per traversal and batches exact stats without any print", async () => {
  const rows = Array.from({ length: 4099 }, (_, i) => file("src/f" + i.toString().padStart(4, "0") + ".cpp", i));
  const requests: string[][] = [];
  const { source } = createP4RevisionSource({ repositories: { repo }, runCommand: async (args) => {
    expect(args).toContain("fstat");
    expect(args).toContain("-Osl");
    const paths = args.filter((arg) => arg.startsWith("//"));
    requests.push(paths);
    if (paths[0] === main + "/...@9") return Buffer.from(rows.join("\n"));
    return Buffer.from(paths.map((path) => rows[Number(/f(\d+)\.cpp@9$/u.exec(path)?.[1])]).join("\n"));
  } });
  const call = createTestCall();
  const files: Entry[] = [];
  let cursor: string | undefined;
  do {
    const page = await source.listTree({ ...listing, ...(cursor ? { cursor } : {}) }, call);
    files.push(...page.items);
    cursor = page.next;
  } while (cursor);
  expect(files.map((entry) => entry.size)).toEqual(rows.map((_, i) => i));
  expect(requests).toEqual([[main + "/...@9"]]);
  const paths = files.map((entry) => entry.path);
  const stats = await source.statMany({ ...listing, paths }, call);
  expect(stats.map((item) => item.state === "ok" ? item.value : undefined)).toEqual(files);
  expect(requests.slice(1).flat()).toEqual(paths.map((path) => main + "/" + path + "@9"));
  expect(requests.length).toBeLessThan(12);
  await source.listTree(listing, call);
  expect(requests.at(-1)).toEqual([main + "/...@9"]);
});

it("S02 keeps imports, exclusions and nested ChangeView pins when retrieving metadata", async () => {
  const fixedView = { name: main, client: "aicr-fixed-unit", insensitive: false, mappings: [
    main + "/... //aicr-fixed-unit/...",
    "-" + main + "/excluded/... //aicr-fixed-unit/excluded/...",
    "//shared/lib/... //aicr-fixed-unit/vendor/...",
  ], limits: [{ pattern: "//shared/lib/...", change: "3" }, { pattern: main + "/old/...", change: "5" }] };
  const requests: string[][] = [];
  const { source } = createP4RevisionSource({ repositories: { repo: { ...repo, fixedView } }, runCommand: async (args) => {
    const paths = args.filter((arg) => arg.startsWith("//"));
    requests.push(paths);
    if (paths[0] === main + "/old/file@5") return Buffer.from(file("old/file", 2, { headChange: "4", headRev: "1" }));
    return Buffer.from([
      file("excluded/file", 5), file("old/file", 61, { headAction: "delete" }), file("gone", 7, { headAction: "move/delete" }),
      file("ignored", 999, { depotFile: "//other/project/file" }), file("wide", 3, { headType: "utf16" }),
      file("unused", 42, { depotFile: "//shared/lib/read%40me", headChange: "3" }),
    ].join("\n"));
  } });
  const call = createTestCall();
  const page = await source.listTree(listing, call);
  expect(page.items.map(({ path, size }) => [path, size])).toEqual([["old/file", 2], ["vendor/read@me", 42], ["wide", undefined]]);
  await expect(source.statMany({ ...listing, paths: ["excluded/file"] }, call)).rejects.toThrow("errors.vcs_p4_path_not_in_view");
  expect(requests).toEqual([[main + "/...@9", "//shared/lib/...@3"], [main + "/old/file@5"]]);
});

it("S02 rejects partial, denied or malformed inventories without caching them", async () => {
  const outputs = [
    file("ok", 7) + "\n" + JSON.stringify({ severity: 3, generic: 6, data: "Permission denied" }),
    file("bad", -1), "not JSON", file("ok", 8),
  ];
  const { source } = createP4RevisionSource({ repositories: { repo }, runCommand: async () => Buffer.from(outputs.shift()!) });
  const call = createTestCall();
  await expect(source.listTree(listing, call)).rejects.toThrow("errors.vcs_p4_access_denied");
  await expect(source.listTree(listing, call)).rejects.toThrow("errors.vcs_p4_invalid_file_stat");
  await expect(source.listTree(listing, call)).rejects.toThrow("errors.vcs_p4_invalid_file_stat");
  expect((await source.listTree(listing, call)).items).toMatchObject([{ path: "ok", size: 8 }]);
});

it("S02 paginates changes without repeating describe and preserves the submitted snapshot", async () => {
  let reads = 0;
  const { source } = createP4RevisionSource({ repositories: { repo }, runCommand: async (args) => {
    expect(args).toEqual(["describe", "-s", "9"]);
    reads++;
    return Buffer.from("... //depot/main/a#1 add\n... //depot/main/b#4 edit\n");
  } });
  const call = createTestCall();
  const change = { repo: "repo", head: "@9", limit: { currency: "USD", maxCalls: 1 } };
  const first = await source.listChanges(change, call);
  const second = await source.listChanges({ ...change, cursor: first.next! }, call);
  expect(second).toMatchObject({ snapshot: "@9", truncated: false, items: [{ path: "b" }] });
  expect(reads).toBe(1);
});
