import { BUILTIN_SEARCH_TRANSPORTS, type AgentWebSearchOptions, type BuiltinSearchProvider } from "@aicr/agents";

const MAX_REQUESTS = 12;
const MAX_QUERY_CHARS = 8_192;
const MAX_RESPONSE_BYTES = 512 * 1024;

export function createBuiltinSearchBroker(options: AgentWebSearchOptions | undefined, runSignal: AbortSignal) {
  if (!options?.enabled) return undefined;
  const supported = Object.keys(BUILTIN_SEARCH_TRANSPORTS) as BuiltinSearchProvider[];
  const excluded = new Set(options.exclude ?? []);
  const providerOrder = options.providers ?? supported;
  const selected = new Map<BuiltinSearchProvider, string>();
  for (const provider of providerOrder) {
    if (excluded.has(provider) || !supported.includes(provider as BuiltinSearchProvider)) continue;
    const value = options.credentials?.[provider];
    const key = (typeof value === "string" ? process.env[value] : value?.value)?.trim();
    if (key && /^[\x21-\x7e]{1,512}$/u.test(key)) selected.set(provider as BuiltinSearchProvider, key);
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
      const key = selected.get(provider)!;
      const endpoint = BUILTIN_SEARCH_TRANSPORTS[provider];
      const url = new URL(endpoint.url);
      const headers = new Headers({ accept: "application/json", [endpoint.header]: provider === "tavily" ? `Bearer ${key}` : key });
      let body: string | undefined;
      if (endpoint.method === "GET") {
        if (typeof frame.query !== "string" || frame.query.length > MAX_QUERY_CHARS) throw new Error("Invalid search query.");
        const params = new URLSearchParams(frame.query);
        if ([...params.keys()].some(name => !["q", "count", "freshness"].includes(name)) || !params.get("q")) {
          throw new Error("Invalid web search parameters.");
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
      const encodedKey = JSON.stringify(key).slice(1, -1);
      const text = Buffer.concat(chunks, bytes).toString("utf8");
      return { status: 200, body: text.replaceAll(encodedKey, "[redacted]").replaceAll(key, "[redacted]") };
    },
  };
}
