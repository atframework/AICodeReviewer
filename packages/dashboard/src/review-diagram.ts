import type { DiagramPanel, DiagramSourceView, DiagramView } from "@aicr/plugin-sdk/browser";

import { mountDiagramFeedback, type DiagramContext } from "./diagram-feedback.js";
import { diagramGraphic, visibleEdges, type DiagramSelection, type Side } from "./diagram-graphics.js";
import { action, choice, el, object } from "./form-fields.js";

function channelPreviews(view: DiagramView, t: DiagramContext["t"]) {
  const d = (key: string) => t("diagram." + key);
  const content = el("div", { class: "sub-panel", "data-testid": "diagram-channel" });
  function render(index: number) {
    const row = view.channels[index]!;
    const state = (key: string) => t("chain." + key) === "chain." + key ? key : t("chain." + key);
    const findings = view.panels.filter((panel) => row.panelIds.includes(panel.findingId)).map((p) => "#" + p.number);
    content.replaceChildren(el("strong", {}, [row.format, findings.join(" · "), d("messages") + " " + row.messages,
      row.bodyBytes !== undefined && t("chain.body") + " " + row.bodyBytes + " B",
      row.imageBytes !== undefined && t("chain.image") + " " + row.imageBytes + " B"].filter(Boolean).join(" · ")),
    el("p", {}, [row.receiptState && t("chain.body") + " " + state(row.receiptState),
      row.imageState && t("chain.image") + " " + state(row.imageState), row.omitted && d("omitted"),
      row.suspended && d("suspended"), row.reason && state(row.reason)].filter(Boolean).join(" · ")));
    if (row.body) content.append(el("pre", { class: "code-preview" }, row.body));
    if (row.diagramText) content.append(el("pre", { class: "code-preview" }, row.diagramText));
    if (row.pngBase64 && row.pngBase64.length <= 2_400_000 && /^iVBORw0KGgo[A-Za-z0-9+/]+=*$/u.test(row.pngBase64)) {
      content.append(el("img", { src: "data:image/png;base64," + row.pngBase64, alt: d("title") + " " + findings.join(", ") }));
    }
  }
  render(0);
  return el("details", { "data-testid": "diagram-previews" }, el("summary", {}, d("preview")),
    el("p", { class: "muted" }, d("privacy")),
    choice(d("channel"), view.channels.map((row, i) => [String(i), row.destination + " · " + row.channel]), "0", (key) => render(Number(key))),
    content);
}

