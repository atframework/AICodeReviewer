import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { createTestCall } from "@aicr/plugin-sdk/testing";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";

import { runCli } from "../src/app.js";

let dataDir: string;
const tmp = resolve("build/tmp/cli-blobs");
beforeEach(() => {
  mkdirSync(tmp, { recursive: true });
  dataDir = mkdtempSync(join(tmp, "run-"));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function fixture() {
  const rootDir = join(dataDir, "blobs");
  const objects = join(rootDir, "objects");
  const output = join(rootDir, "objects-v1.2.9");
  const { blobStore, keyService } = createFilesystemBlobStore({ rootDir });
  const call = createTestCall();
  const body = Buffer.from("first line\n" + "x".repeat(8192) + "\nlast line");
  const digest = createHash("sha256").update(body).digest("hex");
  const save = async (scope: string, mediaType = "text/plain") => {
    const { uploadId } = await blobStore.begin({ scope, mediaType }, call);
    const { partRef } = await blobStore.part({ uploadId, index: 0, body, digest }, call);
    const { version } = await blobStore.complete({ uploadId, parts: [partRef], condition: "if_not_exists" }, call);
    return version;
  };
  const run = async (...options: string[]) => {
    let stdout = "";
    const code = await runCli(["export-blobs", "--data-dir", dataDir, ...options], {
      stdout: { write(text) { stdout += text; } }, stderr: { write(text) { throw new Error(text); } },
    });
    expect(code).toBe(0);
    return JSON.parse(stdout) as { copiedBytes: number };
  };
  return { objects, output, body, digest, call, keyService, rootDir, save, run };
}

it("exports v1.2.9 ciphertext without changing IDs, the source tree or revocation state", async () => {
  const { objects, output, body, digest, call, keyService, rootDir, save, run } = fixture();
  const packed = await save("active");
  const unchanged = await save("binary", "application/octet-stream");
  await save("revoked");
  await keyService.revokeAndDestroyScopeKey("revoked");
  await save("expired");
  await keyService.shortenScopeExpiry("expired", Date.now() - 1);
  await keyService.recordVersionDeletion(await save("deleted"));
  const record = (dir: string) => JSON.parse(readFileSync(join(dir, packed, "record.json"), "utf8")) as Record<string, unknown>;
  const original = record(objects);
  const totals = { compressed: 1, unchanged: 1, excluded: 3, expandedBytes: body.length };
  expect(await run()).toMatchObject({ mode: "preview", ...totals });
  expect(existsSync(output)).toBe(false);
  const result = await run("--apply");
  expect(result).toMatchObject({ mode: "exported", ...totals });
  expect(record(objects)).toEqual(original);
  expect(original.compression).toBe("deflate-raw");
  expect(record(output)).not.toHaveProperty("compression");
  expect(record(output)).toMatchObject({ version: packed, digest, scope: "active", byteLength: body.length, createdAt: original.createdAt });
  expect(record(output).ivHex).not.toBe(original.ivHex);
  const saved = readFileSync(join(output, packed, "body.enc"));
  expect(saved.length).toBe(body.length);
  expect(saved.equals(body)).toBe(false);
  const source = join(objects, unchanged, "body.enc");
  const exported = join(output, unchanged, "body.enc");
  expect(readFileSync(exported)).toEqual(readFileSync(source));
  if (result.copiedBytes === 0) expect(statSync(exported).ino).toBe(statSync(source).ino);
  expect(readdirSync(output).sort()).toEqual([unchanged, packed].sort());
  await expect(run("--apply")).rejects.toThrow("rollback_export_exists");

  renameSync(objects, join(rootDir, "original"));
  renameSync(output, objects);
  const restarted = createFilesystemBlobStore({ rootDir });
  const chunks = [];
  for await (const chunk of restarted.blobStore.read({ version: packed }, call)) chunks.push(chunk);
  expect(Buffer.concat(chunks)).toEqual(body);
  expect(restarted.keyService.listDeletions()).toHaveLength(3);
});

it("aborts export on corrupt content without publishing a partial directory", async () => {
  const { objects, output, rootDir, save, run } = fixture();
  const version = await save("active");
  const file = join(objects, version, "body.enc");
  writeFileSync(file, "corrupt");
  await expect(run("--apply")).rejects.toThrow();
  expect(existsSync(output)).toBe(false);
  expect(readdirSync(rootDir).some((file) => file.startsWith(".export-"))).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("corrupt");
});

it("stops on a missing active key without generating a replacement", async () => {
  const { output, rootDir, save, run } = fixture();
  await save("active");
  const keys = join(rootDir, "keys");
  renameSync(join(keys, readdirSync(keys)[0]!), join(rootDir, "key-offline"));
  await expect(run("--apply")).rejects.toThrow("errors.key_destroyed");
  expect(readdirSync(keys)).toEqual([]);
  expect(existsSync(output)).toBe(false);
});
