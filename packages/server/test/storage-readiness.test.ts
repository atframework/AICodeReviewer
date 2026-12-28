import type { StatsFs } from "node:fs";
import { statfs } from "node:fs/promises";
import { createServer } from "node:http";

import { expect, it, vi } from "vitest";

import { listenHttp } from "../src/bootstrap/listen-http.js";
import { createHealthHandler } from "../src/health/health-handler.js";

vi.mock("node:fs/promises", () => ({ statfs: vi.fn() }));

it("keeps liveness while storage is exhausted, and becomes ready again after recovery", async () => {
  const handle = createHealthHandler({
    dataDir: "/data", schemaVersion: "platform-v1", configuredWorkspaces: () => [],
    registeredPlugins: () => [], mountedRoutes: () => [], isDraining: () => false, configLoaded: () => true,
  });
  const server = createServer((req, res) => { void handle(req.url!, res); });
  const base = "http://127.0.0.1:" + await listenHttp(server);
  try {
    expect((await fetch(base + "/healthz")).status).toBe(200);
    expect(statfs).not.toHaveBeenCalled();
    const probe = vi.mocked(statfs);
    for (const fs of [undefined, { bavail: 0, files: 12, ffree: 1 }, { bavail: 1, files: 12, ffree: 0 }]) {
      if (fs) probe.mockResolvedValueOnce(fs as StatsFs);
      else probe.mockRejectedValueOnce(new Error("unavailable"));
      const response = await fetch(base + "/readyz");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ ready: false, code: "storage_unavailable" });
    }
    // Some filesystems report no inode totals. Exercise that case separately
    // from a full recovery with both blocks and inodes available.
    for (const fs of [{ bavail: 1, files: 0, ffree: 0 }, { bavail: 1, files: 12, ffree: 1 }]) {
      probe.mockResolvedValueOnce(fs as StatsFs);
      const response = await fetch(base + "/readyz");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ready: true });
    }
    expect(probe).toHaveBeenCalledTimes(5);
    expect(probe).toHaveBeenCalledWith("/data");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
