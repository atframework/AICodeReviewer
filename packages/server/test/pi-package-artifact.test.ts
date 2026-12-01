import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createPiPackagePreparer } from "../src/pi-package-artifact.js";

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

function setupRegistry(options: { corrupt?: boolean; dependency?: string; peer?: string } = {}) {
  const files = new Map<string, Buffer>();
  const packuments = new Map<string, object>();
  for (const name of [PI, DEP]) {
    const root = name === PI;
    const manifest = { name, version: VERSION, ...(root ? {
      keywords: ["pi-package"], pi: { extensions: ["index.js"] },
      dependencies: { [DEP]: options.dependency ?? "^1.2.0" },
      ...(options.peer ? { peerDependencies: { "@earendil-works/pi-coding-agent": options.peer } } : {}),
      scripts: { postinstall: "node -e \"require('node:fs').writeFileSync('ran', 'unexpected')\"" },
    } : {}) };
    const archive = tarball({ "package.json": JSON.stringify(manifest), "index.js": "module.exports = 42;\n" });
    const url = `${ARCHIVE_BASE}/${name}/-/${name.split("/").at(-1)}-${VERSION}.tgz`;
    files.set(url, options.corrupt && root ? Buffer.from("corrupt") : archive);
    packuments.set(name, { name, "dist-tags": { latest: VERSION }, versions: {
      [VERSION]: { ...manifest, dist: { tarball: url, integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}` } },
    } });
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
    expect(await readdir(root)).toEqual([artifact.id]);
  }), 30_000);

  it("rejects mismatched integrity without publishing a candidate", async () => withFixture(async root => {
    const fixture = setupRegistry({ corrupt: true });
    const prepare = createPiPackagePreparer({ root, sdkVersion: "1.7.0", fetcher: fixture.fetcher });
    await expect(prepare.prepare(PI, VERSION)).rejects.toMatchObject({ code: "integrity_failed" });
    expect(await readdir(root)).toEqual([]);
  }), 20_000);

  it.each([{ dependency: "git+https://other.example/repo" }, { peer: ">=2.0.0" }])(
    "rejects external dependency transports or incompatible SDK peers without npm dispatch", async options => withFixture(async root => {
      const fixture = setupRegistry(options);
      const prepare = createPiPackagePreparer({ root, sdkVersion: "1.7.0", fetcher: fixture.fetcher });
      await expect(prepare.prepare(PI, VERSION)).rejects.toMatchObject({ code: "not_compatible" });
      expect(fixture.calls).toHaveLength(1);
      expect(await readdir(root)).toEqual([]);
    }),
  );
});