function render(root: HTMLElement, view: DiagramView, ctx: DiagramContext, path: string, signal: AbortSignal, refresh: () => void) {
  const { t } = ctx;
  const d = (key: string) => t("diagram." + key);
  const feedback = el("section", { "data-testid": "diagram-feedback" });
  const target = mountDiagramFeedback(feedback, ctx, signal, view, refresh);
  const viewport = el("div", { class: "diagram-viewport", tabindex: "0", role: "region", "aria-label": d("title") });
  const caption = el("div", { class: "muted", role: "status", "data-testid": "diagram-selection" }, d("help"));
  const text = el("div");
  const detail = el("div", { class: "diagram-detail" });
  const source = el("div", { "data-testid": "diagram-source", role: "status" });
  const scale = el("output");
  let zoom = 1;
  let side: Side = "diff";
  let finding = "";
  let evidence: AbortController | undefined;
  const blocked = new Map<string, string>();
  const panelName = (panel: DiagramPanel) => "#" + panel.number + " · " + panel.title;
  const panelSelect = choice(d("finding"), [["", t("chain.all")], ...view.panels.map((p) => [p.findingId, panelName(p)] as const)],
    "", (next) => { finding = next; draw(); });
  const sideSelect = choice(d("side"), ["diff", "base", "head"].map((name) => [name, d(name)]), side,
    (next) => { side = next as Side; draw(); });

  function clearEvidence() {
    evidence?.abort();
    source.replaceChildren();
  }
  signal.addEventListener("abort", clearEvidence, { once: true });
  async function showSource(panel: DiagramPanel, edge: string) {
    clearEvidence();
    const key = panel.findingId + ":" + edge;
    if (blocked.has(key)) { source.textContent = blocked.get(key)!; return; }
    const request = new AbortController();
    evidence = request;
    source.textContent = t("live.loading");
    try {
      const query = new URLSearchParams({ findingId: panel.findingId, edge });
      const response = await ctx.request(path + "/source?" + query, request.signal);
      const data = await response.json() as DiagramSourceView;
      if (request.signal.aborted) return;
      const lines = data.text.split(/\r?\n/u);
      const snippet = el("pre", { class: "code-preview" });
      for (const [index, line] of lines.entries()) {
        const n = data.firstLine + index;
        snippet.append(el(n === data.line ? "mark" : "span", {}, n + "   " + line + "\n"));
      }
      source.replaceChildren(el("h4", {}, [d(data.side), data.file + ":" + data.line, data.revision].join(" · ")), snippet);
    } catch (error) {
      if (request.signal.aborted) return;
      const code = object(error) ? error.status : error;
      const message = code === 401 || code === 403 ? d("denied") : code === 410 ? t("status.expired") :
        code === 404 || code === 409 ? d("missing") : t("ops.failed");
      if (code === 401 || code === 403 || code === 410 || code === 404 || code === 409) blocked.set(key, message);
      source.textContent = message;
      detail.querySelectorAll<HTMLButtonElement>("button").forEach((button) => {
        if (button.dataset.edge === edge && blocked.has(key)) button.disabled = true;
      });
    }
  }

  function select({ panel, element }: DiagramSelection) {
    clearEvidence();
    for (const node of viewport.querySelectorAll("[data-element]")) {
      const active = node.getAttribute("data-element") === element && node.parentElement?.getAttribute("data-panel") === panel.findingId;
      node.setAttribute("aria-pressed", String(active));
    }
    target(panel.findingId, element);
    const item = panel.nodes.find((node) => node.id === element) ?? panel.edges.find((edge) => edge.id === element);
    const label = [panelName(panel), item?.label, element === panel.risk && d("risk")].filter(Boolean).join(" · ");
    caption.textContent = label;
    detail.replaceChildren(el("strong", {}, label), action(d("whole"), () => { panelSelect.value = finding = ""; draw(); }));
    if (!element) return;
    const edges = visibleEdges(panel, side).filter((edge) => edge.id === element || edge.from === element || edge.to === element);
    const links = el("div", { class: "inline-form" });
    for (const edge of edges) {
      const button = action(d("source") + " · " + d(edge.version) + " · " + (edge.label || d(edge.kind)),
        () => void showSource(panel, edge.id));
      button.dataset.edge = edge.id;
      button.disabled = blocked.has(panel.findingId + ":" + edge.id);
      links.append(button);
    }
    detail.append(links);
    const single = edges.find((edge) => edge.id === element) ?? (edges.length === 1 && edges[0]);
    if (single) void showSource(panel, single.id);
  }

  function draw() {
    clearEvidence();
    detail.replaceChildren();
    target(finding || undefined);
    caption.textContent = d("help");
    const panels = view.panels.filter((p) => !finding || p.findingId === finding);
    text.replaceChildren();
    for (const panel of panels) {
      const list = el("ul");
      const node = (id: string) => (panel.risk === id ? "[" + d("risk") + "] " : "") + panel.nodes.find((n) => n.id === id)?.label;
      for (const edge of visibleEdges(panel, side)) {
        const message = [d(edge.version), edge.step && "#" + edge.step, edge.parallel && d("parallel"), node(edge.from),
          (panel.risk === edge.id ? "[" + d("risk") + "] " : "") + (edge.label || d(edge.kind)) + " → " + node(edge.to)];
        list.append(el("li", {}, action(message.filter(Boolean).join(" · "), () => select({ panel, element: edge.id }))));
      }
      if (list.childElementCount) text.append(el("strong", {}, panelName(panel)), list,
        ...(panel.constraint ? [el("p", {}, panel.constraint)] : []));
    }
    try {
      const svg = diagramGraphic(panels, side, zoom, d, select, (message) => { caption.textContent = message; });
      viewport.replaceChildren(svg ?? d("noSide"));
    } catch {
      viewport.replaceChildren(d("fallback"));
    }
    scale.textContent = Math.round(zoom * 100) + "%";
  }

  function resize(value: number) {
    const next = Math.min(3, Math.max(0.5, value));
    const svg = viewport.querySelector("svg");
    if (svg) {
      const { width, height } = svg.viewBox.baseVal;
      svg.setAttribute("width", String(width * next));
      svg.setAttribute("height", String(height * next));
    }
    zoom = next;
    scale.textContent = Math.round(zoom * 100) + "%";
  }
  viewport.onpointerdown = (event) => {
    if (event.pointerType !== "mouse" || event.button || (event.target as Element).closest("[role=button]")) return;
    viewport.setPointerCapture(event.pointerId);
    const x = event.clientX + viewport.scrollLeft;
    const y = event.clientY + viewport.scrollTop;
    viewport.onpointermove = (move) => viewport.scrollTo(x - move.clientX, y - move.clientY);
    viewport.onlostpointercapture = () => { viewport.onpointermove = null; };
  };
  const controls = el("div", { class: "inline-form" }, panelSelect, sideSelect,
    action("−", () => resize(zoom - 0.25), "diagram-minus"), scale, action("+", () => resize(zoom + 0.25), "diagram-plus"),
    action(d("reset"), () => { resize(1); viewport.scrollTo(0, 0); }), action(t("app.refresh"), refresh));
  root.replaceChildren(el("h3", {}, d("title") + " · " + view.panels.length + "/" + view.totalFindings +
    " · v" + view.version + " · " + view.digest.slice(0, 12)),
    view.incomplete ? el("p", { class: "hook-alert" }, d("partial")) : "",
    el("div", { class: "inline-form" }, ...view.panels.map((panel) => action(panelName(panel), () => {
      panelSelect.value = finding = panel.findingId;
      draw();
      select({ panel });
      viewport.focus();
    }))), controls, caption, viewport, detail, source, el("details", {}, el("summary", {}, d("accessible")), text),
    ...(view.channels.length ? [channelPreviews(view, t)] : []), feedback);
  draw();
}

