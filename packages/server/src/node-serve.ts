import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP, isIPv4 } from "node:net";

import type { Hono } from "hono";

export interface TrustProxyConfig {
  readonly trustProxy: boolean | "loopback" | "linklocal" | "uniquelocal" | readonly string[];
  readonly baseUrl?: string;
  readonly pathPrefix?: string;
}

export interface ServeOptions {
  readonly port?: number;
  readonly hostname?: string;
  readonly proxy?: TrustProxyConfig;
}

export const REVIEW_API_BODY_LIMIT = 16 * 1024;

interface ReviewApiTransport {
  readonly secure: boolean;
  readonly loopback: boolean;
  readonly duplicateAuthorization: boolean;
  readonly clientAddress?: string;
}

const reviewApiTransports = new WeakMap<Request, ReviewApiTransport>();

export function getReviewApiTransport(request: Request): ReviewApiTransport {
  return reviewApiTransports.get(request) ?? {
    secure: new URL(request.url).protocol === "https:", loopback: false, duplicateAuthorization: false,
  };
}

class ReviewApiBodyTooLarge extends Error {}

function isReviewApiPath(url: string): boolean {
  const path = new URL(url).pathname;
  try {
    return /\/api\/v1\/workspaces\/[^/]+\/reviews(?:\/.*)?$/u.test(decodeURI(path));
  } catch {
    return false;
  }
}

function collectBody(req: IncomingMessage, limit?: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const onData = (chunk: Buffer) => {
      bytes += chunk.length;
      if (limit !== undefined && bytes > limit) {
        chunks.length = 0;
        req.off("data", onData);
        reject(new ReviewApiBodyTooLarge());
      } else {
        chunks.push(chunk);
      }
    };
    req.on("data", onData);
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
  });
}

function isPrivateIp(ip: string): boolean {
  if (ip === "::1" || ip === "127.0.0.1" || ip === "::ffff:127.0.0.1") return true;
  if (ip.startsWith("10.")) return true;
  if (ip.startsWith("192.168.")) return true;
  const parts = ip.split(".");
  if (parts.length === 4) {
    const first = Number(parts[0]);
    const second = Number(parts[1]);
    if (first === 172 && second >= 16 && second <= 31) return true;
  }
  return false;
}

function isLoopbackIp(ip: string): boolean {
  return ip === "::1" || ip === "127.0.0.1" || ip === "::ffff:127.0.0.1";
}

function isLinkLocalIp(ip: string): boolean {
  if (ip.startsWith("169.254.")) return true;
  if (ip.startsWith("fe80:") || ip.startsWith("fe80.")) return true;
  return false;
}

function isUniqueLocalIp(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  return false;
}

function ipMatchesCidr(ip: string, cidr: string): boolean {
  const normalizedIp = ip.includes(":") && ip.startsWith("::ffff:")
    ? ip.slice("::ffff:".length)
    : ip;
  const slashIndex = cidr.indexOf("/");
  if (slashIndex === -1) return normalizedIp === cidr;
  const network = cidr.slice(0, slashIndex);
  const bitsStr = cidr.slice(slashIndex + 1);
  const bits = Number(bitsStr);
  if (!isIPv4(normalizedIp) || !isIPv4(network) || !/^\d{1,2}$/u.test(bitsStr) || bits > 32) return false;
  const ipParts = normalizedIp.split(".").map(Number);
  const netParts = network.split(".").map(Number);
  if (ipParts.length !== 4 || netParts.length !== 4) return false;
  const ipNum = ((ipParts[0] ?? 0) << 24) | ((ipParts[1] ?? 0) << 16) | ((ipParts[2] ?? 0) << 8) | (ipParts[3] ?? 0);
  const netNum = ((netParts[0] ?? 0) << 24) | ((netParts[1] ?? 0) << 16) | ((netParts[2] ?? 0) << 8) | (netParts[3] ?? 0);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((ipNum >>> 0) & mask) === ((netNum >>> 0) & mask);
}

function isTrustedProxy(remoteAddress: string | undefined, trustProxy: TrustProxyConfig["trustProxy"]): boolean {
  if (trustProxy === false) return false;
  if (trustProxy === true) return true;
  if (!remoteAddress) return false;
  if (trustProxy === "loopback") return isLoopbackIp(remoteAddress);
  if (trustProxy === "linklocal") return isLinkLocalIp(remoteAddress) || isLoopbackIp(remoteAddress);
  if (trustProxy === "uniquelocal") return isUniqueLocalIp(remoteAddress) || isLoopbackIp(remoteAddress);
  if (Array.isArray(trustProxy)) return trustProxy.some((cidr) => ipMatchesCidr(remoteAddress, cidr));
  return false;
}

