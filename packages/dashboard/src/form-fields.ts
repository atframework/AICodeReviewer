import type { OpsPanelsContext } from "./ops-panels.js";

export type Fields = Record<string, unknown>;
export interface FieldSchema {
  type?: string;
  enum?: string[];
  properties?: Record<string, FieldSchema>;
  items?: FieldSchema;
  additionalProperties?: FieldSchema | boolean;
  anyOf?: FieldSchema[];
  required?: string[];
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
}
export interface Capabilities {
  supported_reasoning_efforts: string[];
  max_output_tokens?: number;
  max_input_tokens?: number;
  context_window_tokens?: number;
  supports_tools?: boolean;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs: Record<string, string> = {}, ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  node.append(...children);
  return node;
}

export function action(label: string, click: () => void, id?: string) {
  const button = el("button", { type: "button", ...(id ? { "data-testid": id } : {}) }, label);
  button.onclick = click;
  return button;
}

export function choice(label: string, options: readonly (readonly [string, string])[], current: string, change: (key: string) => void) {
  const select = el("select", { "aria-label": label });
  for (const [key, title] of options) select.add(new Option(title, key, false, key === current));
  select.onchange = () => change(select.value);
  return select;
}

export function object(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function table(headers: string[], rows: (Node | string)[][], id: string) {
  return el("div", { class: "table-scroll" }, el("table", { "data-testid": id },
    el("thead", {}, el("tr", {}, ...headers.map((header) => el("th", {}, header)))),
    el("tbody", {}, ...rows.map((items) => el("tr", {}, ...items.map((item) => el("td", {}, item)))))));
}

export function valueText(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return text.length > 100 ? el("details", {}, el("summary", {}, text.slice(0, 80) + "…"), el("pre", { class: "code-preview" }, text)) : text;
}

const secrets = new Set(["api_key", "token", "secret", "private_key", "encrypt_key", "webhook_url", "webhook_signing_secret"]);
export function sanitizePatch(value: unknown, omitSecrets = false): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizePatch(item, omitSecrets));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, item]) => !(key.endsWith("_env") && item === "********") &&
      !(secrets.has(key) && (omitSecrets || item === "********")))
    .map(([key, item]) => [key, sanitizePatch(item, omitSecrets)]));
}

type Change = (path: string[], value: unknown, refresh: boolean) => void;

