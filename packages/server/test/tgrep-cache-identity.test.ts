import * as fs from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cacheIdentityDirectory, identifyCacheRoot, readCacheIdentity } from "../src/tgrep-cache-identity.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const { mkdir, mkdtemp, readdir, rename, rm } = fs;
const locked = Object.assign(new Error("Sharing violation during rename"), { code: "EPERM" });
const mockedRename = vi.mocked(rename);
let root: string;

beforeEach(async () => {
  const scratch = join(process.cwd(), "build", "tmp");
  await mkdir(scratch, { recursive: true });
  root = await mkdtemp(join(scratch, "tgrep-inventory-"));
  mockedRename.mockReset();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("retries a transient lock while publishing the original staged identity", async () => {
  mockedRename.mockRejectedValueOnce(locked);
  const identity = await identifyCacheRoot(root, "review");

  expect(identity?.workspace).toBe("review");
  expect(await readCacheIdentity(root)).toEqual(identity);
  expect(mockedRename.mock.calls).toHaveLength(2);
  expect(mockedRename.mock.calls[0]).toEqual(mockedRename.mock.calls[1]);
  expect(await readdir(root)).toEqual([cacheIdentityDirectory]);
});

it("adopts the identity of a replica that publishes before the next attempt", async () => {
  let winner: Awaited<ReturnType<typeof identifyCacheRoot>>;
  mockedRename.mockRejectedValueOnce(locked).mockImplementationOnce(async () => {
    winner = await identifyCacheRoot(root, "review");
    throw locked;
  });

  expect(await identifyCacheRoot(root, "review")).toEqual(winner);
  expect(winner?.workspace).toBe("review");
  expect(await readCacheIdentity(root)).toEqual(winner);
  expect(await identifyCacheRoot(root, "other")).toBeUndefined();
  expect(mockedRename).toHaveBeenCalledTimes(3);
  expect(await readdir(root)).toEqual([cacheIdentityDirectory]);
});

it("stops after four attempts and cleans up its staging directory", async () => {
  mockedRename.mockRejectedValue(locked);

  await expect(identifyCacheRoot(root, "review")).rejects.toBe(locked);
  expect(mockedRename).toHaveBeenCalledTimes(4);
  expect(await readdir(root)).toEqual([]);
});
