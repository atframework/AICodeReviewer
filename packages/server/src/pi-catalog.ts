import { Hono } from "hono";
import { isPlainObject } from "@aicr/core";
import { createAdminAuthMiddleware, type AdminAuthContext } from "./admin-auth.js";

const PI_SITE = "https://pi.dev";
const NPM_REGISTRY = "https://registry.npmjs.org";
const CACHE_TTL_MS = 15 * 60_000;
const MAX_CACHE_KEYS = 64;
const MAX_PARALLEL_LOOKUPS = 4;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/u;

function isPackageName(name: string): boolean {
  return name.length <= 214 && PACKAGE_NAME.test(name);
}

/** Pi's official listing has separate recently-published and results sections. */
function parseCatalogResults(html: string, page: number) {
  const section = /<section\b[^>]*\bclass="[^"]*\bpackages-index-card\b[^"]*"[^>]*>([\s\S]*?)<\/section>/u.exec(html)?.[1];
  if (section === undefined) throw new Error("Pi catalog response has no results section.");
  const packages = new Map<string, { name: string; url: string }>();
  for (const match of section.matchAll(/<h3\b[^>]*\bclass="[^"]*\bpackages-name\b[^"]*"[^>]*>\s*<a\b[^>]*\bdata-package-path="\/packages\/([^"]+)"[^>]*>/gu)) {
    const name = decodeURIComponent(match[1]!);
    if (isPackageName(name)) packages.set(name, { name, url: `${PI_SITE}/packages/${name}` });
  }
  if (packages.size === 0 && !/<p\b[^>]*\bclass="[^"]*\bpackages-empty\b[^"]*"[^>]*>/u.test(section)) {
    throw new Error("Pi catalog response has no readable records or empty-result marker.");
  }
  const pagination = /<nav\b[^>]*\bclass="[^"]*\bpackages-pagination\b[^"]*"[^>]*>([\s\S]*?)<\/nav>/u.exec(section)?.[1] ?? "";
  const next = [...pagination.matchAll(/href="([^"]+)"/gu)].some((link) => {
    const url = new URL(link[1]!.replaceAll("&amp;", "&"), PI_SITE);
    return url.origin === PI_SITE && url.pathname === "/packages" && url.searchParams.get("page") === String(page + 1);
  });
  return { packages: [...packages.values()], page, hasNextPage: next };
}

async function readCatalogText(fetcher: typeof fetch, url: URL, maxBytes: number): Promise<string> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(5_000), redirect: "error",
    headers: { accept: url.origin === NPM_REGISTRY ? "application/json" : "text/html" } });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Package source is unavailable.");
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw new Error("Package source response exceeds the byte limit.");
      parts.push(chunk.value);
    }
    return Buffer.concat(parts, bytes).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parsePackageDetails(text: string, name: string) {
  const packument: unknown = JSON.parse(text);
  if (!isPlainObject(packument) || packument.name !== name || !isPlainObject(packument.versions)) {
    throw new Error("npm returned invalid package details.");
  }
  const latest = isPlainObject(packument["dist-tags"]) ? packument["dist-tags"].latest : undefined;
  const manifest = typeof latest === "string" ? packument.versions[latest] : undefined;
  if (!isPlainObject(manifest) || manifest.name !== name || manifest.version !== latest || typeof latest !== "string" || !VERSION.test(latest)) {
    throw new Error("npm returned an invalid latest manifest.");
  }
  const keywords = Array.isArray(manifest.keywords) ? manifest.keywords : packument.keywords;
  if (!Array.isArray(keywords) || !keywords.includes("pi-package")) throw new Error("Package is not marked as a Pi package.");
  const stringMap = (value: unknown) => isPlainObject(value)
    ? Object.fromEntries(Object.entries(value).filter(([, entry]) => typeof entry === "string")) : {};
  const resources = isPlainObject(manifest.pi) ? manifest.pi : {};
  return { name, url: `${PI_SITE}/packages/${name}`, latest,
    versions: Object.keys(packument.versions).filter(version => VERSION.test(version)).slice(-100).reverse(),
    description: typeof manifest.description === "string" ? manifest.description.slice(0, 500) : "",
    peerDependencies: stringMap(manifest.peerDependencies), engines: stringMap(manifest.engines),
    resources: ["extensions", "skills", "prompts", "themes"].filter(key => Array.isArray(resources[key])),
    integrity: isPlainObject(manifest.dist) && typeof manifest.dist.integrity === "string" ? manifest.dist.integrity : null };
}

export function createPiCatalogApi(auth: AdminAuthContext, fetcher: typeof fetch = fetch, now: () => number = Date.now): Hono {
  const app = new Hono();
  app.use("*", createAdminAuthMiddleware(auth));
  const cache = new Map<string, { value: unknown; fetchedAt: number }>();
  const pending = new Map<string, Promise<{ value: unknown; fetchedAt: number }>>();

  const lookup = async (key: string, load: () => Promise<unknown>) => {
    const previous = cache.get(key);
    if (previous && now() - previous.fetchedAt < CACHE_TTL_MS) return { ...previous, stale: false };
    try {
      let active = pending.get(key);
      if (!active) {
        if (pending.size >= MAX_PARALLEL_LOOKUPS) throw new Error("Package catalog is busy.");
        active = load().then(value => {
          const found = { value, fetchedAt: now() };
          cache.delete(key);
          cache.set(key, found);
          if (cache.size > MAX_CACHE_KEYS) cache.delete(cache.keys().next().value!);
          return found;
        }).finally(() => pending.delete(key));
        pending.set(key, active);
      }
      return { ...await active, stale: false };
    } catch {
      if (previous) return { ...previous, stale: true };
      return undefined;
    }
  };

  app.get("/catalog", async (c) => {
    const name = c.req.query("name")?.trim() ?? "";
    const pageString = c.req.query("page") ?? "1";
    if (name.length > 128 || !/^[1-9]\d?$/u.test(pageString)) return c.json({ error: "invalid_request" }, 400);
    const page = Number(pageString);
    const url = new URL("/packages", PI_SITE);
    if (name) url.searchParams.set("name", name);
    if (page > 1) url.searchParams.set("page", String(page));
    const result = await lookup(url.href, async () => parseCatalogResults(await readCatalogText(fetcher, url, 2_000_000), page));
    if (!result) return c.json({ error: "pi_catalog_unavailable" }, 503);
    return c.json({ source: "pi.dev", ...result });
  });

  app.get("/catalog/package", async (c) => {
    const name = c.req.query("name") ?? "";
    if (!isPackageName(name)) return c.json({ error: "invalid_request" }, 400);
    const url = new URL(`/${encodeURIComponent(name)}`, NPM_REGISTRY);
    const result = await lookup(url.href, async () => parsePackageDetails(await readCatalogText(fetcher, url, 8_000_000), name));
    if (!result) return c.json({ error: "pi_package_unavailable" }, 503);
    return c.json({ source: "registry.npmjs.org", ...result });
  });
  return app;
}
