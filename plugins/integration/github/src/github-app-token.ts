import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const JWT_SKEW_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 540;
const TOKEN_REFRESH_LEAD_MS = 5 * 60 * 1000;

async function withBoundedRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = (err as { readonly status?: number } | undefined)?.status;
      if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw err;
      }
      if (attempt < maxAttempts) {
        await new Promise<void>((r) => setTimeout(r, 25 * attempt));
      }
    }
  }
  throw lastErr;
}

export interface GithubAppTokenServiceOptions {
  readonly appId?: string;
  readonly clientId?: string;
  readonly privateKey: string;
  readonly installationId?: number;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
}

interface CachedToken {
  readonly token: string;
  readonly expiresAt: Date;
}

/**
 * GitHub App RS256 JWT -> installation access token issuer and cache
 * (migrated from legacy `packages/server/src/github-app-token.ts` into `@aicr/plugin-integration-github`).
 */
export class GithubAppTokenService {
  private readonly issuer: string;
  private readonly privateKey: string;
  private readonly installationId: number | undefined;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly tokenCache = new Map<number, CachedToken>();
  private readonly installationCache = new Map<string, number>();
  private readonly inflightTokens = new Map<number, Promise<string>>();
  private readonly inflightInstallations = new Map<string, Promise<number>>();

  constructor(options: GithubAppTokenServiceOptions) {
    const issuer = options.appId ?? options.clientId;
    if (!issuer) throw new TypeError("GithubAppTokenService requires appId or clientId.");
    if (!options.privateKey) throw new TypeError("GithubAppTokenService requires a private key.");
    this.issuer = String(issuer);
    this.privateKey = options.privateKey;
    this.installationId = options.installationId;
    this.apiBaseUrl = resolveGithubApiBaseUrl(options.baseUrl);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  async getInstallationToken(installationId: number): Promise<string> {
    const cached = this.tokenCache.get(installationId);
    if (cached && cached.expiresAt.getTime() - this.now().getTime() > TOKEN_REFRESH_LEAD_MS) {
      return cached.token;
    }
    const inflight = this.inflightTokens.get(installationId);
    if (inflight) return inflight;
    const promise = this.fetchInstallationToken(installationId);
    this.inflightTokens.set(installationId, promise);
    try {
      return await promise;
    } finally {
      this.inflightTokens.delete(installationId);
    }
  }

  async resolveInstallationId(owner: string, repo: string): Promise<number> {
    const cacheKey = `${owner}/${repo}`;
    const cached = this.installationCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const inflight = this.inflightInstallations.get(cacheKey);
    if (inflight) return inflight;
    const promise = this.fetchInstallationId(owner, repo);
    this.inflightInstallations.set(cacheKey, promise);
    try {
      const id = await promise;
      this.installationCache.set(cacheKey, id);
      return id;
    } finally {
      this.inflightInstallations.delete(cacheKey);
    }
  }

  async getInstallationTokenForRepo(owner: string, repo: string): Promise<string> {
    const installationId =
      this.installationId !== undefined && Number.isFinite(this.installationId)
        ? this.installationId
        : await this.resolveInstallationId(owner, repo);
    return this.getInstallationToken(installationId);
  }

  evict(installationId?: number): void {
    if (installationId !== undefined) this.tokenCache.delete(installationId);
    else {
      this.tokenCache.clear();
      this.installationCache.clear();
    }
  }

  private signAppJwt(): string {
    const iat = Math.floor(this.now().getTime() / 1000) - JWT_SKEW_SECONDS;
    const exp = iat + JWT_LIFETIME_SECONDS;
    const signingInput = `${base64urlJson({ alg: "RS256", typ: "JWT" })}.${base64urlJson({ iat, exp, iss: this.issuer })}`;
    const sign = createSign("RSA-SHA256");
    sign.update(signingInput);
    sign.end();
    return `${signingInput}.${sign.sign(this.privateKey).toString("base64url")}`;
  }

  private async fetchInstallationToken(installationId: number): Promise<string> {
    return withBoundedRetry(async () => {
      const jwt = this.signAppJwt();
      const resp = await this.fetchImpl(`${this.apiBaseUrl}/app/installations/${installationId}/access_tokens`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
        },
      });
      if (!resp.ok) {
        await resp.text();
        throw mapGithubAppError(resp.status, installationId);
      }
      const body = (await resp.json()) as { readonly token?: string; readonly expires_at?: string };
      if (!body.token) throw new Error(`GitHub App installation token missing for ${installationId}`);
      if (body.expires_at) {
        this.tokenCache.set(installationId, { token: body.token, expiresAt: new Date(body.expires_at) });
      }
      return body.token;
    });
  }

  private async fetchInstallationId(owner: string, repo: string): Promise<number> {
    return withBoundedRetry(async () => {
      const jwt = this.signAppJwt();
      const resp = await this.fetchImpl(`${this.apiBaseUrl}/repos/${owner}/${repo}/installation`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": GITHUB_API_VERSION,
        },
      });
      if (!resp.ok) {
        await resp.text();
        throw mapGithubAppError(resp.status, undefined, owner, repo);
      }
      const body = (await resp.json()) as { readonly id?: number };
      if (typeof body.id !== "number") throw new Error(`Missing installation id for ${owner}/${repo}`);
      return body.id;
    });
  }
}

export function resolveGithubApiBaseUrl(baseUrl: string | undefined): string {
  if (!baseUrl) return GITHUB_API_BASE;
  const normalized = baseUrl.replace(/\/+$/u, "");
  if (normalized === "https://github.com" || normalized === "http://github.com" || normalized === GITHUB_API_BASE) {
    return GITHUB_API_BASE;
  }
  return /\/api\/v3$/u.test(normalized) ? normalized : `${normalized}/api/v3`;
}

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function mapGithubAppError(status: number, installationId: number | undefined, owner?: string, repo?: string): Error {
  const target = owner && repo ? `${owner}/${repo}` : `installation ${installationId}`;
  const err = new Error(`GitHub App API error (${status}) for ${target}`);
  (err as Error & { status?: number }).status = status;
  return err;
}

export function decodePrivateKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("-----BEGIN")) return trimmed;
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
    if (decoded.startsWith("-----BEGIN")) return decoded;
  } catch {
    // fall through
  }
  return trimmed;
}

export async function resolvePrivateKey(
  privateKeyEnv: string | undefined,
  privateKeyPath: string | undefined,
  resolveEnv: (name: string) => string | undefined,
  privateKeyLiteral?: string,
): Promise<string> {
  if (privateKeyLiteral) return decodePrivateKey(privateKeyLiteral);
  if (privateKeyEnv) {
    const raw = resolveEnv(privateKeyEnv);
    if (!raw) throw new Error(`GitHub App private_key_env "${privateKeyEnv}" is not set.`);
    return decodePrivateKey(raw);
  }
  if (privateKeyPath) return decodePrivateKey(await readFile(privateKeyPath, "utf8"));
  throw new Error("GitHub App auth requires private_key, private_key_env or private_key_path.");
}
