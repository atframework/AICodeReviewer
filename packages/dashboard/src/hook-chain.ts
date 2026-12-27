import type { LiveHookAttempt, LiveHookPage, LiveHookStep } from "@aicr/plugin-sdk/contracts/live";

import { choice, el } from "./form-fields.js";
import { runTrialComparison } from "./hook-trials.js";

type Phase = "before" | "host" | "commit" | "after";
interface Row {
  readonly phase: Phase;
  readonly state: string;
  readonly elapsed?: number | undefined;
  readonly step?: LiveHookStep;
  readonly notes: string[];
}

const order = ["result.validate", "result.commit", "delivery.prepare", "delivery.send", "delivery.reconcile"];
const media = ["upload", "body", "image"] as const;
const part = (item: LiveHookAttempt) => item.part ?? item.outcome?.value?.part ?? "body";
const warning = (state: string) => ["denied", "deny", "failed", "timed_out", "cancelled", "unknown", "rejected", "missing"].includes(state);
const result = (item: LiveHookAttempt) => item.outcome?.value?.receiptState ?? item.outcome?.state ??
  (item.state === "started" ? "running" : "missing");
const display = (value: unknown) => Array.isArray(value) ? value.join(", ") || "∅" : String(value ?? "—");

export function mountHookChain(options: {
  readonly workspace: string;
  readonly runId: string;
  readonly path: string;
  readonly focus?: string | undefined;
  readonly request: (path: string, signal: AbortSignal) => Promise<Response>;
  readonly t: (key: string) => string;
  readonly select: (id: string) => void;
  readonly onDenied: (error: unknown) => void;
}) {
  const { t } = options;
  const label = (key: string) => t("chain." + key);
  const root = el("div", { class: "hook-chain", "data-testid": "hook-chain" });
  const status = el("div", { role: "status", class: "muted" });
  const content = el("div");
  const comparison = el("div");
  root.append(status, content, comparison);
  const filters = { target: "", plugin: "", phase: "", result: "", minimum: "" };
  const open = new Map<string, boolean>();
  let focus = options.focus;
  let view: LiveHookPage | undefined;
  let expired = false;
  let loading: AbortController | undefined;
  let timer: number | undefined;
  let trial: AbortController | undefined;
  let lastCheck = 0;
  let locale = "";

  function clearTrial() {
    trial?.abort();
    trial = undefined;
    comparison.replaceChildren();
    lastCheck = 0;
  }

  // Candidate evaluation can finish after the formal chain. Keep it independent of the event stream.
  function checkTrial() {
    if (!view?.details || !loading) return;
    if (locale !== document.documentElement.lang) clearTrial();
    if (trial || Date.now() - lastCheck < 10_000) return;
    locale = document.documentElement.lang;
    lastCheck = Date.now();
    trial = new AbortController();
    const { signal } = trial;
    void runTrialComparison(options.request, options.workspace, options.runId, signal, t)
      .then((table) => { if (!signal.aborted) comparison.replaceChildren(table ?? ""); })
      .catch(() => { if (!signal.aborted) comparison.replaceChildren(); })
      .finally(() => { if (!signal.aborted) trial = undefined; });
  }

  function rows(item: LiveHookAttempt) {
    const parts: Row[] = [];
    const current = new Map<string, unknown>(Object.entries(item.policy?.initialLimits ?? {}));
    function handlers(phase: "before" | "after") {
      if (!item.policy) return;
      const steps = item.policy.steps.filter((step) => step.phase === phase);
      if (!steps.length) {
        const recorded = item.state === "settled" && (phase === "before" || item.afterFinishedAt !== undefined);
        parts.push({ phase, state: recorded && !item.droppedSteps ? "none" : item.state === "started" ? "running" : "missing", notes: [] });
      }
      for (const step of steps) {
        const notes = ["#" + step.seq, step.version, label(step.required ? "required" : "optional"),
          label("timeout") + " " + step.timeoutMs + " ms"];
        if (step.reasonCode) notes.push(step.reasonCode);
        for (const [key, value] of Object.entries(step.changes ?? {})) {
          notes.push(label(key) + " " + display(current.get(key)) + " → " + display(value));
          current.set(key, value);
        }
        parts.push({ phase, step, state: step.decision, elapsed: step.decision === "skipped" ? undefined : step.elapsedMs, notes });
      }
    }
    handlers("before");
    const info = item.outcome?.value;
    const notes: string[] = [];
    if (item.outcome?.error?.code) notes.push(item.outcome.error.code);
    if (info?.format) notes.push(info.format);
    if (info?.reason) notes.push(label(info.reason));
    if (info?.bodyBytes !== undefined) notes.push(info.bodyBytes + " B");
    if (info?.receiptRef) notes.push(label("receipt") + " " + info.receiptRef);
    const skipped = item.state === "settled" && item.hostMs === undefined && item.outcome && item.outcome.state !== "ok";
    parts.push({ phase: "host", elapsed: item.hostMs, state: skipped ? "skipped" : result(item), notes });
    parts.push({ phase: "commit", elapsed: item.commitMs, state: item.state === "settled" ? "saved" :
      item.state === "started" ? "pending" : "missing", notes: [] });
    handlers("after");
    return parts;
  }

  function expansion(key: string, title: HTMLElement, expanded: boolean) {
    const node = el("details", { "data-key": key }, title);
    node.open = open.get(key) ?? expanded;
    title.addEventListener("click", () => open.set(key, !node.open));
    return node;
  }

  function render() {
    checkTrial();
    if (!view) {
      content.replaceChildren();
      status.textContent = t(expired ? "status.expired" : "live.loading");
      return;
    }
    const active = document.activeElement;
    const previousFocus = active instanceof HTMLElement && root.contains(active) ? active.dataset.focus : undefined;
    const all = view.items;
    const groups = new Map<string, LiveHookAttempt[]>();
    const plugins = new Set<string>();
    for (const item of all) {
      const target = item.destination ?? "";
      if (!groups.has(target)) groups.set(target, []);
      groups.get(target)!.push(item);
      for (const step of item.policy?.steps ?? []) plugins.add(step.instanceId);
    }
    const controls = el("div", { class: "hook-filters" });
    function filter(key: keyof typeof filters, values: string[], titles = false) {
      const select = choice(label(key), [["", label("all")], ...values.map((value) =>
        [value, titles ? label(value) : value] as const)], filters[key], (value) => { filters[key] = value; render(); });
      select.dataset.focus = key;
      controls.append(el("label", {}, label(key), select));
    }
    filter("target", [...groups.keys()].filter(Boolean).sort());
    if (view.details) filter("plugin", [...plugins].sort());
    filter("phase", view.details ? ["before", "host", "commit", "after"] : ["host", "commit"], true);
    filter("result", ["pass", "patch", "deny", "ok", "confirmed", "rejected", "unknown", "timed_out", "failed", "cancelled", "skipped", "missing"], true);
    const minimum = el("input", { type: "number", min: "0", step: "any", placeholder: "0", value: filters.minimum, "data-focus": "minimum" });
    minimum.onchange = () => { filters.minimum = minimum.value; render(); };
    controls.append(el("label", {}, label("minimum"), minimum));
    const tree = el("div", { class: "hook-tree" });
    content.replaceChildren(controls, tree);
    const messages = [view.details ? label("official") : label("restricted"), options.runId];
    if (view.missing) messages.push(label("missing") + " × " + view.missing);
    if (focus && !all.some((attempt) => attempt.attemptId === focus)) messages.push(label("notFound"));
    status.textContent = messages.join(" · ");
    const filtering = Boolean(filters.plugin || filters.phase || filters.result || Number(filters.minimum));
    let selected: HTMLElement | undefined;
    for (const [target, items] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      if (filters.target && filters.target !== target) continue;
      // A retry may follow a reconciliation. Resolve identical timestamps by dependency order.
      items.sort((a, b) => a.startedAt - b.startedAt || media.indexOf(part(a)) - media.indexOf(part(b)) ||
        order.indexOf(a.operation) - order.indexOf(b.operation) || a.attemptId.localeCompare(b.attemptId));
      const branch = el("section", { class: "hook-target" });
      const title = el("h4", {}, target || label("report"));
      if (items[0]?.channel) title.append(el("span", { class: "muted" }, items[0].channel));
      for (const name of media) {
        const receipt = items.findLast((item) => part(item) === name && item.outcome?.value?.receiptState)?.outcome?.value?.receiptState;
        if (receipt) title.append(el("span", { class: "pill" }, label(name) + " · " + label(receipt)));
      }
      branch.append(title);
      const counts = new Map<string, number>();
      const prior = new Map<string, string>();
      for (const item of items) {
        const num = (counts.get(item.operationId) ?? 0) + 1;
        counts.set(item.operationId, num);
        const parent = item.parentId && prior.get(item.parentId);
        prior.set(item.operationId, item.attemptId);
        const parts = rows(item);
        const matches = parts.filter((row) => (!filters.phase || row.phase === filters.phase) &&
          (!filters.plugin || row.step?.instanceId === filters.plugin) &&
          (!filters.result || row.state === filters.result || (row.phase === "host" && filters.result === "deny" && result(item) === "denied")) &&
          (!Number(filters.minimum) || (row.elapsed ?? -1) >= Number(filters.minimum)));
        if (!matches.length) continue;
        const id = item.attemptId;
        const state = result(item);
        const incomplete = item.state === "interrupted" || (item.state === "settled" &&
          (!item.outcome || item.afterFinishedAt === undefined || (view.details && !item.policy)));
        const reason = item.outcome?.value?.reason;
        const flagged = warning(state) || incomplete || item.observerFailures || item.droppedSteps || reason || parts.some((row) => warning(row.state));
        const heading = el("summary", { "data-focus": id }, el("code", {}, item.operation), " · " + label("attempt") + " " + num,
          target ? " · " + label(part(item)) : "",
          el("span", { class: "hook-state" }, label(state)));
        if (reason) heading.append(el("span", { class: "hook-alert" }, label(reason)));
        heading.onclick = () => options.select(id);
        if (item.observerFailures) heading.append(el("span", { class: "hook-alert" }, label("observer") + " × " + item.observerFailures));
        const attempt = expansion(id, heading, Boolean(flagged || filtering || focus === id));
        attempt.dataset.attempt = id;
        attempt.dataset.warning = String(Boolean(flagged));
        if (focus === id) selected = heading;
        const meta = [id];
        if (item.policy) meta.push(label("revision") + " " + item.policy.revision.slice(0, 12));
        if (item.operation === "delivery.reconcile") meta.push(label("original") + " " + (parent ?? label("missing")));
        attempt.append(el("div", { class: "muted" }, meta.join(" · ")));
        if (incomplete || item.droppedSteps) attempt.append(el("div", { class: "hook-alert" }, label("missing") +
          (item.droppedSteps ? " · " + label("omitted") + " " + item.droppedSteps : "")));
        const max = Math.max(1, ...parts.map((part) => part.elapsed ?? 0));
        for (const row of matches) {
          const key = id + "-" + (row.step?.seq ?? row.phase);
          const elapsed = row.elapsed === undefined ? "—" : Number(row.elapsed.toFixed(2)) + " ms";
          const meter = el("meter", { min: "0", max: String(max), value: String(row.elapsed ?? 0), "aria-hidden": "true" });
          const line = el("summary", { "data-focus": key }, el("span", {}, label(row.phase)),
            el("span", {}, row.step?.instanceId ?? "—"), meter, el("span", {}, elapsed), el("strong", {}, label(row.state)));
          const detail = expansion(key, line, warning(row.state) || row.state === "patch");
          detail.className = "hook-step";
          detail.dataset.warning = String(warning(row.state));
          detail.append(el("div", { class: "muted" }, row.notes.join(" · ") || label(row.state)));
          attempt.append(detail);
        }
        branch.append(attempt);
      }
      if (branch.childElementCount > 1) tree.append(branch);
    }
    if (!tree.childElementCount) tree.append(el("p", { class: "muted" }, all.length ? t("live.empty_filtered") : label("empty")));
    if (selected) {
      selected.focus();
      focus = undefined;
    } else if (previousFocus) root.querySelector<HTMLElement>('[data-focus="' + CSS.escape(previousFocus) + '"]')?.focus({ preventScroll: true });
  }

  function stop() {
    clearTrial();
    clearTimeout(timer);
    loading?.abort();
    loading = undefined;
    view = undefined;
    filters.plugin = "";
    content.replaceChildren();
  }

  function start() {
    if (loading || expired) return;
    loading = new AbortController();
    const { signal } = loading;
    let cursor: string | undefined;
    let details: boolean | undefined;
    let missing = 0;
    const pending = new Map<string, LiveHookAttempt>();
    render();
    async function refresh() {
      try {
        const response = await options.request(options.path + "/hooks/stream" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""), signal);
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        let complete = false;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done || signal.aborted) break;
            const frames = (buffer + chunk.value).split("\n\n");
            buffer = frames.pop() ?? "";
            for (const frame of frames) {
              const data = frame.split("\n").find((line) => line.startsWith("data: "));
              if (!data) continue;
              const page = JSON.parse(data.slice(6)) as LiveHookPage | { status: number };
              if ("status" in page) throw page;
              if (page.runId !== options.runId) throw { status: 403 };
              if (!page.details && view?.details) {
                clearTrial();
                view = undefined;
                filters.plugin = filters.phase = filters.result = "";
                content.replaceChildren();
              }
              if (details !== undefined && page.details !== details) {
                // Never combine diagnostic pages from two permission levels.
                pending.clear();
                cursor = details = undefined;
                filters.plugin = "";
                missing = 0;
                break;
              }
              details = page.details;
              missing += page.missing;
              for (const item of page.items) {
                if ((pending.get(item.attemptId)?.recordVersion ?? 0) < item.recordVersion) pending.set(item.attemptId, item);
              }
              cursor = page.next;
              complete = !cursor;
            }
            if (details === undefined) break;
          }
        } finally { await reader.cancel().catch(() => {}); }
        if (signal.aborted) return;
        if (!complete || details === undefined) throw Error("incomplete");
        const items = [...pending.values()];
        if (!view || missing !== view.missing || details !== view.details || view.items.length !== items.length ||
            view.items.some((item) => pending.get(item.attemptId)?.recordVersion !== item.recordVersion)) {
          if (!details) filters.plugin = "";
          view = { runId: options.runId, items, details, missing };
          render();
        }
        missing = 0;
        checkTrial();
        details = undefined;
        pending.clear();
      } catch (error) {
        if (signal.aborted) return;
        clearTrial();
        view = undefined;
        content.replaceChildren();
        const code = typeof error === "object" && error && "status" in error ? error.status : error;
        if (code === 401 || code === 403) return options.onDenied(error);
        if (code === 410) {
          expired = true;
          render();
          return;
        }
        status.textContent = t("live.load_error");
      }
      if (!signal.aborted) timer = window.setTimeout(() => void refresh(), 2_000);
    }
    void refresh();
  }

  return { root, render, stop, sync(visible: boolean, isExpired: boolean) {
    expired ||= isExpired;
    if (!visible || expired) {
      stop();
      if (expired) render();
    } else start();
  } };
}
