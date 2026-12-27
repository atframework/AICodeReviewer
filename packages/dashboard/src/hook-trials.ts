import type {
  HookTrialConfig, HookTrialDetail, HookTrialGap, HookTrialOperation, HookTrialReport, HookTrialRule, HookTrialView,
} from "@aicr/plugin-sdk/browser";

import { action, choice, el, object, table } from "./form-fields.js";
import type { OpsPanelsContext } from "./ops-panels.js";

const endpoint = "/api/admin/hooks/trials";
const operations: HookTrialOperation[] = ["result.validate", "result.commit", "delivery.prepare", "delivery.send", "delivery.reconcile"];
const fields = ["maxMessages", "maxBodyBytes", "maxImageBytes", "formats"] as const;
const gaps: HookTrialGap[] = ["unsupported", "queue_full", "timeout", "failed", "interrupted", "unpredictable"];
type Translate = OpsPanelsContext["t"];
const when = (at: number) => new Date(at).toLocaleString(document.documentElement.lang);
const percent = (rate: number) => rate.toLocaleString(document.documentElement.lang, { style: "percent", maximumFractionDigits: 3 });
const list = (value: string) => value.split(",").map((part) => part.trim()).filter(Boolean);
const field = (label: string, input: HTMLElement) => el("label", { class: "stack-label" }, label, input);
const checkbox = (checked = false) => el("input", { type: "checkbox", ...(checked && { checked: "" }) });
const numberInput = (min: number, max = Number.MAX_SAFE_INTEGER) => el("input", { type: "number", min: String(min), max: String(max) });

