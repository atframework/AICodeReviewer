import type { TimelineEventHeader as Event, TimelineSummary } from "@aicr/plugin-sdk/contracts/live";

import { action, el } from "./form-fields.js";

type Translate = (key: string) => string;
interface Related {
  start?: Event;
  end?: Event;
  presented?: Event;
  nextInput?: Event;
  dispatch?: Event;
  previous?: Related;
  interrupted?: boolean;
}

interface Activity {
  start?: number;
  end?: number;
  estimated?: boolean;
}

export function nodeActivity(events: readonly Event[], shadow = false) {
  const byNode = new Map<string, Activity>();
  for (const event of events) {
    const { nodeId, type, at } = event;
    if (Boolean(event.attemptId?.startsWith("shadow-")) !== shadow) continue;
    const activity: Activity = byNode.get(nodeId) ?? {};
    if (!shadow && activity.end !== undefined) continue;
    byNode.set(nodeId, activity);
    if (event.nodeState || event.reusedFrom || type.startsWith("specialist.shadow_") || /^(?:node\.(?:accepted|restored|failed)|delegation\.(?:completed|failed))$/u.test(type)) {
      activity.end = at;
    } else if ((activity.estimated && type === "node.started") || (activity.start === undefined && !/^(?:plan|run)\./u.test(type))) {
      activity.start = at;
      activity.estimated = type !== "node.started" && type !== "delegation.started";
    }
  }
  return byNode;
}

