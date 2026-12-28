import type { AdminIssueCard, AdminIssueSummary } from "@aicr/plugin-sdk/browser";
import { action, choice, el, object } from "./form-fields.js";
import type { OpsPanelsContext } from "./ops-panels.js";

interface Evidence {
  readonly records: { id: string; status: string; project: string; configVersion: string; updatedAt: number }[];
  readonly receipts: { at: number; buildVersion: string; runId?: string; model?: string; sequence?: number; jobId?: string }[];
}

const when = (at: number) => el("time", { datetime: new Date(at).toISOString() }, new Date(at).toLocaleString(document.documentElement.lang));
const path = (id: string) => "/api/admin/improvements/" + encodeURIComponent(id);

export function issueMetrics(summary: AdminIssueSummary, to: number, t: OpsPanelsContext["t"], explain: (key: string) => string) {
  const rate = (n: number) => summary.total ? (100 * n / summary.total).toFixed(1) + "% · " + n + "/" + summary.total : "—";
  const age = summary.oldestOpenAt === undefined ? "—" : (Math.max(0, to - summary.oldestOpenAt) / 3_600_000).toFixed(1);
  const values = [["open", String(summary.open)], ["age", age], ["autoRate", rate(summary.autoRecovered)], ["recurRate", rate(summary.recurred)]];
  const panel = el("section", { "data-testid": "issue-stats" }, el("div", { class: "kpi-grid" }, ...values.map(([key, value]) =>
    el("div", { class: "sub-panel" }, el("div", { class: "kpi-label" }, t("issue." + key)), el("strong", {}, value!)))),
    el("p", { class: "muted" }, t("issue.scopeHint")));
  const failures = Object.entries(summary.failures);
  if (failures.length) panel.append(el("details", {}, el("summary", {}, t("issue.blockers")),
    ...failures.map(([reason, count]) => el("p", {}, count + " · " + explain(reason)))));
  return panel;
}

