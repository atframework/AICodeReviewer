import { action, choice, el, table } from "./form-fields.js";
import type { OpsPanelsContext } from "./ops-panels.js";

interface AccessData {
  repositories: { provider: string; repositoryId: string; instance: string }[];
  applications: { provider: string; applicationId: string; tenantId?: string; canReceive: boolean; verifiedDelivery?: boolean }[];
  grants: { id: string; provider: string; repositoryId: string; externalId: string; reason: string; expiresAt: number; version: number }[];
  bindings: { id: string; provider: string; externalId: string; imProvider: string; imExternalId: string; tenantId: string; version: number }[];
  legacy: { provider: string; externalId: string }[];
}
interface Challenge { imCode: string; vcsCode: string; expiresAt: number }
const local = (when: number) => new Date(when).toLocaleString(document.documentElement.lang);

export async function renderAccess(root: HTMLElement, ctx: OpsPanelsContext, signal: AbortSignal) {
  const { t } = ctx;
  const path = "/api/admin/feedback/access";
  const title = (key: string) => t("access." + key);
  const summary = el("p", { role: "status", class: "muted" }, t("live.loading"));
  root.replaceChildren(el("h3", {}, title("title")), el("p", { class: "muted" }, title("policy")), summary);
  let data: AccessData;
  try {
    data = await (await ctx.request(path, signal)).json() as AccessData;
    signal.throwIfAborted();
    summary.textContent = "";
  } catch {
    summary.textContent = title("denied");
    return;
  }
  const form = el("form", { class: "field-grid", "data-testid": "feedback-access" });
  const codes = el("div", { role: "status" });
  let clearCodes: number | undefined;
  function discard() {
    clearTimeout(clearCodes);
    codes.replaceChildren();
  }
  signal.addEventListener("abort", discard, { once: true });
  form.oninput = discard;
  let busy = false;
  async function save(payload: object, button: HTMLButtonElement, challenge = false) {
    if (busy || signal.aborted) return;
    busy = button.disabled = true;
    discard();
    summary.textContent = t("live.loading");
    try {
      const response = await ctx.request(path, signal, payload);
      if (challenge) {
        const result = await response.json() as Challenge;
        signal.throwIfAborted();
        summary.textContent = "";
        codes.replaceChildren(el("p", { class: "notice-amber" }, title("codes")),
          el("pre", { class: "code-preview" }, "IM · " + result.imCode + "\nVCS · " + result.vcsCode),
          el("time", {}, local(result.expiresAt)));
        clearCodes = window.setTimeout(discard, Math.max(0, result.expiresAt - Date.now()));
      } else if (!signal.aborted) await renderAccess(root, ctx, signal);
    } catch {
      if (!signal.aborted) summary.textContent = t("ops.failed");
    } finally { busy = button.disabled = false; }
  }
  const revoke = (item: { id: string; version: number }, operation: "revoke" | "unlink") => {
    const button = action(title(operation), () => {
      if (window.confirm(title("confirm"))) void save({ action: operation, id: item.id, expectedVersion: item.version }, button);
    });
    return button;
  };
  const user = el("input", { name: "externalId", required: "", autocomplete: "off" });
  const reasons = el("input", { name: "reason", required: "" });
  const expires = el("input", { name: "expiresAt", type: "datetime-local", required: "" });
  const repo = choice(title("repository"), data.repositories.map((r, i) =>
    [String(i), [r.provider, r.instance, r.repositoryId].filter(Boolean).join(" · ")]), "0", discard);
  const label = (key: string, field: HTMLElement) => el("label", { class: "stack-label" }, title(key), field);
  const target = () => {
    const { provider, repositoryId } = data.repositories[repo.selectedIndex]!;
    return { provider, repositoryId, externalId: user.value.trim() };
  };
  form.append(label("repository", repo), label("user", user));
  form.onsubmit = (ev) => ev.preventDefault();
  const enabledIm = data.applications.filter((app) => app.tenantId && app.canReceive);
  if (data.repositories.length) {
    const grant = action(title("grant"), () => {
      if (!user.reportValidity() || !reasons.reportValidity() || !expires.reportValidity()) return;
      void save({ ...target(), action: "grant", reason: reasons.value.trim(), expiresAt: Date.parse(expires.value) }, grant);
    }, "access-grant");
    form.append(label("reason", reasons), label("until", expires), grant);
    if (ctx.isPlatformAdmin() && enabledIm.length) {
      const im = choice(title("app"), enabledIm.map((app, i) =>
        [String(i), [app.provider, app.applicationId, app.tenantId].join(" · ")]), "0", discard);
      const member = el("input", { name: "imExternalId", required: "", autocomplete: "off" });
      const link = action(title("link"), () => {
        const app = enabledIm[im.selectedIndex]!;
        if (!user.reportValidity() || !member.reportValidity()) return;
        void save({ ...target(), action: "challenge", imProvider: app.provider, tenantId: app.tenantId,
          imExternalId: member.value.trim() }, link, true);
      }, "access-challenge");
      form.append(label("app", im), label("member", member), link);
    }
    root.append(form, codes);
  }
  root.append(el("div", { class: "inline-form" }, action(t("app.refresh"), () => {
    if (!busy) { discard(); void renderAccess(root, ctx, signal); }
  }), ...data.applications.map((app) =>
    el("span", { class: "pill" }, [app.provider, app.applicationId, title(app.canReceive ? "canReceive" : "noReceiver"), title(app.verifiedDelivery ? "verified" : "pending")].join(" · ")))),
    el("h3", {}, title("granted")),
    table(["repository", "user", "reason", "until"].map(title).concat(t("ops.actions")),
      data.grants.map((g) => [g.provider + " · " + g.repositoryId, g.externalId, g.reason, local(g.expiresAt), revoke(g, "revoke")]), "access-grants"));
  if (ctx.isPlatformAdmin()) root.append(el("h3", {}, title("linked")),
    table([title("tenant"), title("user"), title("member"), t("ops.actions")], data.bindings.map((b) =>
      [b.tenantId, b.provider + " · " + b.externalId, b.imProvider + " · " + b.imExternalId, revoke(b, "unlink")]), "access-bindings"));
  if (data.legacy.length) root.append(el("details", {}, el("summary", {}, title("legacy")),
    ...data.legacy.map((item) => el("p", {}, item.provider + " · " + item.externalId))));
}
