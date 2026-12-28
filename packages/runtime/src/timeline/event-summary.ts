import { createHash } from "node:crypto";

import type { TimelineSummary } from "@aicr/plugin-sdk/contracts/live";

type RecordValue = Record<string, unknown>;
type Summary = { -readonly [K in keyof TimelineSummary]: TimelineSummary[K] };
const object = (value: unknown): RecordValue =>
  typeof value === "object" && value && !Array.isArray(value) ? value as RecordValue : {};
const identifier = (v: unknown): string =>
  typeof v === "string" && /^[\w.:-][\w:/.-]{0,95}$/u.test(v) ? v : "";
const callKey = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 20);

function parse(value: unknown) {
  if (typeof value !== "string") return object(value);
  try { return object(JSON.parse(value)); } catch { return {}; }
}

function metric(out: Summary, field: keyof Summary, value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && (value >= 0 || field === "exitCode")) {
    Object.assign(out, { [field]: value });
  }
}

// Only project short repository paths and simple search terms. Never carry
// command arguments, snippets, result text, URLs or arbitrary plugin fields.
function targetOf(tool: string, args: RecordValue): string {
  function term(value: unknown, pattern: RegExp) {
    return typeof value === "string" && value.length <= 160 && pattern.test(value) &&
      !/(?:password|secret|token|api[_-]?key|credential|bearer|[\da-zA-Z_-]{44,})/iu.test(value) ? value : "";
  }
  const path = term(args.path ?? args.file ?? args.pathPrefix, /^[\p{L}\p{N}_ .@+-][\p{L}\p{N}_ .@+/-]*$/u);
  if (/(?:search|grep|find)/iu.test(tool)) {
    return [term(args.query ?? args.pattern, /^[\p{L}\p{N}_ .:+/-]+$/u), path].filter(Boolean).join(" · ");
  }
  if (/(?:command|exec|bash|shell)/iu.test(tool)) {
    const command = args.command ?? args.cmd;
    if (typeof command !== "string") return "";
    return /^(?:git (?:diff|show|status|log|blame)|rg|grep|ls|cat|pnpm|npm|node|python3?|go|cargo)(?=\s|$)/u.exec(command.trim())?.[0] ?? "";
  }
  if (tool === "aicr.activate_skill" && Array.isArray(args.ids)) return args.ids.slice(0, 3).map(identifier).filter(Boolean).join(", ");
  if (!path || !/(?:read|file|context|blame|problem|check)/iu.test(tool)) return "";
  const start = args.startLine ?? args.line ?? args.offset;
  if (typeof start !== "number" || !Number.isSafeInteger(start)) return path;
  const end = args.endLine ?? (typeof args.limit === "number" ? start + args.limit - 1 : undefined);
  return path + ":" + start + (Number.isSafeInteger(end) ? "–" + end : "");
}

function summarizeTool(out: Summary, data: RecordValue) {
  const tool = identifier(data.name ?? data.toolName);
  if (tool) out.tool = tool;
  if (typeof data.toolCallId === "string" && data.toolCallId) out.callKey = callKey(data.toolCallId);
  const target = targetOf(tool, object(data.args));
  if (target) out.target = target;
  metric(out, "bytes", data.bytes);
  const result = typeof data.result === "string" && data.result.length > 512_000 ? {} : parse(data.result);
  metric(out, "exitCode", result.exitCode ?? data.exitCode);
  const hits = result.hits ?? result.matches ?? result.items;
  metric(out, "matches", result.hitCount ?? (Array.isArray(hits) ? hits.length : undefined));
  if (data.complete === false || result.truncated === true) out.truncated = true;
  if (data.failed === true || (out.exitCode !== undefined && out.exitCode !== 0)) out.failed = true;
  else if (data.invoked === false || result.skipped === true) out.skipped = true;
  else if (data.failed === false) out.failed = false;
}