export function issueControls(ctx: OpsPanelsContext, signal: AbortSignal, global: boolean, refreshLocal: () => void) {
  const { t } = ctx;
  const label = (key: string) => t("issue." + key);
  const title = (key: string) => t("ops." + key);
  const selected = new Map<string, AdminIssueCard>();
  const workspace = ctx.getWorkspace();
  const count = el("strong");
  const note = () => el("textarea", { rows: "2", maxlength: "2048", placeholder: title("note"), "aria-label": title("note") });

  function error(status: HTMLElement, e: unknown) {
    if (!signal.aborted) status.textContent = e === 409 || object(e) && e.status === 409 ? title("changes") : title("failed");
  }

  async function submit(box: HTMLElement, status: HTMLElement, id: string, op: string, data: object) {
    if (signal.aborted || global || !ctx.canWrite() || ctx.getWorkspace() !== workspace || box.hasAttribute("aria-busy")) return;
    box.setAttribute("aria-busy", "true");
    try {
      await ctx.request(path(id) + "/" + op + "?" + new URLSearchParams({ workspace }), signal, data);
      if (!signal.aborted) refreshLocal();
    } catch (e) { error(status, e); }
    finally { box.removeAttribute("aria-busy"); }
  }

  const batch = el("div", { class: "issue-batch", "data-testid": "issue-batch" });
  const message = note();
  const batchStatus = el("span", { role: "status" });
  const operation = choice(label("batch"), ["reply", "observe", "recheck"].map(id => [id, title(id)]), "reply", () => {});
  const apply = action(label("apply"), () => {
    if (!selected.size || !message.value.trim()) { batchStatus.textContent = label("needNote"); return; }
    const items = Array.from(selected.values(), ({ cardId, version }) => ({ cardId, version }));
    void submit(batch, batchStatus, "batch", operation.value, { items, note: message.value });
  });
  batch.append(count, operation, message, apply, batchStatus);
  batch.hidden = true;

  function manual(card: AdminIssueCard) {
    const box = el("details", { "data-testid": "issue-manual" }, el("summary", {}, label("manual")));
    const active = card.status === "open" || card.status === "observing";
    const canCheck = active && !card.check && card.assessment?.next !== "disabled";
    const status = el("span", { role: "status" });
    const text = note();
    const verification = el("input", { maxlength: "2048", placeholder: title("verification"), "aria-label": title("verification") });
    const version = el("input", { maxlength: "96", placeholder: title("verifiedVersion"), "aria-label": title("verifiedVersion") });
    const hints = ["none", "code_fix", "verify_recovery", "check_receipt", "retry_later", "no_action"];
    const guidance = choice(label("guidance"), hints.map(hint => [hint, label("hint." + hint)]), "none", () => {});
    const send = (op: string) => {
      if (!text.value.trim() && ["reply", "task", "resolve", "close", "withdraw"].includes(op)) {
        status.textContent = label("needNote"); return;
      }
      if (op === "resolve" && (!verification.value.trim() || !version.value.trim())) {
        status.textContent = label("resolve_hint"); return;
      }
      void submit(box, status, card.cardId, op, { version: card.version, note: text.value.trim(),
        ...(op === "reply" && active && guidance.value !== "none" && { guidance: guidance.value }),
        ...(op === "resolve" && { verification: verification.value, verifiedVersion: version.value }) });
    };
    const operations = [
      ...(card.status === "open" ? ["observe"] : ["reopen"]),
      ...(active && !card.assessment?.task ? ["task"] : []),
      ...(canCheck && card.assessment?.repairEnabled ? ["repair"] : []),
      ...(card.status !== "resolved" ? ["resolve"] : []),
      ...(card.status !== "closed" ? ["close"] : []),
      ...(card.status !== "withdrawn" ? ["withdraw"] : []),
    ];
    const fields = el("div", { class: "inline-form" }, verification, version);
    const save = action(label("apply"), () => { if (op.value) send(op.value); });
    const op = choice(label("select"), [["", label("select")], ...operations.map(id => [id, title(id)] as const)], "", value => {
      fields.hidden = value !== "resolve";
      save.disabled = !value;
    });
    fields.hidden = true;
    save.disabled = true;
    const check = action(title("recheck"), () => send("recheck"));
    check.disabled = !canCheck;
    box.append(el("p", { class: "muted" }, label("replyHint")), text,
      el("div", { class: "inline-form" }, active ? guidance : "", action(title("reply"), () => send("reply")), check),
      el("p", { class: "muted" }, label("resolve_hint")), el("div", { class: "inline-form" }, op, fields, save), status);
    return box;
  }

  function evidence(card: AdminIssueCard) {
    const content = el("div");
    const details = el("details", { "data-testid": "issue-evidence" }, el("summary", {}, label("evidence")), content);
    let loaded = false;
    details.ontoggle = async () => {
      if (loaded || !details.open || signal.aborted) return;
      loaded = true;
      try {
        const result = await ctx.request(path(card.cardId) + "?" + new URLSearchParams({ workspace: card.workspaceUid }),
          signal, undefined, "GET", card.workspaceUid);
        const data = await result.json() as Evidence;
        if (signal.aborted) return;
        content.append(el("p", {}, label("recent")));
        for (const record of data.records) {
          const run = action(record.id, () => ctx.onOpenRun(record.id, card.workspaceUid));
          content.append(el("div", { class: "inline-form" }, run, record.status, record.project, label("config") + " " + record.configVersion,
            when(record.updatedAt)));
        }
        for (const receipt of data.receipts) content.append(el("p", {}, when(receipt.at), " · ",
          [receipt.sequence, receipt.buildVersion, receipt.runId, receipt.model, receipt.jobId].filter(Boolean).join(" · ")));
        if (!data.records.length && !data.receipts.length) content.append(el("p", {}, title("empty")));
      } catch (e) { loaded = false; error(content, e); }
    };
    return details;
  }

  function attach(block: HTMLElement, card: AdminIssueCard) {
    const assessment = card.assessment;
    const head = block.querySelector(".panel-bar");
    if (assessment) {
      const { severity, task, next, nextAt } = assessment;
      const color = severity === "high" ? "danger" : severity === "medium" ? "amber" : "teal";
      head?.append(el("span", { class: "pill pill-" + color }, label("origin." + assessment.source) + " · " + label("severity." + severity)));
      const line = el("div", { class: "inline-form issue-next" }, label("next." + next));
      if (nextAt !== undefined) line.append(label("eligible"), when(nextAt));
      if (task) line.append(el("code", {}, task.id), label("task." + task.state), when(task.createdAt));
      head?.after(line);
    }
    block.append(evidence(card));
    if (card.workspaceUid !== workspace || document.body.dataset.workspaceScope === "all") {
      block.append(action(label("switch") + " · " + card.workspaceUid, () => ctx.onSwitchWorkspace(card.workspaceUid)));
    } else if (global) {
      block.append(action(label("switch") + " · " + workspace, refreshLocal));
    } else if (ctx.canWrite()) {
      if (card.status === "open") {
        const select = el("input", { type: "checkbox", "aria-label": label("selectCard") + " " + card.reasonCode });
        select.onchange = () => {
          if (select.checked && selected.size >= 20) {
            select.checked = false;
            batchStatus.textContent = label("max");
            return;
          }
          if (select.checked) selected.set(card.cardId, card);
          else selected.delete(card.cardId);
          const blocked = Array.from(selected.values()).some(item => item.check || item.assessment?.next === "disabled");
          operation.querySelector<HTMLOptionElement>('[value="recheck"]')!.disabled = blocked;
          if (blocked && operation.value === "recheck") operation.value = "reply";
          batch.hidden = selected.size === 0;
          count.textContent = workspace + " · " + label("batch") + " " + selected.size;
          batchStatus.textContent = "";
        };
        head?.prepend(select);
      }
      block.append(manual(card));
    }
  }

  return { batch, attach };
}
