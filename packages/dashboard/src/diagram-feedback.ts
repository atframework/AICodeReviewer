import type {
  DiagramFeedbackItem, DiagramFeedbackReview, DiagramFeedbackSubmission, DiagramFeedbackView, DiagramView,
} from "@aicr/plugin-sdk/browser";

import { action, choice, el, object, table } from "./form-fields.js";
import type { OpsPanelsContext } from "./ops-panels.js";

export type DiagramContext = Pick<OpsPanelsContext, "request" | "t" | "getWorkspace">;
const path = "/api/admin/feedback/diagram";

export function mountDiagramFeedback(
  root: HTMLElement, ctx: DiagramContext, signal: AbortSignal, diagram?: DiagramView, policyChanged?: () => void,
) {
  const { t } = ctx;
  const d = (key: string) => t("diagram." + key);
  const workspace = ctx.getWorkspace();
  const status = el("p", { role: "status" });
  const body = el("div", { class: "stats-group" });
  const controls = el("div", { class: "inline-form" });
  const target = el("span", { class: "pill" });
  let findingId: string | undefined;
  let elementId: string | undefined;
  let filter = "";
  let busy = false;
  let page = "";
  let requestId = "";
  const note = el("textarea", { rows: "2", maxlength: "512", "aria-label": d("explain"), placeholder: d("explain") });
  const category = choice(d("feedback"), [["incorrect", d("incorrect")], ["incomplete", d("incomplete")]], "incorrect",
    () => { requestId = ""; });
  note.oninput = () => { requestId = ""; };
  function select(finding?: string, element?: string) {
    if (finding !== findingId || element !== elementId) {
      requestId = "";
      note.value = "";
    }
    findingId = finding;
    elementId = element;
    const panel = diagram?.panels.find((p) => p.findingId === finding);
    target.textContent = panel ? "#" + panel.number + (element ? " · " + element : "") : d("whole");
  }
  select();

  function submit() {
    if (!diagram) return;
    requestId ||= crypto.randomUUID();
    void load({ runId: diagram.runId, reportId: diagram.reportId, digest: diagram.digest, requestId,
      category: category.value as DiagramFeedbackSubmission["category"],
      ...(findingId && { findingId }), ...(elementId && { elementId }), ...(note.value.trim() && { text: note.value.trim() }) });
  }

  function review(item: DiagramFeedbackItem) {
    const reason = el("textarea", { rows: "2", required: "", maxlength: "512", "aria-label": d("reason"), placeholder: d("reason") });
    const scope = choice(d("scope"), [["relation", d("relation")], ["layout", d("layout")]], "relation", () => {});
    const corrected = el("input", { placeholder: d("correctedRun"), "aria-label": d("correctedRun") });
    const actions = item.status === "confirmed" ? ["revoke", "correct"] : ["confirm", "dismiss"];
    const kind = choice(d("review"), actions.map((key) => [key, d(key)]), actions[0]!, sync);
    function sync() {
      scope.hidden = kind.value !== "confirm";
      corrected.hidden = kind.value !== "correct";
      corrected.required = !corrected.hidden;
    }
    sync();
    const form = el("form", { "data-testid": "diagram-review", class: "inline-form" },
      kind, scope, corrected, reason, el("button", { type: "submit" }, d("review")));
    form.onsubmit = (event) => {
      event.preventDefault();
      if (!reason.value.trim()) return;
      const common = { id: item.id, expectedVersion: item.version, reason: reason.value.trim() };
      const decision = kind.value;
      if (decision === "confirm") void load({ ...common, action: "confirm", scope: scope.value === "layout" ? "layout" : "relation" });
      else if (decision === "correct") void load({ ...common, action: "correct", correctedRunId: corrected.value.trim() });
      else if (decision === "dismiss" || decision === "revoke") void load({ ...common, action: decision });
    };
    return form;
  }

  function render(view: DiagramFeedbackView) {
    controls.replaceChildren(action(t("app.refresh"), () => void load(), "diagram-feedback-refresh"));
    const states = ["pending", "confirmed", "dismissed", "corrected", "revoked", "unresolved"] as const;
    body.replaceChildren();
    if (diagram && view.canSubmit && diagram.canSubmitFeedback !== false) {
      body.append(el("div", { class: "inline-form", "data-testid": "diagram-submit" }, target, category, note,
        action(d("submit"), submit, "diagram-submit-button")));
    }
    if (!diagram) {
      controls.append(choice(d("status"), [["", t("chain.all")], ...states.map((s) => [s, d(s)] as const)], filter,
        (next) => { filter = next; void load(); }));
      const keys = ["active", "diagrams", ...states] as const;
      body.append(table(keys.map(d), [keys.map((k) => String(view.summary[k]))], "diagram-feedback-summary"));
      const reasons = Object.entries(view.summary.unresolvedReasons);
      if (reasons.length) body.append(el("p", {}, reasons.map(([key, count]) => key + " × " + count).join(" · ")));
    }
    for (const item of view.items) {
      const panel = diagram?.panels.find((p) => p.findingId === item.findingId);
      const section = el("article", { class: "sub-panel", "data-feedback-id": item.id },
        el("h4", {}, [d(item.category), d(item.status), item.scope && d(item.scope), item.withdrawn && d("withdrawn")].filter(Boolean).join(" · ")),
        el("p", { class: "muted" }, [item.provider, item.format, item.diagramVersion, item.digest?.slice(0, 12),
          panel ? "#" + panel.number : item.findingId, item.elementId, new Date(item.at).toLocaleString(document.documentElement.lang)]
          .filter(Boolean).join(" · ")), el("p", {}, item.text));
      if (item.reason) section.append(el("p", {}, d("reason") + " · " + item.reason));
      if (item.correctedRunId) section.append(el("code", {}, item.correctedRunId));
      if (!diagram && item.runId && item.reportId) {
        const params = new URLSearchParams({ locale: document.documentElement.lang, workspace, run: item.runId, report: item.reportId });
        section.append(el("a", { href: "/admin?" + params + "#live" }, d("open") + " · " + item.reportId));
      }
      if (view.canReview && (item.status === "confirmed" || item.status === "pending" && !item.withdrawn)) section.append(review(item));
      body.append(section);
    }
    if (!view.items.length && !diagram) body.append(t("ops.empty"));
    if (page) body.append(action(d("firstPage"), () => void load()));
    if (view.next) body.append(action(t("trial.next"), () => void load(undefined, view.next)));
  }

  async function load(write?: DiagramFeedbackSubmission | DiagramFeedbackReview, cursor?: string) {
    if (signal.aborted || busy || workspace !== ctx.getWorkspace()) return;
    busy = body.inert = controls.inert = true;
    status.textContent = t("live.loading");
    try {
      if (write) {
        const url = "action" in write ? path + "/" + encodeURIComponent(write.id) + "/review" : path;
        await ctx.request(url, signal, write);
        if (signal.aborted) return;
        if ("action" in write && policyChanged) {
          policyChanged();
          return;
        }
        if (!("action" in write)) {
          note.value = requestId = "";
          filter = "";
        }
      }
      const query = new URLSearchParams({ workspace, ...(diagram && { runId: diagram.runId }),
        ...(filter && { status: filter }), ...(cursor && { cursor }) });
      const view = await (await ctx.request(path + "?" + query, signal)).json() as DiagramFeedbackView;
      if (signal.aborted || workspace !== ctx.getWorkspace()) return;
      page = cursor ?? "";
      render(view);
      status.textContent = write ? d("saved") : "";
    } catch (error) {
      if (signal.aborted) return;
      const code = object(error) ? error.status : error;
      controls.replaceChildren(action(t("app.refresh"), () => void load()));
      body.replaceChildren();
      status.textContent = code === 409 ? t("ops.changes") :
        code === 401 || code === 403 ? t("status.denied") : code === 410 ? t("status.expired") : t("ops.failed");
    } finally { busy = body.inert = controls.inert = false; }
  }
  root.replaceChildren(el("h3", {}, d("feedback")), el("p", { class: "muted" }, d("independent")), controls, status, body);
  signal.addEventListener("abort", () => root.replaceChildren(), { once: true });
  void load();
  return select;
}
