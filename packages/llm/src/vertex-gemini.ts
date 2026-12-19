import type { GoogleAuth } from "google-auth-library";

import { buildGoogleBody, extractGoogleContent, extractGoogleFinishReason, extractGoogleUsage } from "./google-ai-studio.js";
import { dispatchDirectModelRequest, LlmProviderError, type ChatCompletionClient, type ModelSpec } from "./index.js";

const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const PROJECT = /^[a-z0-9][a-z0-9.:-]{0,127}$/iu;
const LOCATION = /^(?:global|[a-z]+(?:-[a-z0-9]+)+)$/u;
const MODEL = /^[a-z0-9][a-z0-9._@-]{0,191}$/iu;
const MANAGED_HEADERS = new Set(["authorization", "content-type", "host", "proxy-authorization", "x-goog-api-key"]);
const credentialsByModel = new WeakMap<ModelSpec, Promise<GoogleAuth>>();

export function vertexModelId(value: string): string {
  return value.replace(/^(?:publishers\/google\/)?models\//u, "");
}

function vertexEndpoint(model: ModelSpec, stream: boolean): URL {
  const { vertexProject, vertexLocation } = model;
  const id = vertexModelId(model.modelId);
  if (!vertexProject || !PROJECT.test(vertexProject) || !vertexLocation || !LOCATION.test(vertexLocation) || !MODEL.test(id)) {
    throw new TypeError("Vertex Gemini requires a project, location, and a Google publisher model.");
  }
  const host = vertexLocation === "global" ? "aiplatform.googleapis.com" : `${vertexLocation}-aiplatform.googleapis.com`;
  const origin = `https://${host}`;
  if (model.baseUrl) {
    const base = new URL(model.baseUrl);
    if (base.origin !== origin || !["/", "/v1", "/v1/"].includes(base.pathname) || base.username || base.password || base.search || base.hash) {
      throw new TypeError("Vertex credentials require the Google API endpoint for the configured location.");
    }
  }
  const operation = stream ? "streamGenerateContent" : "generateContent";
  const endpoint = new URL(`/v1/projects/${encodeURIComponent(vertexProject)}/locations/${vertexLocation}/publishers/google/models/${encodeURIComponent(id)}:${operation}`, origin);
  if (stream) endpoint.searchParams.set("alt", "sse");
  return endpoint;
}

function credential(model: ModelSpec): Promise<GoogleAuth> {
  const cached = credentialsByModel.get(model);
  if (cached) return cached;
  const configuredPath = model.googleApplicationCredentials ??
    (model.googleApplicationCredentialsEnv ? process.env[model.googleApplicationCredentialsEnv] : undefined);
  if (model.googleApplicationCredentialsEnv && !configuredPath) {
    throw new LlmProviderError(`Missing Vertex credentials environment variable: ${model.googleApplicationCredentialsEnv}`);
  }
  const auth = import("google-auth-library").then(({ GoogleAuth: Auth }) =>
    new Auth({ scopes: [CLOUD_PLATFORM_SCOPE], ...(configuredPath ? { keyFilename: configuredPath } : {}) }));
  credentialsByModel.set(model, auth);
  return auth;
}

async function authorizeVertex(model: ModelSpec, signal: AbortSignal): Promise<string> {
  const auth = await credential(model);
  signal.throwIfAborted();
  let removeAbortListener = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
  });
  try {
    const token = await Promise.race([auth.getAccessToken(), aborted]);
    if (!token || /\s/u.test(token)) throw new Error("Invalid Vertex access token.");
    return token;
  } catch {
    signal.throwIfAborted();
    throw new LlmProviderError("The host could not obtain a Google access token for Vertex Gemini.");
  } finally {
    removeAbortListener();
  }
}

export async function requestVertexGemini(model: ModelSpec, body: Readonly<Record<string, unknown>>, stream: boolean,
  signal?: AbortSignal, dispatch: typeof fetch = fetch): Promise<Response> {
  const endpoint = vertexEndpoint(model, stream);
  if (!Array.isArray(body.contents)) throw new TypeError("Invalid Vertex Gemini model contents.");
  const headers = new Headers({ "content-type": "application/json" });
  for (const [name, value] of Object.entries(model.extraHeaders ?? {})) {
    if (MANAGED_HEADERS.has(name.toLowerCase())) throw new TypeError("Vertex request headers cannot override authentication or destination.");
    headers.set(name, value);
  }
  const limit = AbortSignal.timeout(model.timeoutMs ?? 60_000);
  const requestSignal = signal ? AbortSignal.any([signal, limit]) : limit;
  headers.set("authorization", `Bearer ${await authorizeVertex(model, requestSignal)}`);
  requestSignal.throwIfAborted();
  return dispatch(endpoint, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: requestSignal });
}

export function createVertexGeminiChatClient(): ChatCompletionClient {
  return {
    async complete(input) {
      const response = await requestVertexGemini(input.model, buildGoogleBody(input), false, input.signal,
        (url, options) => dispatchDirectModelRequest(input, () => fetch(url, options)));
      if (!response.ok) {
        const retryAfter = response.headers.get("retry-after");
        throw new LlmProviderError(`Vertex Gemini returned ${response.status}.`, { status: response.status,
          ...(retryAfter ? { retryAfter } : {}), responseBody: await response.text() });
      }
      const raw: unknown = await response.json();
      const usage = extractGoogleUsage(raw);
      const finishReason = extractGoogleFinishReason(raw);
      return { providerId: input.model.providerId, modelId: input.model.modelId, ...extractGoogleContent(raw),
        ...(finishReason ? { finishReason } : {}), ...(usage ? { usage } : {}), raw };
    },
  };
}
