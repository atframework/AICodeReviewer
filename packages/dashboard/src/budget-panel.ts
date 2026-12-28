import { action, choice, el, table } from "./form-fields.js";
import type { OpsPanelsContext } from "./ops-panels.js";

interface Reservation {
  utcDate: string;
  physicalCallId: string;
  operationId?: string;
  purpose: string;
  estimatedMicros: number;
  settledMicros?: number;
  state: "reserved" | "settled" | "released" | "unknown";
  unknownCost?: boolean;
  receiptRevision?: number;
}

export function mountBudgetReceipts({ request, t }: Pick<OpsPanelsContext, "request" | "t">) {
  const root = document.querySelector<HTMLDetailsElement>("[data-budget-receipts]")!;
  const body = root.querySelector("div")!;
  let current: AbortController | undefined;

  function clear() {
    current?.abort();
    root.ontoggle = null;
    root.open = false;
    body.replaceChildren();
  }

  function setup(amount: (micros: number) => string) {
    current?.abort();
    const day = el("input", { type: "date" });
    const call = el("input", { type: "search", placeholder: t("budget.physicalId"), "aria-label": t("budget.physicalId") });
    const find = el("button", { type: "submit" }, t("budget.trace"));
    const output = el("div", { role: "status", "data-testid": "budget-results" });
    const note = el("p", { class: "muted" });
    const account = choice(t("budget.account"), [
      ["background", t("budget.background")], ["knowledge", t("budget.knowledge")], ["diagnosis", t("budget.diagnosis")],
    ], "background", () => {
      call.value = "";
      void load();
    });
    const filters = el("form", { class: "inline-form" },
      el("label", { class: "stack-label" }, t("budget.account"), account),
      el("label", { class: "stack-label" }, t("budget.receiptDay"), day), call, find,
      action(t("budget.list"), () => {
        day.value = call.value = "";
        void load();
      }));
    filters.onsubmit = (e) => { e.preventDefault(); void load(); };
    filters.oninput = () => { current?.abort(); output.replaceChildren(); };

    async function load(offset = 0) {
      current?.abort();
      const controller = current = new AbortController();
      const query = new URLSearchParams({ offset: String(offset), utcDate: day.value, physicalCallId: call.value.trim() });
      const ledger = account.value;
      if (ledger !== "background") query.set("account", ledger);
      note.hidden = ledger === "background";
      note.textContent = note.hidden ? "" : t("budget." + ledger + "Note");
      output.replaceChildren(el("p", {}, t("live.loading")));
      try {
        const response = await request("/api/admin/budget/reservations?" + query, controller.signal);
        const page = await response.json() as { items: Reservation[]; total: number; limit: number };
        if (controller.signal.aborted) return;
        if (!page.items.length && offset) return void load();
        output.replaceChildren();
        if (!page.items.length) {
          output.append(el("p", {}, t("ops.empty")));
          return;
        }
        output.append(table(["UTC", t("budget.operation"), t("budget.physicalId"), t("budget.purpose"),
          t("budget.reserved"), t("budget.settled"), t("budget.receipt")],
          page.items.map((item) => [
            action(item.utcDate, () => {
              day.value = item.utcDate;
              call.value = item.physicalCallId;
              void load();
            }), el("code", {}, item.operationId ?? "—"), el("code", {}, item.physicalCallId),
            ledger === "background" ? item.purpose : t("budget." + ledger), amount(item.estimatedMicros),
            item.unknownCost || item.state === "unknown" ? t("budget.pendingCost") :
              item.state === "settled" && item.settledMicros !== undefined ? amount(item.settledMicros) : t("budget." + item.state),
            String(item.receiptRevision ?? "—"),
          ]), "budget-receipts"));
        if (offset > 0) output.append(action(t("inventory.previous"), () => void load(offset - page.limit)));
        if (offset + page.limit < page.total) output.append(action(t("inventory.next"), () => void load(offset + page.limit)));
      } catch (error) {
        if (!controller.signal.aborted) output.textContent = t((error as { status?: number }).status === 403 ? "status.denied" : "ops.failed");
      }
    }
    body.replaceChildren(filters, note, output);
    root.ontoggle = () => { if (root.open) void load(); else current?.abort(); };
    if (root.open) void load();
  }
  return { clear, setup };
}
