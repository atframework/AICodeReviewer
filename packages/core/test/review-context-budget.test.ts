import { describe, expect, it, vi } from "vitest";
import { createReviewContextFetcher } from "../src/review-policy.js";

describe("review context budget", () => {
  it("rechecks permission on hits and only counts authorized, in-budget deliveries", async () => {
    const read = vi.fn(async () => "中");
    const grant = vi.fn(async () => {}).mockRejectedValueOnce(new Error("revoked"));
    const hit = vi.fn();
    const fetch = createReviewContextFetcher({ max_bytes: 7 }, read, true, grant);
    const request = () => fetch("src/a", 1, 2, hit);
    expect(await request()).toBe("中");
    await expect(request()).rejects.toThrow("revoked");
    expect(hit).not.toHaveBeenCalled();
    expect(await request()).toBe("中");
    await expect(request()).rejects.toThrow("max_bytes");
    expect(hit).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledTimes(3);
  });
  it("reuses successful pinned reads within one run without bypassing the byte budget", async () => {
    const read = vi.fn(async () => "中");
    const fetch = createReviewContextFetcher({ max_bytes: 9 }, read, true);
    expect(await Promise.all([fetch("src\\a", 1, 2), fetch("src/a", 1, 2)])).toEqual(["中", "中"]);
    await fetch("src/a", 2, 3);
    await expect(fetch("src/a", 1, 2)).rejects.toThrow("max_bytes");
    expect(read).toHaveBeenCalledTimes(2);
    await createReviewContextFetcher(undefined, read, true)("src/a", 1, 2);
    expect(read).toHaveBeenCalledTimes(3);
  });
  it("stops caching new entries when either per-reader limit is reached", async () => {
    const read = vi.fn(async (path: string) => path === "large" ? "x".repeat(4 * 1024 * 1024) : "x");
    const bySize = createReviewContextFetcher(undefined, read, true);
    await bySize("large");
    await bySize("small");
    await bySize("small");
    await bySize("large");
    expect(read).toHaveBeenCalledTimes(3);
    read.mockClear();
    const byCount = createReviewContextFetcher(undefined, read, true);
    for (let i = 0; i < 129; i++) await byCount("a", i + 1, i + 1);
    await byCount("a", 128, 128);
    await byCount("a", 129, 129);
    expect(read).toHaveBeenCalledTimes(130);
  });

  it("does not reuse errors, empty results or mutable reads", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("missing")).mockResolvedValueOnce("").mockResolvedValue("ok");
    const fetch = createReviewContextFetcher(undefined, read, true);
    await expect(fetch("a")).rejects.toThrow("missing");
    expect(await fetch("a")).toBe("");
    expect(await fetch("a")).toBe("ok");
    const mutable = createReviewContextFetcher(undefined, read);
    await mutable("a");
    await mutable("a");
    expect(read).toHaveBeenCalledTimes(5);
  });
  it("checks allow paths and traversal before VCS reads", async () => {
    const read = vi.fn(async () => "code");
    const fetch = createReviewContextFetcher({ allow_paths: ["src/**"] }, read);
    for (const path of ["../src/a", "src/../../secret", "src\\..\\secret", "/src/a", "C:\\src\\a", "private/a"]) {
      await expect(fetch(path)).rejects.toThrow();
    }
    expect(read).not.toHaveBeenCalled();
    expect(await fetch("src\\a.ts", 2, 3)).toBe("code");
    expect(read).toHaveBeenCalledWith("src/a.ts", 2, 3);
  });
  it("counts distinct files and total UTF-8 bytes across repeated reads", async () => {
    const fetch = createReviewContextFetcher({ max_files: 1, max_bytes: 6 }, async () => "中");
    expect(await fetch("a.ts")).toBe("中");
    await expect(fetch("b.ts")).rejects.toThrow("max_files");
    expect(await fetch("a.ts", 2, 2)).toBe("中");
    await expect(fetch("a.ts")).rejects.toThrow("max_bytes");
  });
  it("does not leak an oversized response or let concurrent calls overspend", async () => {
    const read = vi.fn(async () => "中文");
    const fetch = createReviewContextFetcher({ max_bytes: 5 }, read);
    const result = await Promise.allSettled([fetch("a"), fetch("b")]);
    expect(result.map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("keeps independent task budgets and recovers the serial queue after a failed read", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("missing")).mockResolvedValue("ok");
    const fetch = createReviewContextFetcher({ max_files: 1 }, read);
    await expect(fetch("a")).rejects.toThrow("missing");
    expect(await fetch("a")).toBe("ok");
    await expect(fetch("b")).rejects.toThrow("max_files");
    expect(await createReviewContextFetcher({ max_files: 1 }, read)("b")).toBe("ok");
  });
});
