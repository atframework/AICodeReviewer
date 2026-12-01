import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createSqliteConfigStore, type PiPackageSelection } from "@aicr/core";
import { describe, expect, it, vi } from "vitest";
import { PiArtifactError } from "../src/pi-package-artifact.js";
import { createPiPackageUpdater } from "../src/pi-package-updates.js";

const HOUR = 3_600_000;
const selection: PiPackageSelection = {
  name: "@example/pi-review", source: "npm:@example/pi-review", owner: "global", version: "^1.0.0", autoUpdate: true,
  enabled: true, freezesParent: false, phases: ["complex_review"], resources: {},
};
const platform = "fixture";
const artifact = (name: string, version: string) => ({ id: version, name, version, platform, path: "/fixture" });

async function withDatabase(run: (path: string) => Promise<void>): Promise<void> {
  await mkdir("build/tmp", { recursive: true });
  const root = await mkdtemp(join(process.cwd(), "build/tmp/pi-update-store-"));
  try { await run(join(root, "config.sqlite")); }
  finally { await rm(root, { recursive: true, force: true }); }
}

describe("Pi package updates", () => {
  it("persists exactly 1, 1, 2, 3, 3 attempts across a replica restart and resumes for a genuinely newer version", async () => withDatabase(async path => {
    let clock = 0;
    let version = "1.1.0";
    const namespace = "package-work";
    const preparer = {
      platform,
      resolveVersion: vi.fn(async () => version),
      prepare: vi.fn(async (name: string, candidate: string) => {
        if (candidate === "1.1.0") throw new PiArtifactError("registry_unavailable", "fixture 503");
        return artifact(name, candidate);
      }),
    };
    const pins = [{ selection }];
    let one = await createSqliteConfigStore({ path });
    const two = await createSqliteConfigStore({ path });
    const create = (store: typeof one) => createPiPackageUpdater({
      namespace, store, preparer, now: () => clock, jitterMs: () => 0, isDesired: async () => true,
    });
    try {
      let first = create(one);
      const second = create(two);
      await Promise.all([first.tick(pins), second.tick(pins)]);
      expect(preparer.prepare).toHaveBeenCalledTimes(1);
      await one.close();
      one = await createSqliteConfigStore({ path });
      first = create(one);
      for (const [hours, count] of [[1, 1], [24, 2], [96, 3], [192, 3]] as const) {
        clock = hours * HOUR;
        await Promise.all([first.tick(pins), second.tick(pins)]);
        expect(preparer.prepare).toHaveBeenCalledTimes(count);
      }
      expect(await first.read(selection)).toMatchObject({ target: { version: "1.1.0", attempt: { count: 3, exhausted: true } } });
      clock = 216 * HOUR;
      version = "1.2.0";
      await first.tick(pins);
      expect(preparer.prepare).toHaveBeenCalledTimes(4);
      expect(await second.read(selection)).toMatchObject({ active: { version } });
    } finally {
      await Promise.all([one.close(), two.close()]);
    }
  }));

  it("keeps a current artifact on bad integrity and copies the inherited artifact for a frozen workspace", async () => withDatabase(async path => {
    const store = await createSqliteConfigStore({ path });
    let clock = 0;
    let version = "1.1.0";
    const preparer = { platform, resolveVersion: vi.fn(async () => version),
      prepare: vi.fn(async (name: string, candidate: string) => {
        if (candidate === "1.3.0") throw new PiArtifactError("integrity_failed", "test mismatch");
        return artifact(name, candidate);
      }) };
    try {
      const updater = createPiPackageUpdater({ store, namespace: "keep", preparer,
        now: () => clock, jitterMs: () => 0, isDesired: async () => true });
      await updater.tick([{ selection }]);
      const child = { ...selection, owner: "workspace:payment", autoUpdate: false, freezesParent: true };
      await updater.tick([{ selection: child, parent: selection }]);
      expect(preparer.prepare).toHaveBeenCalledTimes(1);
      version = "1.2.0";
      clock = 24 * HOUR;
      await updater.tick([{ selection }, { selection: child, parent: selection }]);
      expect(await updater.read(child)).toMatchObject({ active: { version: "1.1.0" } });
      expect(await updater.read(selection)).toMatchObject({ active: { version: "1.2.0" } });
      version = "1.3.0";
      clock = 48 * HOUR;
      await updater.tick([{ selection }]);
      clock = 144 * HOUR;
      await updater.tick([{ selection }]);
      expect(preparer.prepare).toHaveBeenCalledTimes(3);
      expect(await updater.read(selection)).toMatchObject({
        active: { version: "1.2.0" }, target: { version: "1.3.0", attempt: { count: 1, exhausted: true, lastError: "integrity_failed" } },
      });
    } finally { await store.close(); }
  }));

  it("respects a longer Retry-After and refuses activation when the scope is disabled during an update", async () => withDatabase(async path => {
    const store = await createSqliteConfigStore({ path });
    let now = 0;
    let desired = true;
    const prepare = vi.fn(async (name: string, version: string) => {
      if (now === 0) throw new PiArtifactError("registry_unavailable", "fixture 429", 48 * HOUR);
      desired = false;
      return artifact(name, version);
    });
    const updater = createPiPackageUpdater({
      namespace: "retry-after", store, now: () => now, jitterMs: () => 0, isDesired: async () => desired,
      preparer: { platform, prepare, async resolveVersion() { return "1.1.0"; } },
    });
    try {
      await updater.tick([{ selection }]);
      now = 24 * HOUR;
      await updater.tick([{ selection }]);
      expect(prepare).toHaveBeenCalledTimes(1);
      now = 48 * HOUR;
      await updater.tick([{ selection }]);
      expect(prepare).toHaveBeenCalledTimes(2);
      expect((await updater.read(selection))?.active).toBeUndefined();
    } finally { await store.close(); }
  }));
});