// Estimates concern visible text only. The engine's total also includes
// envelopes, private continuation tokens and per-message overhead.
function summarizeRequest(out: Summary, data: RecordValue) {
  metric(out, "estimate", data.inputTokens);
  metric(out, "inputLimit", data.hardLimit);
  if (!Array.isArray(data.messages)) return;
  const parts: NonNullable<Summary["parts"]> = {};
  if (typeof data.toolTokens === "number" && data.toolTokens > 0) parts.tools = data.toolTokens;
  const tools = new Map<string, string>();
  const tail: string[] = [];
  for (const raw of data.messages) {
    const message = object(raw);
    const content = typeof message.content === "string" ? message.content : "";
    if (Array.isArray(message.toolCalls)) for (const item of message.toolCalls) {
      const call = object(item);
      if (typeof call.id === "string") tools.set(call.id, identifier(call.name));
    }
    if (message.role === "tool") {
      const id = typeof message.toolCallId === "string" ? message.toolCallId : "";
      const name = tools.get(id);
      if (id) tail.push(id);
      const key = name === "aicr.fetch_more_context" || name === "aicr.get_review_context" || name === "aicr.try_blame" ? "files"
        : name === "aicr.activate_skill" || name === "aicr.list_skills" ? "skills" : "results";
      parts[key] = (parts[key] ?? 0) + Math.ceil(Buffer.byteLength(content) / 3);
      continue;
    }
    tail.length = 0;
    const sections = message.role === "system" || message.role === "user"
      ? content.split(/\n(?=\[(?:Project Knowledge\]|Skill Catalogue\]|Authorized Skill:|Trusted Instruction:))/u) : [content];
    for (const section of sections) {
      const key = section.startsWith("[Project Knowledge]") ? "knowledge"
        : section.startsWith("[Authorized Skill:") || section.startsWith("[Skill Catalogue]") ? "skills"
        : message.role === "system" ? "system" : "history";
      parts[key] = (parts[key] ?? 0) + Math.ceil(Buffer.byteLength(section) / 3);
    }
  }
  out.parts = parts;
  if (tail.length) out.includedCalls = tail.slice(-32).map(callKey);
}

/** This is derived from the scrubbed body only, never a prerequisite for recording the event. */
export function timelineSummary(type: string, content: string): TimelineSummary | undefined {
  if (!/^(?:tool\.|model\.|context\.|knowledge\.retrieved|run\.completed|skills\.catalog_ready|plan\.saved|delegation\.started)/u.test(type) ||
      content.length > 8 * 1024 * 1024) return;
  const data = parse(content);
  const out: Summary = {};
  metric(out, "elapsedMs", data.latencyMs ?? data.elapsedMs);
  if (type.startsWith("tool.")) summarizeTool(out, data);
  if (type.startsWith("model.")) {
    const model = identifier(data.executedModel) || identifier(data.executedBinding) || identifier(data.modelRef);
    if (model) out.model = model;
    const purpose = identifier(data.purpose);
    if (purpose) out.phase = purpose;
    if (data.finishReason === "length") out.truncated = true;
    if (data.finishReason === "error" || data.finishReason === "aborted") out.failed = true;
    metric(out, "window", data.contextWindow);
    if (type === "model.request") summarizeRequest(out, data);
    const usage = object(data.usage);
    if (usage.usageMissing !== true) {
      metric(out, "input", usage.inputTokens);
      metric(out, "output", usage.outputTokens);
      metric(out, "cacheRead", usage.cacheReadTokens);
      metric(out, "cacheWrite", usage.cacheWriteTokens);
    }
  }
  if (type.startsWith("context.compaction_")) {
    metric(out, "before", data.tokensBefore ?? data.beforeTokens);
    metric(out, "after", data.tokensAfter ?? data.afterTokens);
  }
  if (type === "knowledge.retrieved") {
    const members = Array.isArray(data.members) ? data.members.slice(0, 3).map(identifier).filter(Boolean).join(", ") : "";
    if (members || identifier(data.mode)) out.target = members || identifier(data.mode);
    metric(out, "matches", data.hitCount);
    metric(out, "packed", data.packedCount);
    if (Array.isArray(data.degraded) && data.degraded.length) out.failed = true;
  }
  if (type === "run.completed") metric(out, "count", data.findingCount);
  if (type === "skills.catalog_ready") {
    metric(out, "matches", data.candidates);
    if (Array.isArray(data.active)) out.count = data.active.length;
  }
  if (type === "plan.saved") metric(out, "count", data.planVersion);
  if (type === "delegation.started" && identifier(data.role)) out.target = identifier(data.role);
  return Object.keys(out).length ? out : undefined;
}