export function nodeElapsed(activity: Activity | undefined, now?: number): string {
  const end = activity?.end ?? now;
  if (activity?.start === undefined || end === undefined || end < activity.start) return "—";
  const ms = end - activity.start;
  const prefix = activity.estimated ? "≈" : "";
  if (ms < 1000) return prefix + ms + " ms";
  const seconds = Math.floor(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const minutes = Math.floor(seconds / 60);
  const clock = minutes < 60 ? String(minutes) : Math.floor(minutes / 60) + ":" + pad(minutes % 60);
  return prefix + clock + ":" + pad(seconds % 60);
}

export const eventIcons = {
  completed: "✓", running: "◷", failed: "×", skipped: "↷", retrying: "↻", warning: "!", missing: "?", recorded: "·",
};

type State = keyof typeof eventIcons;
const isAttempt = (e: Event) => e.type === "tool.call" || e.type === "model.request" || e.type === "model.dispatched";
const isContext = (e: Event) => e.type === "model.request" || e.type.startsWith("context.compaction_");

// Feed once, in cursor order. A tool ID alone is not unique across agents,
// retries or restored sessions. Model requests are serialized within a node.
export function createLiveIndex() {
  const links = new Map<number, Related>();
  const tools = new Map<string, Related>();
  const models = new Map<string, Related>();
  const dispatches = new Map<string, Related>();
  const contexts = new Map<string, Related>();
  function add(event: Event) {
    const id = JSON.stringify([event.executionId, event.attemptId, event.nodeId, event.sessionId]);
    const { type, summary } = event;
    const key = summary?.callKey && id + summary.callKey;
    const start = (pending: Map<string, Related>, name: string) => {
      const existing = pending.get(name);
      if (existing && !existing.end) existing.interrupted = true;
      const info: Related = { start: event };
      pending.set(name, info);
      links.set(event.seq, info);
      return info;
    };
    const finish = (info: Related | undefined) => {
      if (!info || info.end) return;
      info.end = event;
      links.set(event.seq, info);
    };
    if (type === "tool.call" && key) start(tools, key);
    if (type === "tool.completed" && key) finish(tools.get(key));
    if (type === "tool.result_presented" && key) {
      const info = tools.get(key);
      if (info?.end) {
        info.presented = event;
        links.set(event.seq, info);
      }
    }
    if (type === "model.request") {
      const info = start(models, id);
      // Isolate summary generation from ordinary turns and continuations.
      const contextKey = id + (summary?.phase ?? "");
      const previous = contexts.get(contextKey);
      if (previous) info.previous = previous;
      contexts.set(contextKey, info);
      for (const call of summary?.includedCalls ?? []) {
        const tool = tools.get(id + call);
        if (tool?.end && !tool.nextInput) tool.nextInput = event;
      }
    }
    if (type === "model.dispatched") {
      start(dispatches, id);
      const active = models.get(id);
      if (active && !active.end) active.dispatch = event;
    }
    if (type === "model.settled" || type === "model.retry_scheduled") finish(dispatches.get(id));
    if (type === "model.response" || type === "model.failed") {
      const dispatched = dispatches.get(id);
      if (dispatched && !dispatched.end) dispatched.interrupted = true;
      finish(models.get(id));
    }
    if (event.nodeState || type === "session.resumed" || type === "node.failed") {
      for (const map of [models, dispatches]) {
        const pending = map.get(id);
        if (pending && !pending.end) pending.interrupted = true;
        map.delete(id);
      }
      for (const [call, pending] of tools) {
        if (!call.startsWith(id)) continue;
        if (!pending.end) pending.interrupted = true;
        tools.delete(call);
      }
    }
  }
  return { add, get: (event: Event) => links.get(event.seq) };
}

export function stateOf(event: Event, related: Related | undefined, finished: boolean): State {
  const end = related?.end ?? event;
  const { type, summary, nodeState } = end;
  if (nodeState === "failed" || summary?.failed || /\.(?:failed|error|incomplete|rejected|denied|cancelled|aborted|overflow_retry_exhausted|unpaired_recovery_blocked)$/u.test(type)) return "failed";
  if (nodeState === "blocked" || summary?.skipped || type.endsWith(".skipped")) return "skipped";
  if (type === "model.retry_scheduled" || type === "model.fallback_selected") return "retrying";
  if (summary?.truncated || related?.presented || type.endsWith("_unavailable")) return "warning";
  if (isAttempt(end)) return finished || related?.interrupted ? "missing" : "running";
  if (type === "tool.completed" && summary?.failed === undefined) return "missing";
  if (nodeState || /\.(?:completed|accepted|settled|response|saved|retrieved|compaction_committed)$/u.test(type)) return "completed";
  return "recorded";
}

const signed = (n: number) => (n > 0 ? "+" : "") + n;
function usage(info: Related) {
  return info.end?.summary?.input ?? info.start?.summary?.estimate;
}

function delta(info: Related) {
  const now = usage(info);
  if (!info.previous || now === undefined) return;
  const previous = usage(info.previous);
  // Don't report a measured-to-estimated change as a real token delta.
  if (previous === undefined || (info.end?.summary?.input === undefined) !== (info.previous.end?.summary?.input === undefined)) return;
  return now - previous;
}

function describeTokens(summary: TimelineSummary, t: Translate) {
  return [
    summary.input === undefined ? undefined : "↓ " + summary.input,
    summary.output === undefined ? undefined : "↑ " + summary.output,
    summary.cacheRead === undefined ? undefined : t("live.ctx.cache") + " " + summary.cacheRead,
    summary.cacheWrite === undefined ? undefined : t("live.ctx.write") + " " + summary.cacheWrite,
  ].filter(Boolean).join(" · ");
}

export function eventLabel(event: Event, related: Related | undefined, t: Translate) {
  const { type } = event;
  const start = related?.start ?? event;
  const end = related?.end ?? event;
  const s = start.summary;
  const e = end.summary;
  const key = "live." + type;
  const title = s?.tool ?? e?.tool ?? (t(key) === key ? type : t(key));
  const duration = e?.elapsedMs ?? (related?.end && related.start ? Math.max(0, end.at - start.at) : undefined);
  const metrics: (string | undefined)[] = [s?.target ?? e?.target];
  if (type.startsWith("model.")) {
    const receipt = e?.input === undefined && s?.estimate !== undefined ? "≈" + s.estimate : describeTokens(e ?? {}, t);
    metrics.push(e?.model ?? related?.dispatch?.summary?.model ?? s?.model, s?.phase ?? e?.phase, receipt);
    const change = related && delta(related);
    if (change !== undefined) metrics.push("Δ " + signed(change));
  }
  if (e?.matches !== undefined) metrics.push(t(type === "skills.catalog_ready" ? "live.candidates" : "live.matches") + " " + e.matches);
  if (e?.packed !== undefined) metrics.push(t("live.packed") + " " + e.packed);
  if (e?.count !== undefined) metrics.push((type === "plan.saved" ? "v" : t(type === "skills.catalog_ready" ? "live.active" : "live.findings") + " ") + e.count);
  if (e?.exitCode !== undefined) metrics.push(t("live.exit") + " " + e.exitCode);
  if (e?.bytes !== undefined) metrics.push(e.bytes + " B");
  if (e?.before !== undefined) metrics.push(e.before + " → " + (e.after ?? "—") + " tokens");
  if (e?.truncated || related?.presented) metrics.push(t("live.truncated"));
  if (duration !== undefined) metrics.push(duration + " ms");
  return { title, text: metrics.filter(Boolean).join(" · ") };
}

export function contextStrip(event: Event, info: Related | undefined, t: Translate, expanded = false) {
  const summary = event.summary;
  const tokens = info && usage(info);
  const window = info?.dispatch?.summary?.window;
  const measured = info?.end?.summary?.input !== undefined;
  const change = info && delta(info);
  const details = el("div", { class: "live-context", "data-testid": "live-context" });
  if (tokens === undefined) {
    details.textContent = t("live.ctx.unknown");
    return details;
  }
  const used = (measured ? "" : "≈") + tokens;
  details.append(el("strong", {}, t("live.ctx.title")), used + " / " + (window ?? "—") + " tokens");
  if (change !== undefined) {
    const alert = change > 0 && change >= (window ? window / 10 : Math.max(4096, (tokens - change) / 2));
    details.append(el("span", { class: alert ? "accent-amber" : "accent-cyan" }, "Δ " + signed(change) + (alert ? " · " + t("live.ctx.growth") : "")));
  }
  if (window) {
    const pct = Math.round(100 * tokens / window);
    details.append(el("meter", { min: "0", max: String(window), value: String(tokens), high: String(window * 0.85),
      low: String(window * 0.6), optimum: "0", "aria-label": t("live.ctx.title") }, pct + "%"),
    el("span", { class: pct >= 85 ? "accent-amber" : "" }, pct + "% · " + t("live.ctx.remaining") + " " +
      (measured ? "" : "≈") + Math.max(0, window - tokens) + (pct >= 85 ? " · " + t("live.ctx.near") : "")));
  } else if (summary?.inputLimit) {
    details.append(t("live.ctx.limit") + " " + summary.inputLimit);
  }
  if (!expanded) return details;
  const display = describeTokens(info?.end?.summary ?? {}, t);
  details.append(el("small", {}, t(measured ? "live.ctx.measured" : "live.ctx.estimated") + (display ? " · " + display : "")));
  const parts = summary?.parts;
  if (parts) {
    const previous = info?.previous?.start?.summary?.parts;
    const list = el("dl", { class: "kv-list" });
    const components = [...new Set([...Object.keys(parts), ...Object.keys(previous ?? {})])] as (keyof typeof parts)[];
    for (const key of components.sort((a, b) => (parts[b] ?? 0) - (parts[a] ?? 0))) {
      const value = parts[key] ?? 0;
      const diff = value - (previous?.[key] ?? 0);
      if (value || diff) list.append(el("dt", {}, t("live.ctx." + key)),
        el("dd", {}, "≈" + value + (previous && diff ? "  (" + signed(diff) + ")" : "")));
    }
    if (list.childElementCount) details.append(el("small", {}, t("live.ctx.parts")), list);
  }
  return details;
}

export function eventInspector(event: Event, info: Related | undefined, t: Translate, jump: (seq: number) => void) {
  const box = el("div", { class: "live-inspector" });
  const { title, text } = eventLabel(event, info, t);
  box.append(el("strong", {}, title), el("div", { class: "muted" }, text));
  if (info?.start?.type === "model.request") box.append(contextStrip(info.start, info, t, true));
  const links = el("div", { class: "event-controls" });
  for (const other of [info?.start, info?.dispatch, info?.end, info?.presented, info?.nextInput, info?.previous?.start]) {
    if (other && other.seq !== event.seq) links.append(action("#" + other.seq + " " + other.type, () => jump(other.seq)));
  }
  if (links.childElementCount) box.append(links);
  return box;
}

export function foldable(event: Event) {
  return /^(?:session\.checkpoint(?:_saved)?|context\.(?:prefix_observed|strategy_checked)|(?:model|tool)\.(?:delta|progress|text_delta)|loop_guard\.progress)$/u.test(event.type);
}

export function contextEvent(event: Event) {
  return isContext(event) || event.type === "tool.result_presented" || event.type === "model.incomplete";
}