function candidateForm(ctx: OpsPanelsContext, submit: (config: HookTrialConfig) => void) {
  const { t } = ctx;
  const h = (key: string) => t("trial." + key);
  const version = el("input", { required: "", maxlength: "96", placeholder: "v1", "data-testid": "trial-version" });
  const channels = el("input", { placeholder: "github, wecom, http" });
  const sample = el("input", { required: "", type: "number", min: "0", max: "100", step: "any", value: "10" });
  const cap = el("input", { required: "", type: "number", min: "1", max: "1000", value: "50" });
  const tomorrow = new Date(Date.now() + 86_400_000);
  const deadline = el("input", { type: "datetime-local", required: "",
    value: new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) });
  const scope = operations.map((op) => ({ op, box: checkbox(op === "delivery.prepare") }));
  const rules = new Map<HTMLElement, () => HookTrialRule>();
  const rows = el("div", { class: "stats-group" });
  const preview = el("div", { role: "status" });
  const add = action(h("add"), addRule, "trial-add");
  const form = el("form", { class: "stats-group", "data-testid": "trial-form" },
    el("h3", {}, h("configure") + " · " + ctx.getWorkspace()),
    el("div", { class: "field-grid" }, field(h("version"), version), field(h("channels"), channels),
      field(h("sample"), sample), field(h("cap"), cap), field(h("deadline"), deadline)),
    el("fieldset", { class: "inline-form" }, el("legend", {}, h("operations")),
      ...scope.map(({ op, box }) => el("label", {}, box, " " + op))),
    el("p", { class: "muted" }, h("ruleHelp")), rows,
    el("div", { class: "btn-row" }, add, el("button", { type: "submit", "data-testid": "trial-preview" }, h("preview"))), preview);
  form.oninput = () => preview.replaceChildren();
  let ruleNumber = 0;
  function addRule() {
    preview.replaceChildren();
    const id = el("input", { required: "", maxlength: "96", value: "policy-" + ++ruleNumber });
    const op = choice(h("operation"), operations.map((key) => [key, key]), "delivery.prepare", update);
    const decision = choice(h("action"), ["pass", "deny", "patch"].map((key) => [key, t("chain." + key)]), "deny", update);
    const messages = numberInput(1);
    const body = numberInput(1);
    const image = numberInput(0);
    const formats = (["mermaid", "ascii", "png"] as const).map((name) => ({ name, box: checkbox(true) }));
    const limits = el("div", { class: "field-grid" }, field(t("chain.maxMessages"), messages),
      field(t("chain.maxBodyBytes"), body), field(t("chain.maxImageBytes"), image),
      el("fieldset", { class: "inline-form" }, el("legend", {}, t("chain.formats")),
        ...formats.map(({ name, box }) => el("label", {}, box, " " + name))));
    function update() {
      decision.options[2]!.disabled = op.value !== "delivery.prepare";
      if (decision.value === "patch" && op.value !== "delivery.prepare") decision.value = "pass";
      limits.hidden = decision.value !== "patch";
      for (const input of limits.querySelectorAll("input")) input.disabled = limits.hidden;
      preview.replaceChildren();
    }
    update();
    const findings = numberInput(0);
    const coverage = numberInput(0);
    const order = numberInput(Number.MIN_SAFE_INTEGER);
    const before = el("input");
    const after = el("input");
    const required = checkbox(true);
    const composable = checkbox();
    const timeout = numberInput(1, 100);
    timeout.value = "50";
    const item = el("fieldset", { class: "stats-group sub-panel" }, el("legend", {}, h("rule")),
      el("div", { class: "field-grid" }, field(t("chain.plugin"), id), field(h("operation"), op), field(h("action"), decision),
        field(h("findings"), findings), field(h("coverage"), coverage)), limits,
      el("details", {}, el("summary", {}, h("advanced")),
        el("div", { class: "field-grid" }, field(h("order"), order), field(h("before"), before), field(h("after"), after),
          field(t("chain.timeout") + " (ms)", timeout), field(t("chain.required"), required), field(h("composable"), composable))),
      el("div", {}, action(h("remove"), () => {
        rules.delete(item);
        item.remove();
        add.disabled = false;
        preview.replaceChildren();
      })));
    rules.set(item, () => ({
      instanceId: id.value.trim(), operation: op.value as HookTrialOperation, action: decision.value as HookTrialRule["action"],
      ...(findings.value && { minFindings: findings.valueAsNumber }), ...(coverage.value && { minCoverageGaps: coverage.valueAsNumber }),
      ...(order.value && { order: order.valueAsNumber }), ...(before.value && { before: list(before.value) }),
      ...(after.value && { after: list(after.value) }), required: required.checked, composable: composable.checked,
      ...(timeout.value && { timeoutMs: timeout.valueAsNumber }),
      ...(!limits.hidden && { limits: {
        ...(body.value && { maxBodyBytes: body.valueAsNumber }), ...(image.value && { maxImageBytes: image.valueAsNumber }),
        ...(messages.value && { maxMessages: messages.valueAsNumber }),
        ...(formats.some(({ box }) => !box.checked) && { formats: formats.filter(({ box }) => box.checked).map(({ name }) => name) }),
      } }),
    }));
    rows.append(item);
    add.disabled = rules.size >= 32;
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    const config: HookTrialConfig = {
      candidateVersion: version.value.trim(), sampleRate: sample.valueAsNumber / 100, maxReviews: cap.valueAsNumber,
      deadlineAt: new Date(deadline.value).getTime(), channels: list(channels.value),
      operations: scope.filter(({ box }) => box.checked).map(({ op }) => op),
      rules: [...rules.values()].map((read) => read()),
    };
    if (!(config.deadlineAt > Date.now() && config.deadlineAt <= Date.now() + 30 * 86_400_000)) {
      preview.textContent = h("invalidTime");
      return;
    }
    const names = [config.candidateVersion, ...config.channels, ...config.rules.flatMap((r) => [r.instanceId, ...r.before ?? [], ...r.after ?? []])];
    if (!(config.sampleRate > 0) || !config.operations.length || config.channels.length > 32 || new Set(config.channels).size !== config.channels.length ||
        names.some((id) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(id)) ||
        new Set(config.rules.map((r) => r.operation + ":" + r.instanceId)).size !== config.rules.length ||
        config.rules.some((r) => !config.operations.includes(r.operation) || r.limits && !Object.keys(r.limits).length)) {
      preview.textContent = h("invalid");
      return;
    }
    preview.replaceChildren(el("h4", {}, h("preview") + " · " + ctx.getWorkspace() + " · " + config.candidateVersion),
      el("p", {}, [config.operations.join(", "), config.channels.join(", ") || t("chain.all"), percent(config.sampleRate),
        h("cap") + " " + config.maxReviews, h("deadline") + " " + when(config.deadlineAt)].join(" · ")),
      config.rules.length ? el("pre", { class: "code-preview" }, JSON.stringify(config.rules, null, 2)) : h("noRules"),
      el("p", {}, h("scope")), action(h("start"), () => submit(config), "trial-start"));
  };
  return form;
}

