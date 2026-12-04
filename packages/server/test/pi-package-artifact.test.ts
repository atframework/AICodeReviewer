import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createSqliteConfigStore, type PiPackageSelection } from "@aicr/core";
import { describe, expect, it } from "vitest";
import { createPiPackagePreparer } from "../src/pi-package-artifact.js";
import { createPiPackageUpdater } from "../src/pi-package-updates.js";

/** Minimal published-package archive with deterministic ustar headers. */
function tarball(entries: Readonly<Record<string, string>>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, source] of Object.entries(entries)) {
    const header = Buffer.alloc(512);
    const body = Buffer.from(source);
    header.write(`package/${name}`, 0, 100);
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("00000000000\0", 136);
    header.fill(32, 148, 156);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(header, body, Buffer.alloc((512 - body.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

const PI = "@fixture/aicr-review";
const DEP = "aicr-dependency";
const VERSION = "1.2.3";
const ARCHIVE_BASE = "https://registry.npmjs.org";

function setupRegistry(options: { corrupt?: boolean; dependency?: string; peer?: string; node?: string; optional?: boolean;
  releases?: Readonly<Record<string, { peer?: string; node?: string }>> } = {}) {
  const files = new Map<string, Buffer>();
  const packuments = new Map<string, object>();
  for (const name of [PI, DEP]) {
    const root = name === PI;
    const manifest = { name, version: VERSION, ...(root ? {
      keywords: ["pi-package"], pi: { extensions: ["index.js"] },
      ...(!options.optional ? { dependencies: { [DEP]: options.dependency ?? "^1.2.0" } } : {}),
      ...(options.optional ? { optionalDependencies: { [DEP]: options.dependency ?? "^1.2.0" } } : {}),
      ...(options.peer ? { peerDependencies: { "@earendil-works/pi-coding-agent": options.peer } } : {}),
      ...(options.node ? { engines: { node: options.node } } : {}),
      scripts: { postinstall: "node -e \"require('node:fs').writeFileSync('ran', 'unexpected')\"" },
    } : {}) };
    const archive = tarball({ "package.json": JSON.stringify(manifest), "index.js": "module.exports = 42;\n" });
    const url = `${ARCHIVE_BASE}/${name}/-/${name.split("/").at(-1)}-${VERSION}.tgz`;
    files.set(url, options.corrupt && root ? Buffer.from("corrupt") : archive);
    packuments.set(name, { name, "dist-tags": { latest: VERSION }, versions: {
      [VERSION]: { ...manifest, dist: { tarball: url, integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}` } },
    } });
  }
  if (options.releases) {
    const versions: Record<string, object> = {};
    for (const [version, compatibility] of Object.entries(options.releases)) {
      const manifest = { name: PI, version, keywords: ["pi-package"], pi: { extensions: ["index.js"] },
        dependencies: { [DEP]: "^1.2.0" },
        ...(compatibility.peer ? { peerDependencies: { "@earendil-works/pi-coding-agent": compatibility.peer } } : {}),
        ...(compatibility.node ? { engines: { node: compatibility.node } } : {}) };
      const archive = tarball({ "package.json": JSON.stringify(manifest), "index.js": "module.exports = 42;\n" });
      const url = `${ARCHIVE_BASE}/${PI}/-/aicr-review-${version}.tgz`;
      files.set(url, archive);
      versions[version] = { ...manifest, dist: { tarball: url, integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}` } };
    }
    packuments.set(PI, { name: PI, "dist-tags": { latest: Object.keys(options.releases).at(-1) }, versions });
  }
  const calls: string[] = [];
  const fetcher: typeof fetch = async (request, init) => {
    const url = new URL(String(request));
    expect(url.origin).toBe(ARCHIVE_BASE);
    expect(init?.redirect).toBe("error");
    calls.push(url.href);
    const file = files.get(url.href);
    if (file) return new Response(new Uint8Array(file));
    const packument = packuments.get(decodeURIComponent(url.pathname.slice(1)));
    return packument ? Response.json(packument) : new Response(null, { status: 404 });
  };
  return { fetcher, calls };
}

async function withFixture(run: (root: string) => Promise<void>): Promise<void> {
  await mkdir("build/tmp", { recursive: true });
  const root = await mkdtemp(join(process.cwd(), "build/tmp/pi-artifacts-"));
  try { await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

describe("Pi npm artifact preparation", () => {
  it("prepares a true transitive npm tree without executing any lifecycle scripts", async () => withFixture(async root => {
    const { fetcher, calls } = setupRegistry();
    const preparer = createPiPackagePreparer({ root, sdkVersion: "1.7.0", fetcher });
    expect(await preparer.resolveVersion(PI, "~1.2.0")).toBe(VERSION);
    const artifact = await preparer.prepare(PI, VERSION);
    expect(JSON.parse(await readFile(join(artifact.path, "package.json"), "utf8")).name).toBe(PI);
    expect(JSON.parse(await readFile(join(root, artifact.id, "node_modules", DEP, "package.json"), "utf8")).version).toBe(VERSION);
    expect(await readdir(artifact.path)).not.toContain("ran");
    expect(calls.filter(url => url.endsWith(".tgz"))).toHaveLength(2);
    const repeat = await preparer.prepare(PI, VERSION);
    expect(repeat).toEqual(artifact);
    const callCount = calls.length;
    const restarted = createPiPackagePreparer({ root, sdkVersion: "1.7.0", fetcher: async () => { throw new Error("network forbidden"); } });
    expect(await restarted.prepare(PI, VERSION)).toEqual(artifact);
    expect(calls).toHaveLength(callCount);
    expect(await readdir(root)).toEqual([artifact.id]);
  }), 30_000);

  it("recovers the exact previous npm artifact for a rollback with the registry offline", async () => withFixture(async root => {
    const older = setupRegistry();
    const newer = setupRegistry({ releases: { [VERSION]: {}, "1.2.4": {} } });
    const artifactRoot = join(root, "artifacts");
    const store = await createSqliteConfigStore({ path: join(root, "state.sqlite") });
    const selection: PiPackageSelection = { name: PI, owner: "global", source: `npm:${PI}`, version: "~1.2.0", autoUpdate: true,
      enabled: true, freezesParent: false, phases: ["complex_review"], resources: {} };
    let clock = 0;
    let fetcher = older.fetcher;
    const openUpdater = (preparer: ReturnType<typeof createPiPackagePreparer>) => createPiPackageUpdater({
      store, preparer, namespace: "offline-rollback", now: () => clock, jitterMs: () => 0, isDesired: async () => true,
    });
    const prepare = createPiPackagePreparer({ root: artifactRoot, sdkVersion: "1.7.0", fetcher: (...args) => fetcher(...args) });
    try {
      const updater = openUpdater(prepare);
      await updater.tick([{ selection }]);
      const original = (await updater.read(selection))?.active;
      expect(original?.version).toBe(VERSION);
      clock = 24 * 3_600_000;
      fetcher = newer.fetcher;
      await updater.tick([{ selection }]);
      expect((await updater.read(selection))?.active?.version).toBe("1.2.4");
      let requests = 0;
      const offline = openUpdater(createPiPackagePreparer({ root: artifactRoot, sdkVersion: "1.7.0", fetcher: async () => {
        requests++;
        throw new Error("Registry disabled for fixture.");
      } }));
      const status = (await offline.readWithVersion(selection))!;
      expect(await offline.changeVersion(selection, status.version, "offline-pinned", "rollback")).toBe("accepted");
      expect((await offline.read(selection))?.active).toEqual(original);
      expect((await offline.read(selection))?.rollbackPin).toBe(true);
      expect(JSON.parse(await readFile(join(artifactRoot, original!.id, "node_modules", ...PI.split("/"), "package.json"), "utf8")).version)
        .toBe(VERSION);
      expect(requests).toBe(0);
    } finally { await store.close(); }
  }), 60_000);

  it("rejects mismatched integrity without publishing a candidate", async () => withFixture(async root => {
    const fixture = setupRegistry({ corrupt: true });
    const prepare = createPiPackagePreparer({ root, sdkVersion: "1.7.0", fetcher: fixture.fetcher });
    await expect(prepare.prepare(PI, VERSION)).rejects.toMatchObject({ code: "integrity_failed" });
    expect(await readdir(root)).toEqual([]);
  }), 20_000);

  it.each([{ dependency: "git+https://other.example/repo" }, { peer: ">=2.0.0" }, { node: ">=99.0.0" }])(
    "rejects external dependency transports or incompatible SDK peers without npm dispatch", async options => withFixture(async root => {
      const fixture = setupRegistry(options);
      const prepare = createPiPackagePreparer({ root, sdkVersion: "1.7.0", fetcher: fixture.fetcher });
      await expect(prepare.prepare(PI, VERSION)).rejects.toMatchObject({ code: "not_compatible" });
      expect(fixture.calls).toHaveLength(1);
      expect(await readdir(root)).toEqual([]);
    }),
  );

  it("selects an older compatible release instead of an incompatible newer SDK or Node release", async () => withFixture(async root => {
    const fixture = setupRegistry({ releases: {
      "1.2.3": {},
      "1.3.0": { peer: ">=2.0.0" },
      "1.4.0": { node: ">=99.0.0" },
    } });
    const preparer = createPiPackagePreparer({ root, sdkVersion: "1.7.0", fetcher: fixture.fetcher });
    await expect(preparer.resolveVersion(PI, "^1.0.0")).resolves.toBe("1.2.3");
    await expect(preparer.prepare(PI, "1.4.0")).rejects.toMatchObject({ code: "not_compatible" });
  }));

  it("maps a deterministic npm ETARGET to incompatibility but permits an unavailable optional dependency", async () => withFixture(async root => {
    const required = setupRegistry({ dependency: "^9.0.0" });
    const prepare = createPiPackagePreparer({ root, sdkVersion: "1.7.0", fetcher: required.fetcher });
    await expect(prepare.prepare(PI, VERSION)).rejects.toMatchObject({ code: "not_compatible" });
    await rm(root, { recursive: true, force: true });
    const optional = setupRegistry({ dependency: "^9.0.0", optional: true });
    const optionalPrepare = createPiPackagePreparer({ root, sdkVersion: "1.7.0", fetcher: optional.fetcher });
    await expect(optionalPrepare.prepare(PI, VERSION)).resolves.toMatchObject({ name: PI, version: VERSION });
  }), 30_000);
});
