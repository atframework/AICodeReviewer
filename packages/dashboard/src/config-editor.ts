import type { AdminConfigHistoryView } from "@aicr/plugin-sdk/browser";
import type { OpsPanelsContext } from "./ops-panels.js";
import { action, choice, el, object, renderConfigFields, sanitizePatch, table, valueText,
  type Capabilities, type Fields, type FieldSchema } from "./form-fields.js";

type Scope = "host" | "defaults" | "workspace";
type Operation = "edit" | "migrate" | "rollback" | "reset-baseline";
interface Schema {
  groups: { key: string; writable: boolean; inherits: boolean }[];
  platformAdmin: boolean;
  canWrite: boolean;
  canPublish: boolean;
  jsonSchema: FieldSchema;
  modelCapabilities: Record<string, Capabilities>;
}
interface Effective extends Fields {
  editorValues?: Fields;
  scope: Scope;
  expectedGeneration: string | null;
  generation: string | null;
  sources: Record<string, string>;
  dbScopes: Record<string, Scope>;
}
interface ModelImpact {
  chain: string;
  candidates: {
    binding: string;
    reasoningEffort: string | null;
    outputLimit: number | "dynamic";
    inputPerMtokMicros: number | null;
    outputPerMtokMicros: number | null;
    capacity?: { source: string; version: string | null; expiresAt: number | null; conflict: boolean;
      window: number | null; input: number | null; output: number | null };
  }[];
}
interface Preview {
  candidateId: string | null;
  digest: string | null;
  operationId?: string;
  expectedGeneration: string | null;
  changedKeys: string[];
  affectedWorkspaces: string[];
  inFlight?: number | null;
  diff: { path: string; before: unknown; after: unknown; beforeSource: string; afterSource: string }[];
  models?: { workspace: string; before: ModelImpact[]; after: ModelImpact[] }[];
  migration?: { path: string; status: string }[];
}
type History = Omit<AdminConfigHistoryView, "items"> & {
  items: (AdminConfigHistoryView["items"][number] & { legacy?: boolean; scope?: Scope; workspace?: string; actor?: string })[];
};

function assignAt(record: Fields, path: string[], value: unknown) {
  let target = record;
  for (const part of path.slice(0, -1)) {
    if (!Object.hasOwn(target, part) || !target[part] || typeof target[part] !== "object") target[part] = {};
    target = target[part] as Fields;
  }
  const last = path.at(-1)!;
  if (value === undefined) delete target[last];
  else target[last] = value;
}

function fieldValue(source: Fields, path: string): unknown {
  if (Object.hasOwn(source, path)) return source[path];
  // Aliases may contain dots. Resolve the longest matching own key first.
  for (let index = path.lastIndexOf("."); index > 0; index = path.lastIndexOf(".", index - 1)) {
    const key = path.slice(0, index);
    const nested = source[key];
    if (Object.hasOwn(source, key) && object(nested)) return fieldValue(nested, path.slice(index + 1));
  }
}

/** The editor stores a sparse patch. Whole arrays and chain definitions are
 * atomic, so editing an inherited candidate first copies that one definition. */