function comparisons(items: readonly HookTrialDetail[], t: Translate, workspace?: string) {
  const h = (key: string) => t("trial." + key);
  const root = el("section", { class: "sub-panel", "data-testid": "trial-comparisons" },
    el("h3", {}, h("compare")), el("p", { class: "muted" }, h("retention")));
  if (!items.length) return root;
  const content = el("div");
  function page(data: readonly HookTrialDetail[], at = 0) {
    const end = Math.min(data.length, at + 20);
    const rows = data.slice(at, end).map((item) => {
      const result = (decision: HookTrialDetail["formal"], limits: HookTrialDetail["formalLimits"]) => {
        const block = el("div", {}, decision ? t(decision === "allow" ? "chain.pass" : "chain.deny") : "—");
        for (const key of fields) {
          const value = limits?.[key];
          if (value !== undefined) block.append(el("div", {}, t("chain." + key) + " " +
            (Array.isArray(value) ? value.join(", ") || "∅" : String(value))));
        }
        return block;
      };
      const link = el("div", {}, [item.operation, item.channel].filter(Boolean).join(" · "),
        el("div", { class: "muted" }, item.attemptId || item.operationId));
      if (workspace) {
        const params = new URLSearchParams({ locale: document.documentElement.lang, workspace, run: item.runId, hook: item.attemptId ?? "" });
        link.append(el("a", { href: "/admin?" + params + "#live" }, t("hookPerf.chain") + " · " + item.runId));
      }
      return [link, result(item.formal, item.formalLimits), result(item.candidate, item.candidateLimits),
        [h(item.decision), item.gap && h(item.gap), item.firstDifference].filter(Boolean).join(" · ")];
    });
    content.replaceChildren(rows.length ? table(["operation", "formal", "candidate", "difference"].map(h), rows,
      "trial-differences") : t("ops.empty"));
    if (data.length > 20) content.append(el("div", { class: "inline-form" },
      at ? action(h("prev"), () => page(data, at - 20)) : "", (at + 1) + "–" + end + " / " + data.length,
      end < data.length ? action(h("next"), () => page(data, end)) : ""));
  }
  const changed = items.filter((item) => item.decision !== "same");
  if (changed.length !== items.length) root.append(choice(h("difference"), [["changes", h("changes")], ["all", t("chain.all")]],
    changed.length ? "changes" : "all", (value) => page(value === "all" ? items : changed)));
  root.append(content);
  page(changed.length ? changed : items);
  return root;
}

function impact(report: HookTrialReport, t: Translate) {
  const h = (key: string) => t("trial." + key);
  const root = el("article", { class: "stats-group", "data-testid": "trial-impact" },
    el("h3", {}, h(report.final ? "final" : "provisional") + " · " + report.candidateVersion),
    el("p", {}, [report.workspaceUid, h("formal") + " " + report.revision, h("candidate") + " " + report.candidateDigest,
      h("batch") + " " + report.batchId, h("schema") + " " + report.schemaVersion].join(" · ")),
    el("p", {}, [report.operations.join(", "), report.channels.join(", ") || t("chain.all"), percent(report.sampleRate),
      h("cap") + " " + report.maxReviews, h("deadline") + " " + when(report.deadlineAt)].join(" · ")),
    el("p", {}, [h("started") + " " + when(report.startedAt), report.startedBy, report.endedAt && when(report.endedAt),
      report.endedBy, report.endReason && h("end." + report.endReason)].filter(Boolean).join(" · ")));
  const counts = ["eligible", "sampled", "skipped", "completed", "partial", "uncompared"] as const;
  root.append(el("div", { class: "kpi-grid" }, ...counts.map((key) => el("div", { class: "sub-panel" },
    el("div", { class: "kpi-label" }, h(key)), el("div", { class: "kpi-value" }, String(report[key]))))));
  const data = [{ name: h("total"), ...report.totals },
    ...report.rows.map((row) => ({ name: [row.operation, row.channel].filter(Boolean).join(" · "), ...row }))];
  const rate = (value: number | null, n: number, d: number) => value === null ? h("noSamples") : n + "/" + d + " · " + percent(value);
  const limits = ["limitChanges", "disabledImages", "disabledDiagrams", "changedFormats", "changedMessages",
    "changedBodyBytes", "changedImageBytes"] as const;
  root.append(el("h4", {}, h("decisions")), el("p", { class: "muted" }, h("note")),
    table(["operation", "comparable", "incomparable", "formalAllowed", "formalDenied", "candidateAllowed", "candidateDenied",
      "added_denial", "lifted_denial", "affectedOperations", "affectedReviews"].map(h),
    data.map((row) => [row.name, String(row.comparable), String(row.incomparable), String(row.formalAllowed), String(row.formalDenied),
      String(row.candidateAllowed), String(row.candidateDenied), rate(row.addedDenialRate, row.addedDenials, row.formalAllowed),
      rate(row.liftedDenialRate, row.liftedDenials, row.formalDenied), String(row.affectedOperations), String(row.affectedReviews)]),
    "trial-decisions"), el("h4", {}, h("limits_changed")),
    table(["operation", ...limits].map(h), data.map((row) => [row.name, ...limits.map((key) => String(row[key]))]), "trial-limits"),
    el("h4", {}, h("gaps")),
    table(["operation", ...gaps].map(h), data.map((row) => [row.name, ...gaps.map((key) => String(row.gaps[key]))]), "trial-gaps"));
  return root;
}

