import type { AdminContributionView } from "@aicr/plugin-sdk/browser";

import type { InventoryEntry, InventoryPage, RouteEntry } from "./admin-inventory.js";
import { action, choice, el, table } from "./form-fields.js";
import type { OpsPanelsContext } from "./ops-panels.js";
import { mountPluginDataPanel } from "./plugin-data-panel.js";

type Kind = "plugins" | "routes";
const filters = () => ({ query: "", type: "", status: "", owner: "", cursor: "", workspace: "all", limit: "20" });

export function mountInventory(ctx: Pick<OpsPanelsContext, "request" | "t" | "summarize" | "getWorkspace">) {
  const { request, t, summarize } = ctx;
  const root = document.querySelector<HTMLElement>("[data-inventory]")!;
  const data = document.querySelector<HTMLElement>("[data-plugin-data]");
  const pluginData = data && mountPluginDataPanel(data, ctx);
  const details = document.querySelector<HTMLElement>("[data-plugin-details]")!;
  const state = { plugins: filters(), routes: filters() };
  let kind: Kind = new URLSearchParams(location.search).get("inventory") === "routes" ? "routes" : "plugins";
  let current: AbortController | undefined;
  let detail: AbortController | undefined;
  let timer: number | undefined;
  let anchor: HTMLElement | undefined;
  let active = false;
  let serial = 0;
  const snapshots = new Map<number, { filters: typeof state; focus?: string; y: number }>();
  details.onkeydown = (event) => { if (event.key === "Escape") close(); };

  function close(restore = true) {
    detail?.abort();
    pluginData?.clear();
    details.replaceChildren();
    details.hidden = true;
    if (restore) anchor?.focus();
    anchor = undefined;
  }

  function clear(reset = true) {
    active = false;
    current?.abort();
    clearTimeout(timer);
    close(false);
    root.replaceChildren();
    if (reset) {
      state.plugins = filters();
      state.routes = filters();
      snapshots.clear();
    }
  }

  function drill(next: Kind, owner: string, source: HTMLElement) {
    // Keep search terms in this page's memory only. Back and forward must
    // re-authorize the saved cursor before restoring focus to a matching row.
    const id = ++serial;
    snapshots.set(id, { filters: structuredClone(state), focus: source.dataset.link!, y: scrollY });
    history.replaceState({ inventory: id }, "");
    history.pushState({ inventory: ++serial }, "");
    show(next, owner);
  }

  function show(next: Kind = kind, owner = "", restore = false) {
    active = true;
    clearTimeout(timer);
    close(false);
    kind = next;
    const snapshot = restore ? snapshots.get(history.state?.inventory) : undefined;
    if (snapshot) Object.assign(state, structuredClone(snapshot.filters));
    const filter = state[kind];
    if (owner) Object.assign(filter, filters(), { owner, workspace: state[kind === "routes" ? "plugins" : "routes"].workspace });
    const url = new URL(location.href);
    url.searchParams.set("inventory", kind);
    history.replaceState(history.state, "", url);
    const routes = kind === "routes";
    const tabs = el("div", { class: "sub-tabs" });
    for (const key of ["plugins", "routes"] as const) {
      const tab = action(t("inventory." + key), () => show(key), "inventory-" + key);
      tab.setAttribute("aria-pressed", String(kind === key));
      tabs.append(tab);
    }
    const output = el("div", { "aria-live": "polite", class: "inventory-output" });
    const search = el("input", { type: "search", placeholder: t("inventory.search"), "aria-label": t("inventory.search") });
    search.value = filter.query;
    search.oninput = () => {
      clearTimeout(timer);
      current?.abort();
      close(false);
      filter.query = search.value;
      timer = window.setTimeout(() => void load(""), 230);
    };
    const options = (values: string[], group: string): [string, string][] =>
      [["", t("inventory." + group)], ...values.map((id): [string, string] =>
        [id, routes ? group === "method" ? id : t("routes.scope." + (id === "shared" ? "shared" : "local")) : t("plugins." + id)])];
    const selectScope = choice(t("inventory.scope"), [["all", t("inventory.all")],
      [ctx.getWorkspace(), ctx.getWorkspace()]], filter.workspace, (value) => { filter.workspace = value; void load(""); });
    selectScope.dataset["testid"] = kind + "-scope-select";
    const controls = el("div", { class: "inline-form inventory-controls" }, search, selectScope,
      choice(t(routes ? "inventory.method" : "inventory.type"), routes
        ? options(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"], "method")
        : options(["builtin", "hosted"], "type"), filter.type, (value) => { filter.type = value; void load(""); }),
      choice(t("inventory.status"), routes ? options(["shared", "workspace"], "status") :
        options(["registered", "mounted"], "status"), filter.status, (value) => { filter.status = value; void load(""); }),
      choice(t("inventory.size"), ["20", "50", "100"].map((v) => [v, summarize("inventory.count", { count: v })]),
        filter.limit, (value) => { filter.limit = value; void load(""); }), action(t("app.refresh"), () => void load(filter.cursor)));
    if (filter.owner) {
      if (history.state?.inventory) controls.append(action(t("inventory.back"), () => history.back(), "inventory-back"));
      controls.append(action(t("inventory.clear"), () => { filter.owner = filter.cursor = ""; show(); }));
    }
    root.replaceChildren(tabs, controls, output);
    if (owner) tabs.querySelector<HTMLButtonElement>("[aria-pressed=true]")?.focus();

    function renderPage(page: InventoryPage, stale: boolean) {
      const previous = action(t("inventory.previous"), () => void load(page.previous!), "inventory-previous");
      const nextPage = action(t("inventory.next"), () => void load(page.next!), "inventory-next");
      previous.disabled = !page.previous;
      nextPage.disabled = !page.next;
      const end = Math.min(page.total, page.start + Number(filter.limit));
      const pager = el("div", { class: "inline-form" },
        el("span", { class: "muted" }, [page.total ? page.start + 1 : 0, end].join("–") + " / ",
          el("strong", { "data-testid": kind + "-count" }, String(page.total))));
      if (page.previous || page.next) pager.append(previous, nextPage);
      if (stale) pager.append(el("span", { class: "notice-amber" }, t("inventory.changed")));
      output.replaceChildren(pager);
      if (!page.total) {
        const hasFilter = filter.query || filter.status || filter.type || filter.owner;
        output.append(el("p", { "data-testid": kind + "-empty" }, t(hasFilter ? "inventory.noResults" : kind + ".empty")));
      } else if (page.routes) output.append(renderRoutes(page.routes));
      else output.append(el("div", { class: "inventory-list" }, ...(page.plugins ?? []).map(renderPlugin)));
    }

    let restoring = snapshot;
    async function load(cursor: string, stale = false, removed = false) {
      clearTimeout(timer);
      if (!removed) close(false);
      current?.abort();
      const control = new AbortController();
      current = control;
      const query = new URLSearchParams({ workspace: filter.workspace, q: filter.query, type: filter.type,
        status: filter.status, limit: filter.limit, owner: filter.owner });
      if (cursor) query.set("cursor", cursor);
      output.replaceChildren(el("p", {}, t("live.loading")));
      try {
        const response = await request("/api/admin/" + kind + "?" + query, control.signal);
        const page = await response.json() as InventoryPage;
        if (control.signal.aborted) return;
        filter.cursor = cursor;
        renderPage(page, stale);
        const id = history.state?.inventory;
        if (id) snapshots.set(id, { filters: structuredClone(state), y: scrollY });
        if (restoring && !stale) {
          window.scrollTo(0, restoring.y);
          if (restoring.focus) output.querySelector<HTMLElement>('[data-link="' + CSS.escape(restoring.focus) + '"]')?.focus();
        }
        restoring = undefined;
        if (stale || removed) (output.querySelector<HTMLButtonElement>("button:enabled") ?? search).focus();
      } catch (error) {
        if (control.signal.aborted) return;
        const code = typeof error === "number" ? error : (error as { status?: number })?.status;
        if (code === 409 && cursor) return void load("", true, removed);
        output.replaceChildren(el("p", { role: "alert" }, t(code === 403 ? "status.denied" : "ops.failed")),
          action(t("app.refresh"), () => void load(cursor)));
      }
    }

    function related(text: string, key: string, link: string) {
      const open = action(text, () => drill(routes ? "plugins" : "routes", key, open));
      open.dataset.link = link;
      return open;
    }

    function renderRoutes(entries: RouteEntry[]) {
      return table(["method", "path", "scope", "workspace", "plugin", "auth"].map((key) => t("routes.col." + key)),
        entries.map((r) => [r.method, el("code", {}, r.path), t(r.scope === "shared" ? "routes.scope.shared" : "routes.scope.local"),
          r.workspaceId ?? "—", r.owner ? related(r.plugin ?? r.contributionId, r.owner, [r.method, r.path, r.owner].join("/")) : r.contributionId, r.authMode ?? "—"]),
        "mounted-routes-table");
    }

    function renderPlugin(item: InventoryEntry) {
      const open = action(item.pluginId, () => void expand(item, open));
      open.className = "link-btn";
      open.title = item.pluginId;
      return el("article", { class: "plugin-card", "data-plugin-id": item.pluginId },
        el("div", {}, el("h3", {}, open), el("span", { class: "muted" }, "v" + item.version + (item.workspace ? " · " + item.workspace : ""))),
        el("div", { class: "inventory-tags" }, el("span", { class: "pill" }, item.kind ? t("plugins." + item.kind) : "—"),
          el("span", { class: "pill pill-teal" }, item.status ? t("plugins." + item.status) : "—")),
        el("p", { class: "muted inventory-summary" }, item.summary || "—"),
        el("div", {}, el("span", { class: "muted" }, summarize("inventory.instances", { count: item.instanceCount })),
          related(t("inventory.routes") + " " + item.routes, item.key, item.key)));
    }

    async function expand(item: InventoryEntry, source: HTMLElement) {
      close(false);
      anchor = source;
      const control = new AbortController();
      detail = control;
      const exit = action(t("inventory.close"), () => close(), "plugin-detail-close");
      const content = el("div", {}, t("live.loading"));
      details.replaceChildren(el("div", { class: "panel-bar" }, el("strong", {}, item.pluginId), exit), content);
      details.hidden = false;
      exit.focus();
      try {
        const query = new URLSearchParams({ workspace: filter.workspace, detail: item.key });
        const response = await request("/api/admin/plugins?" + query, control.signal);
        const { plugin } = await response.json() as { plugin: AdminContributionView };
        if (control.signal.aborted) return;
        const copy = action(t("inventory.copy"), () => {
          void navigator.clipboard?.writeText(plugin.pluginId).then(() => { copy.textContent = t("inventory.copied"); })
            .catch(() => { copy.textContent = t("ops.failed"); });
        });
        content.replaceChildren(el("div", { class: "inline-form" }, copy,
          el("span", {}, [plugin.version, plugin.manifestId, plugin.instanceId].filter(Boolean).join(" · "))),
          el("p", {}, (plugin.mountedWorkspaces ?? []).join(", ")),
          el("p", {}, (plugin.provides ?? []).join(" · ")),
          related(t("inventory.routes") + " " + item.routes, item.key, item.key),
          ...plugin.fields.map((f) => el("p", { "data-field": f.key }, f.key + " (" + f.kind + ")")));
        pluginData?.show(ctx.getWorkspace(), plugin, () => {
          details.hidden = true;
          void load(filter.cursor, false, true);
        });
      } catch {
        if (!control.signal.aborted) content.replaceChildren(el("p", { role: "alert" }, t("ops.failed")),
          action(t("app.refresh"), () => void expand(item, source)));
      }
    }
    void load(filter.cursor);
  }
  return { show, clear, refresh: () => { if (active) show(); }, kind: () => kind };
}