function reviewClientAddress(peer: string | undefined, forwarded: string[] | undefined, proxy: TrustProxyConfig | undefined): string | undefined {
  const chain = forwarded?.length === 1 ? forwarded[0]?.split(",").map(address => address.trim()) : undefined;
  let client = peer;
  if (peer && proxy && chain && chain.length <= 16 && chain.every(address => isIP(address) !== 0) &&
      isTrustedProxy(peer, proxy.trustProxy)) {
    // With an unrestricted proxy setting accept only the adjacent proxy hop.
    client = proxy.trustProxy === true ? chain.at(-1) :
      [...chain].reverse().find(address => !isTrustedProxy(address, proxy.trustProxy)) ?? chain[0];
  }
  if (!client) return undefined;
  const address = client.split("%", 1)[0]!.toLowerCase();
  if (address.startsWith("::ffff:") && isIPv4(address.slice(7))) return address.slice(7);
  return isIP(address) === 6 ? new URL(`http://[${address}]/`).hostname.slice(1, -1) : address;
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function extractHostPort(hostHeader: string): { host: string; port: string | undefined } {
  const bracketClose = hostHeader.indexOf("]");
  if (bracketClose !== -1) {
    const colonAfter = hostHeader.indexOf(":", bracketClose);
    if (colonAfter !== -1) {
      return { host: hostHeader.slice(0, colonAfter), port: hostHeader.slice(colonAfter + 1) };
    }
    return { host: hostHeader, port: undefined };
  }
  const colonIndex = hostHeader.lastIndexOf(":");
  if (colonIndex !== -1) {
    const afterColon = hostHeader.slice(colonIndex + 1);
    if (/^\d+$/.test(afterColon)) {
      return { host: hostHeader.slice(0, colonIndex), port: afterColon };
    }
  }
  return { host: hostHeader, port: undefined };
}

function resolveEffectiveBaseUrl(
  proxyConfig: TrustProxyConfig,
  headers: Record<string, string | string[] | undefined>,
): URL | undefined {
  if (proxyConfig.baseUrl) {
    try {
      return new URL(proxyConfig.baseUrl);
    } catch {
      return undefined;
    }
  }

  const proto =
    firstHeaderValue(headers["x-forwarded-proto"])
    ?? firstHeaderValue(headers["x-forwarded-scheme"]);

  const forwardedHost =
    firstHeaderValue(headers["x-forwarded-host"])
    ?? firstHeaderValue(headers["host"]);

  if (!proto && !forwardedHost) return undefined;

  const scheme = proto ?? "https";
  const rawHost = forwardedHost ?? "localhost";
  const forwardedPort = firstHeaderValue(headers["x-forwarded-port"]);
  const { host, port: hostPort } = extractHostPort(rawHost);
  const port = hostPort ?? (/^\d+$/u.test(forwardedPort ?? "") ? forwardedPort : undefined);

  let origin: string;
  if (port) {
    const isStandard = (scheme === "https" && port === "443") || (scheme === "http" && port === "80");
    origin = isStandard ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
  } else {
    origin = `${scheme}://${host}`;
  }

  const prefix =
    proxyConfig.pathPrefix
    ?? firstHeaderValue(headers["x-forwarded-prefix"])
    ?? "";

  try {
    return new URL(prefix || "/", origin);
  } catch {
    return undefined;
  }
}

async function toWebRequest(
  req: IncomingMessage,
  hostname: string,
  proxyConfig: TrustProxyConfig | undefined,
): Promise<Request> {
  const remoteAddress = req.socket.remoteAddress;
  const encrypted = (req.socket as { encrypted?: boolean }).encrypted === true;
  const trustedProxy = proxyConfig && isTrustedProxy(remoteAddress, proxyConfig.trustProxy);
  const effectiveBaseUrl = trustedProxy ? resolveEffectiveBaseUrl(proxyConfig, req.headers) : undefined;
  const origin = effectiveBaseUrl?.origin ?? `${encrypted ? "https" : "http"}://${hostname}`;
  const url = `${origin}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value !== undefined) {
      headers.set(key, Array.isArray(value) ? value.join(", ") : String(value));
    }
  }

  const reviewApi = isReviewApiPath(url);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  if (hasBody && reviewApi && Number(req.headers["content-length"]) > REVIEW_API_BODY_LIMIT) {
    throw new ReviewApiBodyTooLarge();
  }
  const body = hasBody ? await collectBody(req, reviewApi ? REVIEW_API_BODY_LIMIT : undefined) : undefined;
  const request = new Request(url, { method: req.method ?? "GET", headers, ...(body ? { body } : {}) });
  const forwarded = req.headersDistinct["x-forwarded-proto"];
  const clientAddress = reviewApi ? reviewClientAddress(remoteAddress, req.headersDistinct["x-forwarded-for"], proxyConfig) : undefined;
  reviewApiTransports.set(request, {
    secure: encrypted || (trustedProxy === true && forwarded?.length === 1 && forwarded[0] === "https"),
    loopback: remoteAddress !== undefined && isLoopbackIp(remoteAddress),
    duplicateAuthorization: (req.headersDistinct.authorization?.length ?? 0) > 1,
    ...(clientAddress === undefined ? {} : { clientAddress }),
  });
  return request;
}

async function sendResponse(res: ServerResponse, webResponse: Response): Promise<void> {
  res.statusCode = webResponse.status;

  webResponse.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });

  if (!webResponse.body) {
    res.end();
    return;
  }

  const reader = (webResponse.body as ReadableStream).getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } finally {
    reader.releaseLock();
  }

  res.end();
}

export function serve(app: Hono, options: ServeOptions = {}): Server {
  const port = options.port ?? 8080;
  const hostname = options.hostname ?? "0.0.0.0";

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const request = await toWebRequest(req, hostname, options.proxy);
      const response = await app.fetch(request);
      await sendResponse(res, response);
    } catch (error) {
      if (error instanceof ReviewApiBodyTooLarge) {
        res.writeHead(413, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
        res.end(JSON.stringify({ error: { code: "request_too_large" } }));
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "internal_server_error", message }));
    }
  });

  server.listen(port, hostname);
  return server;
}

export function serveAsync(app: Hono, options: ServeOptions = {}): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = serve(app, options);
    server.on("listening", () => resolve(server));
    server.on("error", reject);
  });
}

export {
  isTrustedProxy,
  resolveEffectiveBaseUrl,
  extractHostPort,
  isLoopbackIp,
  isPrivateIp,
  isLinkLocalIp,
  isUniqueLocalIp,
  ipMatchesCidr,
};