export function renderConfigFields(ctx: OpsPanelsContext, group: string, schema: FieldSchema,
  value: unknown, capabilities: Record<string, Capabilities>, change: Change, inherits: boolean) {
  const { t } = ctx;
  function title(key: string) {
    const message = t("edit." + key);
    return message === "edit." + key ? key : message;
  }
  const labeled = (name: string, input: HTMLElement) => el("label", { class: "stack-label" }, name, input);
  function diagramSettings(channel: Fields, path: string[]) {
    const field = path.join(".");
    const provider = String(channel.plugin_id ?? "").replace(/^@aicr\/plugin-integration-/u, "");
    const current = object(channel.diagram) ? { ...channel.diagram } : {};
    const controls = el("div", { class: "field-grid" });
    const hint = el("p", { class: "muted", "data-testid": "diagram-policy-preview" });
    const wecom = provider === "wecom";
    const repo = ["github", "gitlab", "gitea"].includes(provider);
    function preview() {
      const automatic = provider === "github" || provider === "gitlab" ? "mermaid" :
        wecom && current.max_messages !== 1 || provider === "feishu" && current.feishu_upload ? "png" : "ascii";
      const format = current.mode === "off" ? "off" : current.mode === "ascii" ? "ascii" :
        current.mode === "mermaid" ? repo ? "mermaid" : "ascii" : automatic;
      hint.textContent = [t("diagram.expected"), t("diagram." + format),
        format !== "off" && t("diagram." + (current.labels ?? (repo ? "symbols" : "masked"))),
        format === "png" && wecom && t("diagram.extraMessage"),
        provider === "feishu" && t(current.feishu_upload ? "diagram.uploadBound" : "diagram.uploadMissing")]
        .filter(Boolean).join(" · ");
    }
    function setting(key: string, choices: string[]) {
      const input = choice(title(key), [["", t("edit.unset")], ...choices.map((v) =>
        [v, key === "max_messages" ? v : t("diagram." + v)] as const)], String(current[key] ?? ""), (v) => {
        if (v) current[key] = key === "max_messages" ? Number(v) : v;
        else delete current[key];
        change(path, Object.keys(current).length ? { ...current } : undefined, false);
        preview();
      });
      input.dataset.field = field + "." + key;
      controls.append(labeled(title(key), input));
    }
    setting("mode", ["auto", "off", "ascii", ...(repo ? ["mermaid"] : [])]);
    setting("labels", ["symbols", "masked"]);
    setting("max_messages", wecom ? ["1", "2"] : ["1"]);
    preview();
    return el("details", { class: "config-item config-nested", "data-field": field },
      el("summary", {}, title("diagram")), controls, hint);
  }
  function numberField(name: string, current: unknown, onChange: (next?: number) => void, hint = "") {
    const input = el("input", { type: "number", placeholder: hint, min: "1", step: "1", "aria-label": name });
    if (typeof current === "number") input.value = String(current);
    input.oninput = () => onChange(input.value ? input.valueAsNumber : undefined);
    return input;
  }
  function ordered(index: number, rows: unknown[], update: (next: unknown[]) => void) {
    const move = (to: number) => {
      const next = [...rows];
      next.splice(to, 0, ...next.splice(index, 1));
      update(next);
    };
    const up = action(t("edit.up"), () => move(index - 1));
    const down = action(t("edit.down"), () => move(index + 1));
    up.disabled = index === 0;
    down.disabled = index === rows.length - 1;
    return el("div", { class: "inline-form" }, el("span", { class: "pill" }, String(index + 1)), up, down,
      action(t("edit.remove"), () => update(rows.filter((_, i) => i !== index))));
  }

  function candidateFields(row: Fields, update: (next: Fields, refresh: boolean) => void) {
    const aliases = Object.keys(capabilities);
    const binding = String(row.binding ?? "");
    const cap = capabilities[binding];
    const select = choice(t("edit.binding"), [["", t("edit.unset")], ...[...new Set([...aliases, ...(binding ? [binding] : [])])]
      .map((key) => [key, key] as const)], binding, (key) => {
      update({ binding: key }, true);
    });
    const fields = el("div", { class: "field-grid" }, labeled(t("edit.binding"), select));
    if (cap?.supported_reasoning_efforts.length) {
      fields.append(labeled(t("edit.reasoning_effort"), choice(t("edit.reasoning_effort"),
        [["", t("edit.unset")], ...cap.supported_reasoning_efforts.map((effort) => [effort, effort] as const)],
        String(row.reasoning_effort ?? ""), (effort) => {
          if (effort) row.reasoning_effort = effort;
          else delete row.reasoning_effort;
          update(row, false);
        })));
    }
    const max = numberField(t("edit.max_output_tokens"), row.max_output_tokens, (tokens) => {
      if (tokens === undefined) delete row.max_output_tokens;
      else row.max_output_tokens = tokens;
      update(row, false);
    }, t("edit.dynamic"));
    if (cap?.max_output_tokens) max.max = String(cap.max_output_tokens);
    fields.append(labeled(t("edit.max_output_tokens"), max));
    if (cap) fields.append(el("p", { class: "muted", "data-capacity": binding }, [
      t("edit.context_window_tokens") + " " + (cap.context_window_tokens ?? "—"),
      t("models.input") + " " + (cap.max_input_tokens ?? "—"),
      t("edit.max_output_tokens") + " " + (cap.max_output_tokens ?? "—"),
    ].join(" · ")));
    return fields;
  }

  function chain(current: unknown, path: string[]) {
    const spec = object(current) ? current : {};
    const rows = (Array.isArray(current) ? current : [spec.primary, ...(Array.isArray(spec.fallbacks) ? spec.fallbacks : [])])
      .map((item): Fields => object(item) ? { ...item } : { binding: item ?? "" });
    let attempts = object(spec.retry) ? spec.retry.max_attempts : undefined;
    const write = (next: unknown[], refresh: boolean) => change(path, {
      primary: next[0], fallbacks: next.slice(1), ...(attempts ? { retry: { max_attempts: attempts } } : {}),
    }, refresh);
    const panel = el("div", { class: "config-item", "data-chain": path.join(".") },
      el("strong", {}, t("edit.candidates")));
    rows.forEach((row, index) => {
      const fields = candidateFields(row, (next, refresh) => {
        rows[index] = next;
        write(rows, refresh);
      });
      panel.append(el("div", { class: "sub-panel", "data-candidate": String(index) },
        ordered(index, rows, (next) => write(next.length ? next : [{ binding: "" }], true)), fields));
    });
    panel.append(el("div", { class: "inline-form" },
      action(t("edit.add"), () => write([...rows, { binding: "" }], true)),
      labeled(t("edit.max_attempts"), numberField(t("edit.max_attempts"), attempts, (n) => { attempts = n; write(rows, false); }))));
    return panel;
  }

  function build(node: FieldSchema, current: unknown, path: string[], name: string): HTMLElement {
    const fieldPath = path.join(".");
    const set = (next: unknown, refresh = false) => change(path, next, refresh);
    const variants = node.anyOf?.flatMap((v) => v.anyOf ?? [v]);
    const isChain = variants?.some((v) => v.properties?.primary && v.properties.fallbacks);
    if (isChain) {
      if (group === "model_chains") return chain(current, path);
      const inline = object(current) || Array.isArray(current);
      const kind = choice(name, [["reference", t("edit.reference")], ["inline", t("edit.inline")]],
        inline ? "inline" : "reference", (next) => set(next === "inline" ? { primary: { binding: "" }, fallbacks: [] } : "", true));
      return el("div", { class: "config-item" }, labeled(name, kind),
        inline ? chain(current, path) : build({ type: "string" }, current, path, t("edit.reference")));
    }
    if (node.properties?.binding && node.properties.reasoning_effort) {
      return candidateFields(object(current) ? { ...current } : {}, (row, refresh) => {
        // A direct candidate can be a nested patch. Clear omitted optional
        // fields when changing binding so a previous effort cannot carry over.
        set(path.length === 2 ? { reasoning_effort: null, max_output_tokens: null, ...row } : row, refresh);
      });
    }
    if (variants) {
      const actual = variants.find((v) => v.type === (Array.isArray(current) ? "array" : typeof current)) ?? variants[0]!;
      const type = choice(name, variants.map((v, index) => [String(index), title(v.type ?? "object")]),
        String(variants.indexOf(actual)), (next) => {
          const shape = variants[Number(next)]!;
          set(shape.type === "object" ? {} : shape.type === "array" ? [] : "", true);
        });
      return el("div", { class: "config-item" }, labeled(name, type), build(actual, current, path, name));
    }
    if (node.type === "object" || node.properties || object(node.additionalProperties)) {
      const fields = el("div", { class: "field-grid" });
      const record = object(current) ? current : {};
      for (const [child, schema] of Object.entries(node.properties ?? {})) {
        if (group === "outputs" && child === "diagram") {
          if (!record.binding && /^@aicr\/plugin-integration-(?:github|gitlab|gitea|wecom|feishu|slack|discord|telegram)$/u.test(String(record.plugin_id))) {
            fields.append(diagramSettings(record, [...path, child]));
          }
          continue;
        }
        if (child.endsWith("_env")) {
          const secret = child.slice(0, -4);
          if (!secrets.has(secret)) continue;
          const input = el("input", { type: "password", autocomplete: "new-password", "data-field": fieldPath + "." + secret,
            placeholder: record[child] || record[secret] ? t("edit.masked") : t("edit.change") });
          input.oninput = () => change([...path, secret], input.value || undefined, false);
          fields.append(el("div", {}, labeled(title(secret), input), action(t("edit.clear"), () => change([...path, secret], null, true))));
          continue;
        }
        fields.append(build(schema, record[child], [...path, child], title(child)));
      }
      if (object(node.additionalProperties)) {
        const child = node.additionalProperties;
        for (const [id, row] of Object.entries(record)) {
          if (node.properties?.[id] || row === null || object(row) && row.$inherit === true) continue;
          const childPath = [...path, id];
          const bar = el("div", { class: "inline-form" }, el("strong", {}, id),
            action(t("edit.remove"), () => change(childPath, null, true)));
          if (group === "model_chains" && inherits) bar.append(action(t("edit.inherit"), () => change(childPath, { $inherit: true }, true)));
          fields.append(el("div", { class: "config-item" }, bar, build(child, row, childPath, id)));
        }
        const input = el("input", { placeholder: t("edit.name"), "aria-label": t("edit.name"), "data-new-key": fieldPath });
        fields.append(el("div", { class: "inline-form" }, input, action(t("edit.add"), () => {
          const id = input.value.trim();
          if (!id || (id in record && record[id] !== null) || id === "prototype") return;
          change([...path, id], group === "model_chains" ? { primary: { binding: "" }, fallbacks: [] } :
            child.type === "array" ? [] : child.type === "string" ? "" : {}, true);
        })));
      }
      return path.length === 1 ? fields : el("details", { class: "config-item config-nested", "data-field": fieldPath },
        el("summary", {}, name), fields);
    }
    if (node.type === "array") {
      const rows = Array.isArray(current) ? current : [];
      const child = node.items ?? {};
      const box = el("div", { class: "config-item", "data-field": fieldPath }, el("strong", {}, name));
      rows.forEach((row, index) => box.append(el("div", { class: "config-nested" },
        ordered(index, rows, (next) => set(next, true)), build(child, row, [...path, String(index)], name))));
      box.append(el("div", {}, action(t("edit.add"), () => set([...rows, child.type === "object" ? {} : ""], true))));
      return box;
    }
    let control: HTMLSelectElement | HTMLInputElement;
    if (node.enum || node.type === "boolean") {
      const options = node.enum?.map((id) => [String(id), String(id)] as const) ?? [["true", t("edit.on")], ["false", t("edit.off")]] as const;
      control = choice(name, [["", t("edit.unset")], ...options], String(current ?? ""),
        (v) => set(!v ? null : node.type === "boolean" ? v === "true" : v));
    } else {
      const numeric = node.type === "integer" || node.type === "number";
      const input = el("input", { type: numeric ? "number" : "text" });
      if (numeric) {
        input.step = node.type === "integer" ? "1" : "any";
        if (node.minimum !== undefined) input.min = String(node.minimum);
        if (node.maximum !== undefined) input.max = String(node.maximum);
      }
      if (current != null) input.value = String(current);
      input.oninput = () => set(!input.value ? null : numeric ? input.valueAsNumber : input.value);
      if (group === "outputs" && path.at(-1) === "plugin_id") input.onchange = () => set(input.value, true);
      control = input;
    }
    control.dataset.field = fieldPath;
    return labeled(name, control);
  }
  return build(schema, value, [group], title(group));
}