/** Never reuse a previous tab's source or feedback permissions. Text reports stay independently readable. */
export function mountReviewDiagram(ctx: DiagramContext, runId: string, path: string) {
  const root = el("section", { class: "review-diagram", "data-testid": "review-diagram" });
  let request: AbortController | undefined;
  let lang = "";
  function stop() {
    request?.abort();
    request = undefined;
    root.replaceChildren();
  }
  async function load(reportId: string) {
    stop();
    request = new AbortController();
    const { signal } = request;
    lang = document.documentElement.lang;
    try {
      const response = await ctx.request(path, signal);
      const data = await response.json() as DiagramView | null;
      if (signal.aborted || !data?.panels?.length || data.runId !== runId || data.reportId !== reportId) return;
      render(root, data, ctx, path, signal, () => void load(reportId));
    } catch (error) {
      if (signal.aborted) return;
      const code = object(error) ? error.status : error;
      if (code === 404) return;
      root.replaceChildren(el("p", { role: "status" }, code === 410 ? ctx.t("status.expired") :
        code === 401 || code === 403 ? ctx.t("status.denied") : ctx.t("diagram.fallback")));
    }
  }
  return { root, stop, sync(reportId?: string) {
    if (!reportId) stop();
    else if (!request || lang !== document.documentElement.lang) void load(reportId);
  } };
}