export function mountConfigEditor(ctx: OpsPanelsContext, onChange: () => void, showTrials: () => void) {
  const { t } = ctx;
  const summary = document.querySelector<HTMLElement>("[data-testid=config-summary]")!;
  const unsaved = document.querySelector<HTMLElement>("[data-testid=config-unsaved]")!;
  const controls = document.querySelector<HTMLElement>("[data-config-controls]")!;
  const effective = document.querySelector<HTMLElement>("[data-config-effective]")!;
  const draft = document.querySelector<HTMLElement>("[data-config-draft]")!;
  const history = document.querySelector<HTMLElement>("[data-config-history]")!;
  let scope: Scope = "workspace";
  let group = "";
  let schema: Schema | undefined;
  let view: Effective | undefined;
  let revisions: History | undefined;
  let preview: Preview | undefined;
  let operation: Operation = "edit";
  let target = "";
  let selectedPaths: string[] = [];
  let working: Fields = {};
  let patch: Fields = {};
  let manual = "";
  let dirty = false;
  let status = "";
  let search = "";
  let sourceFilter = "all";
  let errorPath = "";
  const effectiveDetails = document.querySelector<HTMLDetailsElement>("#effective-details")!;
  window.addEventListener("beforeunload", (event) => {
    if (dirty) { event.preventDefault(); event.returnValue = true; }
  });
  let requestId = 0;
  let controller: AbortController | undefined;
  const statusNode = el("p", { role: "status", class: "muted", "data-testid": "config-action-status" });
  const fields = el("fieldset", { class: "config-fields" });
  const advanced = el("textarea", { rows: "7", spellcheck: "false", class: "config-advanced", "data-testid": "config-draft-input" });
  const diff = el("div", { "data-config-diff": "" });
  const publish = action("", () => void commit(), "config-publish-btn");
  const path = (name: string) => "/api/admin/" + name + "?scope=" + scope;
  const signal = () => controller!.signal;

  function notify(message: string) {
    status = message;
    statusNode.textContent = message;
  }

  function setDirty(value: boolean) {
    dirty = value;
    unsaved.hidden = !dirty;
  }

  function locate(key: string) {
    const match = schema?.groups.find((entry) => key === entry.key || key.startsWith(entry.key + ".") ||
      key.includes("." + entry.key + ".") || key.endsWith("." + entry.key));
    if (!match) return;
    group = match.key;
    const select = draft.querySelector<HTMLSelectElement>('[data-testid="config-group"]');
    if (select) select.value = group;
    if (advanced.value !== manual) {
      const toggle = advanced.closest("details");
      if (toggle) toggle.open = true;
      advanced.focus();
      const name = JSON.stringify(key.split(".").at(-1));
      const index = advanced.value.indexOf(name);
      if (index >= 0) advanced.setSelectionRange(index, index + name.length);
      return;
    }
    renderFields();
    const nodes = [...fields.querySelectorAll<HTMLElement>("[data-field],[data-chain]")];
    const parts = key.slice(key.indexOf(group)).split(".");
    let node: HTMLElement | undefined;
    while (parts.length && !node) {
      const path = parts.join(".");
      node = nodes.find((row) => row.dataset.field === path || row.dataset.chain === path);
      parts.pop();
    }
    if (!node) { fields.scrollIntoView({ block: "center" }); return; }
    for (let target: HTMLElement | null = node; target; target = target.parentElement) {
      if (target instanceof HTMLDetailsElement) target.open = true;
    }
    if (errorPath === key) node.setAttribute("aria-invalid", "true");
    node.scrollIntoView({ block: "center" });
    node.focus({ preventScroll: true });
  }

  function failed(error: unknown) {
    const conflict = object(error) && error.status === 409 || error === 409;
    notify(t(conflict ? "config.conflict_err" : "config.action_err"));
    if (object(error) && typeof error.field === "string") {
      errorPath = error.field;
      statusNode.append(" ", el("code", {}, errorPath), action(t("edit.errors"), () => locate(errorPath)));
    }
    if (!conflict || !controller) return;
    const { signal } = controller;
    const current = requestId;
    void ctx.request(path("effective-config"), signal).then((r) => r.json() as Promise<Effective>).then((latest) => {
      if (signal.aborted || current !== requestId || !view) return;
      const changed = new Set([...Object.keys(view.sources), ...Object.keys(latest.sources)]);
      const rows = [...changed].filter((k) => JSON.stringify(fieldValue(view!, k)) !== JSON.stringify(fieldValue(latest, k)))
        .map((k) => [k, valueText(fieldValue(view!, k)), valueText(fieldValue(latest, k))]);
      diff.replaceChildren(el("h4", {}, t("edit.same")), table([t("edit.field"), t("edit.before"), t("edit.latest")], rows, "config-conflict"));
    }).catch(() => { /* The original conflict remains visible with the unsaved draft. */ });
  }

  function invalidate() {
    requestId++;
    errorPath = "";
    fields.querySelector("[aria-invalid]")?.removeAttribute("aria-invalid");
    preview = undefined;
    publish.disabled = true;
    diff.replaceChildren();
    notify(t("config.preview_empty"));
  }

  function edit(path: string[], next: unknown, refresh: boolean) {
    invalidate();
    setDirty(true);
    assignAt(working, path, next);
    let node: unknown = working;
    let atomic = path.length;
    for (const [i, part] of path.entries()) {
      node = (node as Fields)?.[part];
      if (Array.isArray(node) || (path[0] === "model_chains" && i === 1)) {
        atomic = i + 1;
        break;
      }
    }
    assignAt(patch, path.slice(0, atomic), node);
    manual = JSON.stringify(sanitizePatch(patch, true), null, 2);
    advanced.value = manual;
    if (refresh) renderFields();
  }

  function renderFields() {
    const selected = schema?.groups.find((item) => item.key === group);
    const shape = schema?.jsonSchema.properties?.[group];
    const open = new Set([...fields.querySelectorAll<HTMLElement>("details[open]")].map((node) => node.dataset.field));
    fields.replaceChildren();
    fields.disabled = !schema?.canWrite || !selected?.writable || advanced.value !== manual;
    if (!shape || !schema || !selected) return;
    const row = el("div", { class: "inline-form" }, el("code", {}, group));
    if (selected.inherits) row.append(action(t("edit.inherit"), () => edit([group], { $inherit: true }, true), "config-inherit"));
    if (selected.writable) row.append(action(t("edit.baseline"), () => edit([group], null, true), "config-remove-override"));
    else row.append(el("span", { class: "pill" }, t("edit.readonly")));
    fields.append(row);
    const value = working[group];
    if (value === null || object(value) && value.$inherit === true) {
      fields.append(el("p", {}, t(value === null ? "edit.baseline" : "edit.inherit")));
    } else fields.append(renderConfigFields(ctx, group, shape, value, schema.modelCapabilities ?? {}, edit, scope === "workspace"));
    for (const item of fields.querySelectorAll<HTMLDetailsElement>("details")) item.open = open.has(item.dataset.field);
  }

  function renderHistory() {
    history.replaceChildren(el("h3", {}, t("config.history_title")));
    const items = revisions?.items ?? [];
    if (!items.length) history.append(el("p", { class: "muted" }, t("config.history_empty")));
    else history.append(table(["gen", "rev", "time", "keys", "action"].map((name) => t("config.col." + name)), items.map((entry) => {
      const label = el("div", {}, el("code", {}, entry.generation));
      if (entry.generation === revisions?.activeGeneration) label.append(el("span", { class: "pill pill-teal" }, t("edit.active")));
      if (entry.scope) label.append(el("div", { class: "muted" }, [t("edit." + entry.scope),
        entry.scope === "workspace" ? entry.workspace : "", entry.actor].filter(Boolean).join(" · ")));
      if (entry.legacy) label.append(el("span", { class: "pill pill-amber" }, t("edit.legacy")));
      const button = action(t(entry.legacy ? "edit.migrate" : "config.rollback_btn"),
        () => void stage(entry.legacy ? "migrate" : "rollback", entry.generation));
      button.disabled = !schema?.canWrite || !!entry.legacy && !schema.platformAdmin;
      return [label, String(entry.revision), el("time", {}, new Date(entry.publishedAt).toISOString()), valueText(entry.payloadKeys), button];
    }), "config-history-table"));
    if (revisions?.next) history.append(action(t("edit.more"), async () => {
      const previous = revisions!;
      try {
        const result = await ctx.request(path("config/history") + "&cursor=" + encodeURIComponent(previous.next!), signal());
        const page = await result.json() as History;
        if (revisions !== previous) return;
        revisions = { ...page, items: [...previous.items, ...page.items] };
        renderHistory();
      } catch (error) { if (revisions === previous) failed(error); }
    }));
  }

  function renderPreview() {
    diff.replaceChildren();
    publish.disabled = !schema?.canPublish || !preview?.candidateId;
    if (!preview) return;
    if (preview.migration) {
      const picks = new Map<string, HTMLInputElement>();
      diff.append(table([t("edit.field"), t("config.col.action")], preview.migration.map((item) => {
        const option = el("input", { type: "checkbox", "aria-label": item.path });
        const otherScope = item.status === "scope_required" && /^(?:workspaces|host|defaults)\./u.test(item.path);
        option.disabled = otherScope || !["convertible", "scope_required"].includes(item.status);
        option.checked = selectedPaths.includes(item.path);
        option.onchange = () => {
          selectedPaths = [...picks].filter(([, box]) => box.checked).map(([name]) => name);
          if (preview) preview.candidateId = null;
          publish.disabled = true;
        };
        picks.set(item.path, option);
        return [el("label", {}, option, item.path), t("edit." + item.status)];
      }), "config-migration-table"), action(t("edit.convert"), () => void stage("migrate", target,
        [...picks].filter(([, box]) => box.checked).map(([name]) => name)), "config-convert-btn"));
    }
    if (!preview.candidateId) return;
    const source = (key: string) => t("config.source." + key.split(".")[0]) + (key.includes(".") ? " · " + t("edit." + key.split(".")[1]) : "");
    diff.append(el("p", {}, t("edit.affected") + " · " + preview.affectedWorkspaces.join(", ") + " · " +
      t("edit.running") + " " + (preview.inFlight ?? "—")),
      table([t("edit.field"), t("edit.before"), t("edit.after")], preview.diff.map((item) => [
        item.path, el("div", {}, el("small", {}, source(item.beforeSource)), el("div", {}, valueText(item.before))),
        el("div", {}, el("small", {}, source(item.afterSource)), el("div", {}, valueText(item.after))),
      ]), "config-diff-table"));
    const rate = (price: number | null) => price === null ? "—" : "$" + price / 1_000_000;
    const describe = (item: ModelImpact["candidates"][number] | undefined) => {
      if (!item) return "—";
      const cap = item.capacity;
      return el("div", {}, el("strong", {}, item.binding + " · " + (item.reasoningEffort ?? t("edit.unset"))),
        el("div", {}, t("edit.max_output_tokens") + " · " + (item.outputLimit === "dynamic" ? t("edit.dynamic") : item.outputLimit)),
        el("div", {}, t("models.rates") + " · " + rate(item.inputPerMtokMicros) + " / " + rate(item.outputPerMtokMicros)),
        cap ? el("div", {}, [t("models." + cap.source), cap.version, t("edit.context_window_tokens") + " " + (cap.window ?? "—"),
          t("models.input") + " " + (cap.input ?? "—"), t("edit.max_output_tokens") + " " + (cap.output ?? "—"),
          cap.expiresAt ? new Date(cap.expiresAt).toISOString() : "", cap.conflict ? t("models.conflict") : ""].filter(Boolean).join(" · ")) : "");
    };
    const changes: (string | HTMLElement)[][] = [];
    for (const impact of preview.models ?? []) {
      const before = new Map(impact.before.map(({ chain, candidates }) => [chain, candidates]));
      const after = new Map(impact.after.map(({ chain, candidates }) => [chain, candidates]));
      for (const key of new Set([...before.keys(), ...after.keys()])) {
        const from = before.get(key) ?? [];
        const to = after.get(key) ?? [];
        for (let i = 0; i < Math.max(from.length, to.length); i++) {
          if (JSON.stringify(from[i]) === JSON.stringify(to[i])) continue;
          changes.push([impact.workspace, key, String(i + 1), describe(from[i]), describe(to[i])]);
        }
      }
    }
    if (changes.length) diff.append(el("details", {}, el("summary", {}, t("edit.models") + " · " + changes.length),
      table(["app.workspace_select", "edit.chain", "edit.order", "edit.before", "edit.after"].map(t), changes, "config-model-changes")));
  }

  async function stage(action: Operation, generation = "", selected?: string[]) {
    if (!view || !schema?.canWrite) return;
    invalidate();
    const id = requestId;
    let payload: unknown;
    if (action === "edit") {
      try {
        payload = advanced.value === manual ? sanitizePatch(patch) : JSON.parse(advanced.value);
        if (!object(payload)) throw Error();
      } catch {
        notify(t("config.invalid_json"));
        return;
      }
    }
    try {
      const response = await ctx.request(path("config/preview"), signal(), {
        scope, action, expectedGeneration: view.expectedGeneration,
        ...(generation ? { targetGeneration: generation } : {}), ...(selected ? { fields: selected } : {}),
        ...(payload ? { payload } : {}),
      });
      const result = await response.json() as Preview;
      if (id !== requestId) return;
      preview = result;
      operation = action;
      selectedPaths = selected ?? [];
      target = generation;
      notify(result.candidateId ? ctx.summarize("config.preview_ready", {
        candidateId: result.candidateId, expected: result.expectedGeneration ?? "—", keys: result.changedKeys.join(", "),
      }) : t("edit.empty"));
      renderPreview();
      statusNode.scrollIntoView({ block: "center" });
    } catch (error) { if (id === requestId) failed(error); }
  }

  async function commit() {
    if (!preview?.candidateId || !schema?.canPublish) return;
    const id = requestId;
    publish.disabled = true;
    const endpoint = operation === "edit" || operation === "migrate" ? "publish" : operation;
    try {
      const { candidateId, digest, operationId, expectedGeneration } = preview;
      const result = await ctx.request(path("config/" + endpoint), signal(), { scope, candidateId, digest, operationId, expectedGeneration });
      const { generation } = await result.json() as { generation: string };
      if (id !== requestId) return;
      ctx.onGenerationChanged(generation);
      await load(scope, ctx.summarize("config.published_ok", { generation }));
      onChange();
    } catch (error) {
      if (id === requestId) { invalidate(); failed(error); }
    }
  }

  async function download() {
    const current = signal();
    try {
      const data = await (await ctx.request(path("config/export.yaml"), current)).blob();
      if (current.aborted) return;
      const url = URL.createObjectURL(data);
      el("a", { href: url, download: "config-" + scope + ".yaml" }).click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { if (!current.aborted) failed(error); }
  }

  function renderEffective() {
    if (!view) return;
    const { sources, dbScopes } = view;
    const sourceLabel = (key: string) => t("config.source." + sources[key]) + (dbScopes[key] ? " · " + t("edit." + dbScopes[key]) : "");
    const counts = new Map<string, number>();
    for (const key of Object.keys(sources)) {
      const label = sourceLabel(key);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    summary.querySelector<HTMLElement>("[data-testid=config-field-sources]")!.textContent =
      [...counts].map(([label, count]) => `${label} (${count})`).join(" / ") || "—";
    const searchText = el("input", { type: "search", value: search, placeholder: t("edit.find"),
      "aria-label": t("edit.find"), "data-testid": "config-search" });
    const restrict = choice(t("config.col.source"), [["all", t("ops.filterAll")], ["override", t("edit.overridden")],
      ["edited", t("edit.edited")]], sourceFilter, (value) => { sourceFilter = value; filter(); });
    const sourceTable = table([t("config.col.field"), t("config.col.value"), t("config.col.source")],
      Object.keys(sources).sort((a, b) => a.localeCompare(b)).map((key) => [
        el("div", {}, el("code", {}, key), action(t("edit.inspect"), () => { effectiveDetails.open = false; locate(key); })),
        valueText(fieldValue(view!, key)), sourceLabel(key),
      ]), "config-inheritance-table");
    const rows = [...sourceTable.querySelectorAll<HTMLTableRowElement>("tbody tr")];
    const count = el("span", { class: "muted", role: "status" });
    function filter() {
      if (!view) return;
      let total = 0;
      const term = search.trim().toLowerCase();
      const modified = Object.keys(patch);
      for (const row of rows) {
        const key = row.querySelector("code")!.textContent;
        const groupKey = key.split(".")[0]!;
        const override = view.dbScopes[key] === scope || view.sources[key] === "workspace";
        const changed = modified.includes(groupKey) && (fieldValue(patch, key) !== undefined ||
          JSON.stringify(fieldValue(working, key)) !== JSON.stringify(fieldValue(view, key)));
        const label = t("edit." + groupKey);
        row.hidden = Boolean(term && !key.toLowerCase().includes(term) && !label.toLowerCase().includes(term)) ||
          sourceFilter === "override" && !override || sourceFilter === "edited" && !changed;
        if (!row.hidden) total++;
      }
      count.textContent = total + " / " + rows.length;
    }
    searchText.oninput = () => { search = searchText.value; filter(); };
    effectiveDetails.ontoggle = filter;
    effective.replaceChildren(el("div", { class: "inline-form" }, searchText, restrict, count), sourceTable);
    filter();
  }

  function syncDraft() {
    try {
      const raw: unknown = JSON.parse(advanced.value);
      if (!view || !object(raw)) throw Error();
      // Editing masked JSON must not silently delete an unsaved credential.
      if (JSON.stringify(sanitizePatch(patch)) !== JSON.stringify(sanitizePatch(patch, true)) ||
        JSON.stringify(sanitizePatch(raw, true)) !== JSON.stringify(raw)) {
        notify(t("edit.manual"));
        return;
      }
      const merge = (base: Fields, update: Fields, parent = ""): Fields => {
        const result = { ...base };
        for (const [key, value] of Object.entries(update)) {
          if (key === "__proto__" || key === "prototype" || key === "constructor") throw Error();
          const current = result[key];
          // Mirror config-layers.merge. Omitted fallbacks, retry settings and
          // cached capabilities must disappear when replacing a definition.
          const atomic = parent === "model_chains" || key === "capability_cache";
          result[key] = !atomic && object(current) && object(value) && !value.$inherit ? merge(current, value, key) : value;
        }
        return result;
      };
      working = merge(view.editorValues ?? view, raw);
      patch = raw;
      manual = advanced.value;
      invalidate();
      renderFields();
      renderEffective();
    } catch { notify(t("config.invalid_json")); }
  }

  function render() {
    if (!schema || !view) return;
    const scopes = schema.platformAdmin ? ["workspace", "defaults", "host"] : ["workspace"];
    const select = choice(t("edit.scope"), scopes.map((key) => [key, t("edit." + key)]), scope, (key) => {
      if (dirty && !window.confirm(t("edit.discard"))) { select.value = scope; return; }
      void load(key as Scope);
    });
    select.dataset.testid = "config-scope";
    controls.replaceChildren(el("div", { class: "panel-bar" },
      el("label", { class: "inline-control" }, t("edit.scope"), select),
      action(t("app.refresh"), () => { if (!dirty || window.confirm(t("edit.discard"))) void load(scope); }, "config-refresh"),
      action(t("edit.download"), () => void download(), "config-export")));
    const jump = (target: HTMLElement) => {
      effectiveDetails.open = target === effectiveDetails;
      target.scrollIntoView({ block: "start" });
    };
    controls.append(el("div", { class: "sub-tabs" },
      action(t("edit.effective"), () => jump(effectiveDetails), "jump-effective"),
      action(t("edit.section"), () => jump(draft)), action(t("config.preview_btn"), () => jump(statusNode)),
      action(t("edit.history"), () => jump(history))));
    renderEffective();
    const groups = schema.groups;
    if (!groups.some(({ key }) => key === group)) group = groups.find(({ writable }) => writable)?.key ?? groups[0]?.key ?? "";
    const groupSelect = choice(t("edit.group"), groups.map(({ key }) => {
      const label = t("edit." + key);
      return [key, label === "edit." + key ? key : label];
    }), group, (key) => { group = key; renderFields(); });
    groupSelect.dataset.testid = "config-group";
    renderFields();
    const reset = action(t("edit.restore"), () => void stage("reset-baseline"), "config-reset");
    const stageBtn = action(t("config.preview_btn"), () => void stage("edit"), "config-preview-btn");
    reset.disabled = advanced.disabled = stageBtn.disabled = !schema.canWrite;
    publish.textContent = t("config.publish_btn");
    publish.className = "primary-action";
    advanced.setAttribute("aria-label", t("edit.advanced"));
    advanced.oninput = () => {
      setDirty(true);
      invalidate();
      // A manual draft supersedes the form patch. Avoid silently overwriting it on the next field change.
      fields.disabled = advanced.value !== manual || !schema?.groups.find((item) => item.key === group)?.writable;
      if (advanced.value !== manual) notify(t("edit.manual"));
    };
    draft.replaceChildren(el("h3", {}, t("config.draft_title")), el("label", { class: "inline-control" }, t("edit.group"), groupSelect),
      fields, el("details", { ...(advanced.parentNode instanceof HTMLDetailsElement && advanced.parentNode.open ? { open: "" } : {}) },
        el("summary", {}, t("edit.advanced")), el("p", { class: "muted" }, t("edit.hidden")), advanced,
        action(t("edit.sync"), syncDraft, "config-sync")),
      el("div", { class: "btn-row" }, stageBtn, reset, scope === "workspace"
        ? action(t("ops.trials"), showTrials, "config-hook-trials") : ""),
      statusNode, diff, el("div", { class: "btn-row" }, publish));
    notify(status || t("config.preview_empty"));
    renderPreview();
    renderHistory();
  }

  function clear() {
    controller?.abort();
    requestId++;
    view = undefined;
    schema = undefined;
    revisions = undefined;
    working = {};
    patch = {};
    setDirty(false);
    summary.hidden = true;
    preview = undefined;
    advanced.value = manual = "";
    status = search = errorPath = "";
    sourceFilter = "all";
    effectiveDetails.open = false;
    for (const node of [controls, effective, draft, fields, history, diff]) node.replaceChildren();
  }

  async function load(next: Scope = "workspace", message = "") {
    clear();
    scope = next;
    const current = new AbortController();
    controller = current;
    const get = async <T>(url: string): Promise<T> => (await ctx.request(path(url), current.signal)).json() as Promise<T>;
    controls.textContent = t("edit.loading");
    try {
      const [config, loadedSchema, history] = await Promise.all([
        get<Effective>("effective-config"), get<Schema>("config/schema"), get<History>("config/history"),
      ]);
      if (current.signal.aborted) return;
      view = config;
      working = structuredClone(config.editorValues ?? config);
      schema = loadedSchema;
      revisions = history;
      ctx.onGenerationChanged(config.generation, history.configBaselineVersion);
      if (history.configBaselineVersion) {
        summary.querySelector<HTMLElement>("[data-testid=config-file-baseline]")!.textContent = "v" + history.configBaselineVersion;
      }
      summary.hidden = false;
      status = message;
      render();
    } catch {
      if (!current.signal.aborted) controls.replaceChildren(el("p", {}, t("edit.error")), action(t("app.refresh"), () => void load()));
    }
  }
  return { load, render, clear, canDiscard: () => !dirty || window.confirm(t("edit.discard")) };
}
