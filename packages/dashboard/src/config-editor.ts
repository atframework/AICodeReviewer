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
interface Preview {
  candidateId: string | null;
  digest: string | null;
  operationId?: string;
  expectedGeneration: string | null;
  changedKeys: string[];
  affectedWorkspaces: string[];
  inFlight?: number | null;
  diff: { path: string; before: unknown; after: unknown; beforeSource: string; afterSource: string }[];
  models?: unknown[];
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
export function mountConfigEditor(ctx: OpsPanelsContext, onChange: () => void) {
  const { t } = ctx;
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

  function failed(error: unknown) {
    notify(object(error) && error.status === 409 || error === 409 ? t("config.conflict_err") : t("config.action_err"));
  }

  function invalidate() {
    requestId++;
    preview = undefined;
    publish.disabled = true;
    diff.replaceChildren();
    notify(t("config.preview_empty"));
  }

  function edit(path: string[], next: unknown, refresh: boolean) {
    invalidate();
    dirty = true;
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
    if (preview.models?.length) diff.append(el("details", {}, el("summary", {}, t("edit.models")),
      el("pre", { class: "code-preview" }, JSON.stringify(preview.models, null, 2))));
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
    effective.replaceChildren(table([t("config.col.field"), t("config.col.value"), t("config.col.source")],
      Object.entries(view.sources).sort(([a], [b]) => a.localeCompare(b)).map(([key, src]) => [
        el("code", {}, key), valueText(fieldValue(view!, key)), t("config.source." + src) + (view!.dbScopes[key] ? " · " + t("edit." + view!.dbScopes[key]) : ""),
      ]), "config-inheritance-table"));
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
      dirty = true;
      invalidate();
      // A manual draft supersedes the form patch. Avoid silently overwriting it on the next field change.
      fields.disabled = advanced.value !== manual || !schema?.groups.find((item) => item.key === group)?.writable;
      if (advanced.value !== manual) notify(t("edit.manual"));
    };
    draft.replaceChildren(el("h3", {}, t("config.draft_title")), el("label", { class: "inline-control" }, t("edit.group"), groupSelect),
      fields, el("details", { ...(advanced.parentNode instanceof HTMLDetailsElement && advanced.parentNode.open ? { open: "" } : {}) },
        el("summary", {}, t("edit.advanced")), el("p", { class: "muted" }, t("edit.hidden")), advanced),
      el("div", { class: "btn-row" }, stageBtn, reset), statusNode, diff, el("div", { class: "btn-row" }, publish));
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
    dirty = false;
    preview = undefined;
    advanced.value = manual = "";
    status = "";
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
      status = message;
      render();
    } catch {
      if (!current.signal.aborted) controls.replaceChildren(el("p", {}, t("edit.error")), action(t("app.refresh"), () => void load()));
    }
  }
  return { load, render, clear, canDiscard: () => !dirty || window.confirm(t("edit.discard")) };
}
