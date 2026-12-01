import { BUILTIN_SEARCH_TRANSPORTS, type AgentWebSearchOptions, type BuiltinSearchProvider } from "@aicr/agents";

const MAX_REQUESTS = 12;
const MAX_QUERY_CHARS = 8_192;
const MAX_RESPONSE_BYTES = 512 * 1024;

interface SearchEndpoint {
  readonly url: URL;
  readonly method: "GET" | "POST";
  readonly headers: Headers;
  readonly secrets: readonly string[];
}

function credential(options: AgentWebSearchOptions, name: string): string | undefined {
  const value = options.credentials?.[name];
  const secret = (typeof value === "string" ? process.env[value] : value?.value)?.trim();
  return secret && /^[\x21-\x7e]{1,512}$/u.test(secret) ? secret : undefined;
}

function searxngEndpoint(options: AgentWebSearchOptions): SearchEndpoint | undefined {
  const config = options.searxng;
  if (!config?.endpoint) return undefined;
  let url: URL;
  try { url = new URL(config.endpoint); } catch { return undefined; }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username || url.password || url.search || url.hash) return undefined;
  const path = url.pathname.replace(/\/+$/u, "");
  url.pathname = path.endsWith("/search") ? path : `${path}/search`;
  const token = credential(options, "searxng_token");
  const user = credential(options, "searxng_basic_username");
  const password = credential(options, "searxng_basic_password");
  const wantsToken = options.credentials?.searxng_token !== undefined;
  const wantsBasic = options.credentials?.searxng_basic_username !== undefined || options.credentials?.searxng_basic_password !== undefined;
  if (wantsToken && (!token || wantsBasic)) return undefined;
  if (wantsBasic && (!user || user.includes(":") || !password)) return undefined;
  const headers = new Headers({ accept: "application/json" });
  const secrets: string[] = [];
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
    secrets.push(token);
  } else if (user && password) {
    const encoded = Buffer.from(`${user}:${password}`).toString("base64");
    headers.set("authorization", `Basic ${encoded}`);
    secrets.push(encoded, password);
  }
  return { url, method: "GET", headers, secrets };
}

export function createBuiltinSearchBroker(options: AgentWebSearchOptions | undefined, runSignal: AbortSignal) {
  if (!options?.enabled) return undefined;
  const supported = Object.keys(BUILTIN_SEARCH_TRANSPORTS) as BuiltinSearchProvider[];
  const excluded = new Set(options.exclude ?? []);
  const providerOrder = options.providers ?? supported;
  const selected = new Map<BuiltinSearchProvider, SearchEndpoint>();
  for (const provider of providerOrder) {
    if (excluded.has(provider) || !supported.includes(provider as BuiltinSearchProvider)) continue;
    const id = provider as BuiltinSearchProvider;
    if (id === "searxng") {
      const endpoint = searxngEndpoint(options);
      if (endpoint) selected.set(id, endpoint);
      continue;
    }
    const transport = BUILTIN_SEARCH_TRANSPORTS[id];
    const key = credential(options, id);
    if (key) selected.set(id, {
      url: new URL(transport.url), method: transport.method, secrets: [key],
      headers: new Headers({ accept: "application/json", [transport.header]: id === "tavily" ? `Bearer ${key}` : key }),
    });
  }
  if (selected.size === 0) return undefined;
  let remaining = MAX_REQUESTS;
  return {
    providers: [...selected.keys()],
    async request(frame: Readonly<Record<string, unknown>>) {
      if (typeof frame.provider !== "string" || !selected.has(frame.provider as BuiltinSearchProvider)) {
        throw new Error("Search provider is not permitted for this review.");
      }
      const provider = frame.provider as BuiltinSearchProvider;
      const endpoint = selected.get(provider)!;
      const url = new URL(endpoint.url);
      const headers = new Headers(endpoint.headers);
      let body: string | undefined;
      if (endpoint.method === "GET") {
        if (typeof frame.query !== "string" || frame.query.length > MAX_QUERY_CHARS) throw new Error("Invalid search query.");
        const params = new URLSearchParams(frame.query);
        const allowed = provider === "searxng" ? ["q", "format", "time_range"] : ["q", "count", "freshness"];
        if ([...params.keys()].some(name => !allowed.includes(name)) || params.getAll("q").length !== 1 || !params.get("q")?.trim()) {
          throw new Error("Invalid web search parameters.");
        }
        if (provider === "searxng") {
          const timeRange = params.get("time_range");
          if (timeRange !== null && !["day", "week", "month", "year"].includes(timeRange)) throw new Error("Invalid web search time range.");
          params.set("format", "json");
          for (const name of ["categories", "engines", "language", "safesearch"] as const) {
            const value = options.searxng?.[name];
            if (value !== undefined) params.set(name, String(value));
          }
        }
        url.search = params.toString();
      } else {
        if (typeof frame.body !== "string" || Buffer.byteLength(frame.body) > MAX_QUERY_CHARS) throw new Error("Invalid search body.");
        const payload: unknown = JSON.parse(frame.body);
        if (!payload || typeof payload !== "object" || !("query" in payload) || typeof payload.query !== "string" || !payload.query.trim()) {
          throw new Error("Invalid web search body.");
        }
        body = frame.body;
        headers.set("content-type", "application/json");
      }
      runSignal.throwIfAborted();
      if (remaining <= 0) throw new Error("Search request limit reached.");
      remaining--;
      const timeout = AbortSignal.timeout((options.timeoutSeconds ?? 15) * 1000);
      const response = await fetch(url, { method: endpoint.method, headers, redirect: "error",
        signal: AbortSignal.any([runSignal, timeout]), ...(body === undefined ? {} : { body }) });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
        return { status, body: '{"error":"Configured search provider request failed."}' };
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) throw new Error("Configured search response exceeds the limit.");
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      let text = Buffer.concat(chunks, bytes).toString("utf8");
      for (const secret of endpoint.secrets) {
        const escaped = JSON.stringify(secret).slice(1, -1);
        text = text.replaceAll(escaped, "[redacted]").replaceAll(secret, "[redacted]");
      }
      return { status: 200, body: text };
    },
  };
}
