export const BUILTIN_AGENT_PROTOCOL_VERSION = 1;
export const BUILTIN_STAGE_PROTOCOL_VERSION = 2;
export interface BuiltinStageInstructions {
  readonly role: "planner" | "replan" | "execute" | "verify" | "review" | "summary" | "memory_extraction";
  readonly promptVersion: string;
  readonly systemInstructions: string;
}

export function isBuiltinStageInstructions(value: unknown): value is BuiltinStageInstructions {
  if (!value || typeof value !== "object" || !("role" in value) || !("promptVersion" in value) || !("systemInstructions" in value))
    return false;
  return typeof value.role === "string" && ["planner", "replan", "execute", "verify", "review", "summary", "memory_extraction"].includes(value.role) &&
    typeof value.promptVersion === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(value.promptVersion) &&
    typeof value.systemInstructions === "string" && value.systemInstructions.trim().length > 0 &&
    Buffer.byteLength(value.systemInstructions) <= 32_768;
}
export const BUILTIN_SEARXNG_ORIGIN = "http://127.0.0.1:1";
export const BUILTIN_SEARCH_TRANSPORTS = {
  brave: { url: "https://api.search.brave.com/res/v1/web/search", method: "GET", header: "x-subscription-token", keyField: "braveApiKey" },
  exa: { url: "https://api.exa.ai/search", method: "POST", header: "x-api-key", keyField: "exaApiKey" },
  tavily: { url: "https://api.tavily.com/search", method: "POST", header: "authorization", keyField: "tavilyApiKey" },
  searxng: { url: `${BUILTIN_SEARXNG_ORIGIN}/search`, method: "GET" },
} as const;
export type BuiltinSearchProvider = keyof typeof BUILTIN_SEARCH_TRANSPORTS;
const BUILTIN_MODEL_ORIGIN = "http://aicr-builtin.invalid";
export const BUILTIN_MODEL_PROTOCOLS = {
  "openai-completions": { baseUrl: `${BUILTIN_MODEL_ORIGIN}/v1`, requestUrl: `${BUILTIN_MODEL_ORIGIN}/v1/chat/completions` },
  "openai-responses": { baseUrl: `${BUILTIN_MODEL_ORIGIN}/v1`, requestUrl: `${BUILTIN_MODEL_ORIGIN}/v1/responses` },
  "anthropic-messages": { baseUrl: BUILTIN_MODEL_ORIGIN, requestUrl: `${BUILTIN_MODEL_ORIGIN}/v1/messages?beta=true` },
  "google-generative-ai": { baseUrl: `${BUILTIN_MODEL_ORIGIN}/v1beta` },
  "bedrock-converse-stream": { baseUrl: BUILTIN_MODEL_ORIGIN, requestUrl: `${BUILTIN_MODEL_ORIGIN}/v1/bedrock/converse-stream` },
} as const;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export type BuiltinFrame = { readonly type: string } & Readonly<Record<string, unknown>>;

export function encodeBuiltinFrame(frame: BuiltinFrame): string {
  const line = JSON.stringify(frame);
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw new Error("Built-in agent frame exceeds the transport limit.");
  return `${line}\n`;
}

export function createBuiltinFrameReader(onFrame: (frame: BuiltinFrame) => void) {
  let parts: string[] = [];
  let bytes = 0;
  return {
    push(chunk: string) {
      const lines = chunk.split("\n");
      for (const [index, line] of lines.entries()) {
        bytes += Buffer.byteLength(line);
        if (bytes > MAX_FRAME_BYTES) throw new Error("Built-in agent frame exceeds the transport limit.");
        if (line !== "") parts.push(line);
        if (index === lines.length - 1) break;
        const value: unknown = JSON.parse(parts.join(""));
        parts = [];
        bytes = 0;
        if (value === null || typeof value !== "object" || !("type" in value) || typeof value.type !== "string") {
          throw new Error("Built-in agent received an invalid frame.");
        }
        onFrame(value as BuiltinFrame);
      }
    },
    finish() {
      if (bytes !== 0) throw new Error("Built-in agent frame was truncated.");
    },
  };
}

export interface BuiltinToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface BuiltinSessionCheckpoint {
  readonly file: string;
  readonly leafId: string;
}

export interface BuiltinPiPackage {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly platform: string;
  readonly resources: Readonly<Partial<Record<"extensions" | "skills" | "prompts" | "themes", readonly string[] | undefined>>>;
}

export const BUILTIN_LENS_MOUNT = "/workspace/pi-lens-source";

export interface BuiltinLensInput {
  readonly root: string;
  readonly paths: readonly string[];
  readonly revision: string;
}

export function isBuiltinSessionCheckpoint(value: unknown): value is BuiltinSessionCheckpoint {
  return typeof value === "object" && value !== null && "file" in value && "leafId" in value &&
    typeof value.file === "string" && /^[\dTZ-]+_[\da-f-]+\.jsonl$/iu.test(value.file) &&
    typeof value.leafId === "string" && /^[\da-f]{8}$/iu.test(value.leafId);
}

export type BuiltinControlAction = "steer" | "follow_up";
export type BuiltinControlDisposition = "queued" | "handled" | "rejected" | "closed" | "busy" | "unknown";

export function isBuiltinControlText(text: unknown): text is string {
  return typeof text === "string" && text.trim().length > 0 && !text.trimStart().startsWith("/") &&
    !/\0/u.test(text) && Buffer.byteLength(text) <= 8192;
}

export interface BuiltinStartFrame extends BuiltinFrame {
  readonly type: "start";
  readonly version: typeof BUILTIN_AGENT_PROTOCOL_VERSION | typeof BUILTIN_STAGE_PROTOCOL_VERSION;
  readonly stage?: BuiltinStageInstructions;
  readonly task: string;
  readonly hostControls?: boolean;
  readonly providerId: string;
  readonly modelId: string;
  readonly api: keyof typeof BUILTIN_MODEL_PROTOCOLS;
  readonly copilot?: true;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly reasoning: boolean;
  readonly thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "max";
  readonly supportsVision: boolean;
  readonly compaction?: { readonly auto: boolean; readonly triggerTokens: number; readonly prune?: boolean };
  readonly tools: readonly BuiltinToolDescriptor[];
  readonly search?: { readonly providers: readonly BuiltinSearchProvider[] };
  readonly delegateEvidence?: boolean;
  readonly lens?: BuiltinLensInput;
  readonly packages?: readonly BuiltinPiPackage[];
  readonly checkpoint?: BuiltinSessionCheckpoint;
}