export function renderHookTrials(root: HTMLElement, ctx: OpsPanelsContext, signal: AbortSignal) {
  const { t } = ctx;
  const h = (key: string) => t("trial." + key);
  const workspace = ctx.getWorkspace();
  let busy = false;
  const status = el("div", { role: "status" });
  const body = el("div", { class: "stats-group" });
  const refresh = (batch?: string) => action(t("app.refresh"), () => void load(batch), "trial-refresh");
  signal.addEventListener("abort", () => root.replaceChildren(), { once: true });
  root.replaceChildren(el("h2", {}, t("ops.trials") + " · " + workspace), el("p", { class: "muted" }, h("scope")), status, body);
  async function load(batchId?: string, command?: "start" | "stop", data?: object) {
    if (busy || signal.aborted || workspace !== ctx.getWorkspace() || command && !ctx.canWrite()) return;
    busy = true;
    body.inert = true;
    body.setAttribute("aria-busy", "true");
    status.textContent = t("live.loading");
    try {
      const query = new URLSearchParams({ workspace, ...(batchId && { batchId }) });
      const path = endpoint + (command ? "/" + command : "?" + query);
      const view = await (await ctx.request(path, signal, data)).json() as HookTrialView;
      if (signal.aborted || workspace !== ctx.getWorkspace()) return;
      const { active, report, details, history } = view;
      const bar = el("div", { class: "inline-form" }, refresh(report?.batchId));
      const batches = new Map(history.map((entry) => [entry.batchId, entry]));
      if (active) batches.set(active.batchId, active);
      if (report) batches.set(report.batchId, report);
      if (batches.size) bar.append(choice(h("batch"), [...batches.values()].map((entry) =>
        [entry.batchId, entry.candidateVersion + " · " + when(entry.startedAt) + " · " + entry.batchId.slice(0, 8)]),
      report?.batchId ?? "", (next) => void load(next)));
      status.textContent = "";
      body.replaceChildren(bar);
      if (active) {
        bar.append(el("strong", {}, h("active") + " · " + active.candidateVersion + " · " + active.sampled + "/" + active.maxReviews));
        if (ctx.canWrite() && report?.batchId === active.batchId) bar.append(action(h("stop"), () =>
          void load(undefined, "stop", { batchId: active.batchId }), "trial-stop"));
      } else if (ctx.canWrite()) {
        const form = candidateForm(ctx, (config) => void load(undefined, "start", config));
        body.append(report ? el("details", {}, el("summary", {}, h("configure")), form) : form);
      }
      if (report) body.append(impact(report, t), comparisons(details, t, workspace));
      else body.append(el("p", { class: "muted" }, t("ops.empty")));
    } catch (error) {
      if (signal.aborted) return;
      const code = object(error) ? error.status : error;
      if (code === 400 && command === "start") status.textContent = h("invalid");
      else {
        body.replaceChildren(refresh());
        status.textContent = code === 401 || code === 403 ? t("status.denied") :
          code === 409 ? t("ops.changes") : t("ops.failed");
      }
    } finally {
      busy = body.inert = false;
      body.removeAttribute("aria-busy");
    }
  }
  void load();
}

export async function runTrialComparison(
  request: OpsPanelsContext["request"], workspace: string, runId: string, signal: AbortSignal, t: Translate,
) {
  const response = await request(endpoint + "?" + new URLSearchParams({ workspace, runId }), signal);
  const view = await response.json() as HookTrialView;
  const details = view.details.filter((item) => item.runId === runId);
  if (!details.length) return;
  return comparisons(details, t);
}
