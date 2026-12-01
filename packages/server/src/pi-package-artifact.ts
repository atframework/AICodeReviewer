import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { isPlainObject, piPackageNameSchema, stableConfigHash } from "@aicr/core";
import { maxSatisfying, satisfies, valid, validRange } from "semver";

const NPM_ORIGIN = "https://registry.npmjs.org";
const MAX_METADATA = 20 * 1024 * 1024;
const MAX_ARCHIVE = 32 * 1024 * 1024;
const MAX_DOWNLOAD = 200 * 1024 * 1024;
const MAX_DEPENDENCIES = 192;
const run = promisify(execFile);

export class PiArtifactError extends Error {
  constructor(readonly code: "registry_unavailable" | "not_compatible" | "integrity_failed" | "installer_failed", message: string,
    readonly retryAfterMs?: number, cause?: unknown) { super(message, cause === undefined ? undefined : { cause }); }
}

export interface PiPreparedArtifact {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly platform: string;
  readonly path: string;
}

interface AllowedArchive {
  readonly url: URL;
  readonly integrity: string;
}
type Json = Record<string, unknown>;

async function readBounded(response: Response, max: number): Promise<Buffer> {
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    const retry = response.headers.get("retry-after");
    const delay = retry === null ? undefined : /^\d{1,8}$/u.test(retry) ? 1000 * Number(retry) : Date.parse(retry) - Date.now();
    throw new PiArtifactError("registry_unavailable", `The npm registry responded with ${response.status}.`,
      delay !== undefined && Number.isFinite(delay) && delay > 0 ? Math.min(delay, 30 * 24 * 60 * 60_000) : undefined);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) return Buffer.concat(chunks, size);
      size += result.value.byteLength;
      if (size > max) throw new PiArtifactError("not_compatible", "The npm registry response exceeds the package store limit.");
      chunks.push(result.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function archiveFrom(name: string, version: string, dist: unknown): AllowedArchive | undefined {
  if (!isPlainObject(dist) || typeof dist.tarball !== "string" || typeof dist.integrity !== "string" ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(dist.integrity)) return undefined;
  try {
    const url = new URL(dist.tarball);
    if (url.origin !== NPM_ORIGIN || url.username || url.password || url.search || url.hash ||
      url.pathname !== `/${name}/-/${name.split("/").at(-1)}-${version}.tgz`) return undefined;
    return { url, integrity: dist.integrity };
  } catch {
    return undefined;
  }
}

/** The npm child sees only semver dependencies and broker-owned archive URLs. */
function safeManifest(value: unknown, name: string, version: string): { manifest: Json; archive: AllowedArchive } | undefined {
  if (!isPlainObject(value) || value.name !== name || value.version !== version || !valid(version)) return undefined;
  const archive = archiveFrom(name, version, value.dist);
  if (!archive) return undefined;
  const manifest: Json = { name, version };
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
    const deps = value[field];
    if (deps === undefined) continue;
    if (!isPlainObject(deps) || Object.entries(deps).some(([dependency, range]) =>
      !piPackageNameSchema.safeParse(dependency).success || typeof range !== "string" || range.length > 128 || validRange(range) === null)) return undefined;
    manifest[field] = deps;
  }
  for (const field of ["os", "cpu", "libc", "engines", "peerDependenciesMeta"] as const) {
    if (value[field] !== undefined) manifest[field] = value[field];
  }
  return { manifest, archive };
}

function isRuntimeCompatible(manifest: Json, sdkVersion: string): boolean {
  const peers = isPlainObject(manifest.peerDependencies) ? manifest.peerDependencies : {};
  if (!["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"].every(peer =>
    peers[peer] === undefined || (typeof peers[peer] === "string" && satisfies(sdkVersion, peers[peer])))) return false;
  const engines = isPlainObject(manifest.engines) ? manifest.engines : {};
  return engines.node === undefined || (typeof engines.node === "string" && satisfies(process.versions.node, engines.node));
}

async function npmCli(): Promise<string> {
  const nodeDir = dirname(process.execPath);
  for (const path of [join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    "/usr/share/nodejs/npm/bin/npm-cli.js"]) {
    if (await access(path).then(() => true, () => false)) return path;
  }
  throw new PiArtifactError("installer_failed", "This deployment does not include the Node npm CLI.");
}

