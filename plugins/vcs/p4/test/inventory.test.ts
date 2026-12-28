import { expect, it } from "vitest";

import type { Entry, TreeQuery } from "@aicr/plugin-sdk/agent-resources";
import { createTestCall } from "@aicr/plugin-sdk/testing";

import { createP4RevisionSource } from "../src/index.js";

const main = "//depot/main";
const repo = { depotPrefix: main, streamName: main, viewMappings: ["share ..."] };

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