async function publishVerifiedArtifact(staging: string, destination: string, receipt: string, signal: AbortSignal): Promise<void> {
  await writeFile(join(staging, "verified.json"), receipt);
  let lastError: unknown;
  // Windows may hold an unpacked entry open briefly after npm exits, or
  // return EPERM rather than EEXIST when an identical directory wins the race.
  for (const delay of [0, 40, 120, 300, 600]) {
    if (delay > 0) await wait(delay, undefined, { signal });
    const existing = await readFile(join(destination, "verified.json"), "utf8").catch(() => undefined);
    if (existing === receipt) return;
    if (existing !== undefined) throw new PiArtifactError("integrity_failed", "An existing Pi artifact receipt does not match its identity.");
    try {
      await rename(staging, destination);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTEMPTY" &&
        !(process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES"))) throw error;
    }
  }
  throw lastError;
}

export function createPiPackagePreparer(input: {
  readonly root: string;
  readonly sdkVersion: string;
  readonly fetcher?: typeof fetch;
  readonly npmCliPath?: string;
}) {
  const root = resolve(input.root);
  const fetcher = input.fetcher ?? fetch;
  const platform = `${process.platform}-${process.arch}-node${process.versions.modules}`;
  const metadata = async (name: string, signal: AbortSignal): Promise<Json> => {
    const response = await fetcher(new URL(`/${encodeURIComponent(name)}`, NPM_ORIGIN), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]), redirect: "error", headers: { accept: "application/json" },
    });
    const value: unknown = JSON.parse((await readBounded(response, MAX_METADATA)).toString("utf8"));
    if (!isPlainObject(value) || value.name !== name || !isPlainObject(value.versions)) {
      throw new PiArtifactError("not_compatible", "The npm name or version metadata is invalid.");
    }
    return value;
  };
  const verifiedArchive = async (artifact: AllowedArchive, signal: AbortSignal): Promise<Buffer> => {
    const archive = await readBounded(await fetcher(artifact.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      redirect: "error" }), MAX_ARCHIVE);
    if (`sha512-${createHash("sha512").update(archive).digest("base64")}` !== artifact.integrity) {
      throw new PiArtifactError("integrity_failed", "An npm archive did not match its SHA-512 integrity.");
    }
    return archive;
  };
  const recover = async (name: string, version: string): Promise<PiPreparedArtifact | undefined> => {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const receipt: unknown = await readFile(join(root, entry.name, "verified.json"), "utf8")
        .then(raw => JSON.parse(raw) as unknown).catch(() => undefined);
      if (!isPlainObject(receipt) || receipt.name !== name || receipt.version !== version || receipt.platform !== platform ||
        receipt.sdkVersion !== input.sdkVersion || !Array.isArray(receipt.closure)) continue;
      const id = stableConfigHash({ name, version, platform, sdkVersion: input.sdkVersion, closure: receipt.closure });
      if (receipt.id !== id || entry.name !== id) continue;
      return { id, name, version, platform, path: join(root, id, "node_modules", ...name.split("/")) };
    }
    return undefined;
  };
  return {
    platform,
    sdkVersion: input.sdkVersion,
    recover,
    async resolveVersion(name: string, selector: string | undefined, signal = AbortSignal.timeout(30_000)): Promise<string> {
      piPackageNameSchema.parse(name);
      const data = await metadata(name, signal);
      const versions = data.versions as Json;
      const candidates = Object.keys(versions).filter(version => {
        const manifest = versions[version];
        return isPlainObject(manifest) && (isPlainObject(manifest.pi) || (Array.isArray(manifest.keywords) && manifest.keywords.includes("pi-package"))) &&
          safeManifest(manifest, name, version) !== undefined && isRuntimeCompatible(manifest, input.sdkVersion);
      });
      const version = maxSatisfying(candidates, selector ?? "*");
      if (!version) throw new PiArtifactError("not_compatible", "No compatible Pi package version matched the selector.");
      return version;
    },
    async prepare(name: string, version: string, outerSignal?: AbortSignal): Promise<PiPreparedArtifact> {
      piPackageNameSchema.parse(name);
      if (valid(version) !== version) throw new PiArtifactError("not_compatible", "Preparation requires a fixed npm version.");
      const recovered = await recover(name, version);
      if (recovered) return recovered;
      const signal = AbortSignal.any([AbortSignal.timeout(180_000), ...(outerSignal ? [outerSignal] : [])]);
      const main = await metadata(name, signal);
      const source = (main.versions as Json)[version];
      const pinned = safeManifest(source, name, version);
      if (!pinned || !isPlainObject(source) || (!isPlainObject(source.pi) &&
        !(Array.isArray(source.keywords) && source.keywords.includes("pi-package")))) {
        throw new PiArtifactError("not_compatible", "The pinned release does not have a supported Pi npm manifest.");
      }
      if (!isRuntimeCompatible(pinned.manifest, input.sdkVersion)) throw new PiArtifactError("not_compatible", "The package requires a different Pi SDK or Node.js version.");
      const topArchive = await verifiedArchive(pinned.archive, signal);
      const cli = input.npmCliPath ?? await npmCli();
      await mkdir(root, { recursive: true });
      const staging = await mkdtemp(join(root, ".prepare-"));
      const prefix = `/${randomUUID()}/`;
      const archiveRoutes = new Map<string, AllowedArchive>();
      const metadataRequests = new Map<string, Promise<Json>>();
      let downloaded = topArchive.length;
      let brokerError: PiArtifactError | undefined;
      const server = createServer(async (req, res) => {
        let requestPath: string;
        try { requestPath = decodeURIComponent(req.url ?? ""); } catch { res.writeHead(400).end(); return; }
        if (!requestPath.startsWith(prefix) || req.method !== "GET" || requestPath.length > 512) {
          res.writeHead(404).end(); return;
        }
        try {
          const key = requestPath.slice(prefix.length);
          if (key.startsWith("artifact/")) {
            const artifact = archiveRoutes.get(key);
            if (!artifact) { res.writeHead(404).end(); return; }
            const top = artifact.url.href === pinned.archive.url.href && artifact.integrity === pinned.archive.integrity;
            const archive = top ? topArchive : await verifiedArchive(artifact, signal);
            if (!top) downloaded += archive.length;
            if (downloaded > MAX_DOWNLOAD) throw new PiArtifactError("not_compatible", "The package dependency closure exceeds the download budget.");
            res.writeHead(200, { "content-type": "application/octet-stream", "content-length": archive.length }).end(archive);
            return;
          }
          if (!piPackageNameSchema.safeParse(key).success) { res.writeHead(404).end(); return; }
          if (!metadataRequests.has(key)) {
            if (metadataRequests.size >= MAX_DEPENDENCIES) throw new PiArtifactError("not_compatible", "The package dependency count exceeds the budget.");
            metadataRequests.set(key, key === name ? Promise.resolve(main) : metadata(key, signal));
          }
          const upstream = await metadataRequests.get(key)!;
          const versions: Json = {};
          for (const [candidate, value] of Object.entries(upstream.versions as Json)) {
            const safe = safeManifest(value, key, candidate);
            if (!safe || !isRuntimeCompatible(safe.manifest, input.sdkVersion)) continue;
            const route = `artifact/${stableConfigHash([safe.archive.url.href, safe.archive.integrity])}`;
            archiveRoutes.set(route, safe.archive);
            versions[candidate] = { ...safe.manifest, dist: { integrity: safe.archive.integrity, tarball: `${registry}${route}` } };
          }
          const tags = isPlainObject(upstream["dist-tags"]) ? upstream["dist-tags"] : {};
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            name: key, "dist-tags": Object.fromEntries(Object.entries(tags).filter(([, tag]) => typeof tag === "string" && Object.hasOwn(versions, tag))),
            versions,
          }));
        } catch (error) {
          brokerError ??= error instanceof PiArtifactError ? error : new PiArtifactError("registry_unavailable", "The npm registry request failed.");
          res.writeHead(502).end();
        }
      });
      let registry = "";
      try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new PiArtifactError("installer_failed", "The isolated npm broker could not start.");
        registry = `http://127.0.0.1:${address.port}${prefix}`;
        const dependencies = { [name]: version };
        await Promise.all([
          writeFile(join(staging, "package.json"), JSON.stringify({ name: "aicr-pi-bundle", version: "1.0.0", private: true, dependencies })),
          writeFile(join(staging, "user.npmrc"), ""),
          writeFile(join(staging, "global.npmrc"), ""),
        ]);
        const npm = async (...command: string[]) => {
          try {
            await run(process.execPath, [cli, ...command, "--ignore-scripts", "--no-audit", "--no-fund", "--no-progress", "--no-update-notifier",
              "--bin-links=false", "--workspaces=false", "--fetch-retries=0", "--maxsockets=4", "--loglevel=error",
              `--registry=${registry}`, `--cache=${join(staging, "npm-cache")}`,
              `--userconfig=${join(staging, "user.npmrc")}`, `--globalconfig=${join(staging, "global.npmrc")}`],
            { cwd: staging, signal, windowsHide: true, maxBuffer: 256 * 1024, env: {
              PATH: dirname(process.execPath), HOME: staging, USERPROFILE: staging, TMPDIR: staging, TEMP: staging, TMP: staging,
              ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            } });
          } catch (error) {
            const stderr = typeof error === "object" && error !== null && "stderr" in error ? error.stderr : undefined;
            const output = error instanceof Error ? `${error.message}\n${String(stderr ?? "")}` : String(error);
            throw brokerError ?? (/\bETARGET\b/u.test(output)
              ? new PiArtifactError("not_compatible", "No compatible npm dependency version is available.", undefined, error)
              : new PiArtifactError("installer_failed", "The npm install failed without running lifecycle scripts.", undefined, error));
          }
          if (brokerError) throw brokerError;
        };
        await npm("install", "--package-lock-only");
        const lock: unknown = JSON.parse(await readFile(join(staging, "package-lock.json"), "utf8"));
        if (!isPlainObject(lock) || !isPlainObject(lock.packages) || Object.keys(lock.packages).length > MAX_DEPENDENCIES + 1) {
          throw new PiArtifactError("not_compatible", "The npm dependency lock exceeds the supported package closure.");
        }
        // npm's lock-only resolution omits an unavailable optional package. Keep
        // ci in sync without turning that supported optional case into ETARGET.
        const lockedPaths = Object.keys(lock.packages);
        for (const entry of Object.values(lock.packages)) {
          if (!isPlainObject(entry) || !isPlainObject(entry.optionalDependencies)) continue;
          for (const optional of Object.keys(entry.optionalDependencies)) {
            if (!lockedPaths.some(path => path.endsWith(`node_modules/${optional}`))) delete entry.optionalDependencies[optional];
          }
        }
        await writeFile(join(staging, "package-lock.json"), JSON.stringify(lock));
        const closure: Array<[string, unknown, string, string]> = [];
        for (const [key, entry] of Object.entries(lock.packages)) {
          if (!key) continue;
          if (!isPlainObject(entry) || typeof entry.resolved !== "string" || !entry.resolved.startsWith(registry)) {
            throw new PiArtifactError("integrity_failed", "The npm dependency lock refers outside the package broker.");
          }
          const archive = archiveRoutes.get(entry.resolved.slice(registry.length));
          if (!archive || archive.integrity !== entry.integrity) {
            throw new PiArtifactError("integrity_failed", "The npm dependency lock does not match verified registry metadata.");
          }
          closure.push([key, entry.version, archive.url.href, archive.integrity]);
        }
        await npm("ci");
        const modulePath = join(staging, "node_modules", ...name.split("/"));
        const manifest: unknown = JSON.parse(await readFile(join(modulePath, "package.json"), "utf8"));
        if (!isPlainObject(manifest) || manifest.name !== name || manifest.version !== version) {
          throw new PiArtifactError("integrity_failed", "The unpacked npm package has a different identity.");
        }
        const id = stableConfigHash({ name, version, platform, sdkVersion: input.sdkVersion, closure });
        const destination = join(root, id);
        await rm(join(staging, "npm-cache"), { recursive: true, force: true });
        await publishVerifiedArtifact(staging, destination, JSON.stringify({ id, name, version, platform, sdkVersion: input.sdkVersion, closure }), signal);
        return { id, name, version, platform, path: join(destination, "node_modules", ...name.split("/")) };
      } finally {
        server.close();
        server.closeAllConnections();
        await rm(staging, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}
