const t = label => globalThis.aicrDashboardI18n.text(label);
const labels = {
  confirmed: "Confirmed defect", false_positive: "False positive", by_design: "By design", accepted_risk: "Accepted risk",
  unknown: "Undecided", supported: "Supported fix", harmful: "Harmful fix", unverified: "Unverified fix",
  fixed: "Reported fixed", missed: "Reported miss", harmful_suggestion: "Harmful fix", needs_review: "Needs review",
  question: "Needs review", disputed: "Disputed", pending: "Pending",
};
function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function button(label, handler) {
  const el = node("button", t(label), "btn-sm");
  el.type = "button";
  el.onclick = handler;
  return el;
}
function select(label, options, value) {
  const el = node("select");
  el.setAttribute("aria-label", t(label));
  for (const [key, title] of options) el.add(new Option(title, key));
  if (value != null) el.value = value;
  return el;
}
function table(parent, headers) {
  const box = node("div");
  box.style.overflowX = "auto";
  const el = node("table");
  const head = el.createTHead().insertRow();
  for (const title of headers) head.append(node("th", t(title)));
  const body = el.createTBody();
  box.append(el);
  parent.append(box);
  return cells => {
    const row = body.insertRow();
    for (const value of cells) row.insertCell().append(value);
  };
}
function proportion(n, d) {
  return d ? (100 * n / d).toFixed(1) + "% · " + n + " / " + d : "—";
}
const endpoint = "api/admin/quality";
function newOperationId() {
  const api = globalThis.crypto;
  if (api.randomUUID) return api.randomUUID();
  const bytes = api.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (n, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + n.toString(16).padStart(2, "0")).join("");
}
export function createQualityView(root, apiFetch) {
  let generation = 0;
  let controls, content, status, workspace, pull, days, filter, response;
  let offset = 0;
  const pageSize = 20;
  function reset() {
    generation++;
    root.replaceChildren();
    response = controls = content = status = workspace = days = pull = filter = undefined;
    offset = 0;
  }
  async function request(url, init) {
    const result = await apiFetch(url, init);
    if (!result.ok) throw new Error(result.status === 409 ? "Review changed. Refresh before saving." : "Unavailable");
    return result.json();
  }
  function failed(error, ticket) {
    if (generation !== ticket) return;
    status.textContent = t(error.message === "Review changed. Refresh before saving." ? error.message : "Unavailable");
  }
  async function refresh() {
    if (!workspace?.value || !pull.reportValidity()) return;
    const ticket = ++generation;
    status.textContent = t("Loading...");
    content.replaceChildren();
    response = undefined;
    const args = new URLSearchParams({ workspace: workspace.value, days: days.value });
    if (pull.value) args.set("pull", pull.value);
    try {
      const data = await request(endpoint + "?" + args);
      if (generation !== ticket) return;
      response = { ...data, query: args.toString() };
      offset = 0;
      render();
    } catch (error) { failed(error, ticket); }
  }
  async function download() {
    const ticket = generation;
    try {
      const data = await request(endpoint + "?" + response.query + "&format=summary");
      if (generation !== ticket || data.rows || data.workspace) return;
      const file = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" });
      const link = node("a");
      link.href = URL.createObjectURL(file);
      link.download = "review-quality.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (error) { failed(error, ticket); }
  }
  async function submit(row, verdict, suggestion, actions) {
    if (!verdict || !response) return;
    const ticket = generation;
    const operationId = newOperationId();
    actions.disabled = true;
    try {
      const { version, reference, revision, evidence, pull: number } = row;
      await request(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: response.workspace, pull: number, version, reference, revision,
          evidence, operationId, verdict, suggestion }) });
      if (ticket === generation) await refresh();
    } catch (error) {
      actions.disabled = false;
      failed(error, ticket);
    }
  }
  function editor(row) {
    const actions = node("fieldset");
    actions.style.cssText = "display:flex;flex-wrap:wrap;gap:.4rem;border:0;min-width:16rem";
    const choices = values => values.map(key => [key, t(labels[key])]);
    const verdict = select("Defect verdict", [["", t("Pending")], ...choices(
      ["confirmed", "false_positive", "by_design", "accepted_risk", "unknown"])], row.verdict);
    const fix = select("Fix verdict", choices(["unverified", "supported", "harmful"]), row.suggestion);
    const save = button("Save", () => submit(row, verdict.value, fix.value, actions));
    save.disabled = !verdict.value;
    verdict.onchange = () => { save.disabled = !verdict.value; };
    actions.append(verdict, fix, save);
    if (row.verdict || row.stale) actions.append(button("Withdraw verdict", () =>
      submit(row, "withdraw", "unverified", actions)));
    return actions;
  }
  function comparison(rows) {
    const details = node("details");
    const choices = rows.map(row => [row.reference, "#" + row.pull + " · " + row.reference]);
    const left = select("Prev", choices, choices[1][0]);
    const right = select("Next", choices);
    const result = node("div");
    const controls = node("div", undefined, "toolbar");
    controls.style.flexWrap = "wrap";
    let serial = 0;
    left.onchange = right.onchange = () => { serial++; result.replaceChildren(); };
    async function compare() {
      const current = right.value;
      const previous = left.value;
      const ticket = ++serial;
      const number = rows.find(row => row.reference === previous).pull;
      if (previous === current || !rows.some(row => row.reference === current && row.pull === number)) {
        result.textContent = t("Unavailable");
        return;
      }
      const payload = { workspace: response.workspace, pull: number, previous, current };
      result.textContent = t("Loading...");
      try {
        const data = await request(endpoint + "?" + new URLSearchParams(payload));
        if (ticket !== serial || !details.isConnected) return;
        const selected = item => item.previous === previous && item.current === current;
        const kind = data.matches.find(selected)?.kind;
        const title = ({ exact: "Exact match", moved: "Moved lines", renamed: "Renamed file" })[kind] ??
          (data.rewrites.some(selected) ? "Possible rewrite" : "Needs review");
        const relation = select("Manual decision", [["unknown", t("Undecided")], ["same", t("Same defect")],
          ["different", t("Different defects")]], data.pair.verdict);
        const save = button("Save", async () => {
          save.disabled = true;
          try {
            await request(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ...payload, relation: relation.value, operationId: newOperationId(),
                revision: data.pair.revision }) });
            if (ticket === serial && details.isConnected) await compare();
          } catch (error) {
            if (ticket === serial) result.textContent = t(error.message === "Review changed. Refresh before saving."
              ? error.message : "Unavailable");
          }
        });
        result.replaceChildren(node("span", t(title) + " · v" + data.pair.revision + " "), relation, save);
      } catch { if (ticket === serial) result.textContent = t("Unavailable"); }
    }
    controls.append(left, right, button("Compare findings", compare));
    details.append(node("summary", t("Compare findings"), "section-title"), controls, result);
    return details;
  }
  function render() {
    if (!response) return;
    const { summary: s, trend, rows, costs } = response;
    content.replaceChildren();
    status.textContent = response.truncated ? t("Showing the latest 100 reports") : rows.length ? "" : t("No data");
    const cards = node("div", undefined, "stats-grid");
    for (const [title, n, d] of [["Decision coverage", s.decided, s.findings], ["Confirmed defect", s.confirmed, s.decided],
      ["False positive", s.falsePositive, s.decided], ["Harmful fix", s.harmful, s.suggestions],
      ["Feedback coverage", s.withFeedback, s.findings]]) {
      const card = node("div", undefined, "stat-card");
      card.append(node("div", t(title), "label"), node("div", d ? (100 * n / d).toFixed(1) + "%" : "—", "value"),
        node("div", n + " / " + d, "sub"));
      cards.append(card);
    }
    content.append(cards, node("p", t("Shadow jobs") + " · " + costs.jobs + "   /   " + t("Cost (USD)") + " " +
      (costs.jobs > costs.unknown ? (costs.knownMicros / 1e6).toFixed(6) : "—") + "   /   " + t("Unknown cost") + " " +
      costs.unknown + "   /   " + t("Refuted by verifier") + " " + costs.refuted + "   /   " +
      t("Specialist confirmations") + " " + costs.specialistConfirmed + "   /   " + t("Partial checks") + " " + costs.partial));
    content.append(button("Export summary", download));
    if (!rows.length) return;
    const details = node("details");
    details.append(node("summary", t("Daily trend (UTC)"), "section-title"));
    const day = table(details, ["UTC", "Decision coverage", "Confirmed defect", "False positive", "Harmful fix"]);
    for (const b of trend) day([b.date, proportion(b.decided, b.findings), proportion(b.confirmed, b.decided),
      proportion(b.falsePositive, b.decided), proportion(b.harmful, b.suggestions)]);
    content.append(details);
    if (rows.length > 1) content.append(comparison(rows));
    const filtered = rows.filter(row => filter.value === "all" ||
      (filter.value === "disputed" ? row.disputed : !row.verdict || row.verdict === "unknown"));
    const page = filtered.slice(offset, offset + pageSize);
    const back = button("Prev", () => { offset -= pageSize; render(); });
    const next = button("Next", () => { offset += pageSize; render(); });
    back.disabled = !offset;
    next.disabled = offset + pageSize >= filtered.length;
    const pager = node("div", undefined, "toolbar");
    pager.append(back, node("span", (page.length ? offset + 1 : 0) + "–" + (offset + page.length) + " / " + filtered.length), next);
    content.append(pager);
    const add = table(content, ["PR", "UTC", "Feedback", "Model", "Manual decision"]);
    const format = values => values.map(value => t(labels[value] ?? value)).join(" · ") || "—";
    for (const row of page) {
      const identity = node("div", "#" + row.pull);
      identity.append(node("div", row.reference), node("small", "v" + row.revision));
      const messages = node("div", format(row.statements));
      messages.append(node("small", "   VCS " + (row.messages - row.im) + " · IM " + row.im));
      if (row.disputed) messages.append(node("div", t("Disputed")));
      if (row.stale) messages.append(node("div", t("Needs review")));
      add([identity, new Date(row.at).toISOString().slice(0, 10), messages, format(row.suggested), editor(row)]);
    }
  }
  async function show() {
    reset();
    const ticket = generation;
    status = node("div", t("Loading..."));
    status.setAttribute("role", "status");
    root.append(status);
    try {
      const data = await request(endpoint);
      if (generation !== ticket) return;
      if (!data.workspaces.length) { status.textContent = t("No data"); return; }
      controls = node("div", undefined, "toolbar");
      controls.style.flexWrap = "wrap";
      workspace = select("Workspace", data.workspaces.map(name => [name, name]));
      days = select("Apply time range", [["7", t("Last 7 days")], ["30", t("Last 30 days")], ["90", t("Last 90 days")]], "30");
      pull = node("input");
      pull.type = "number";
      pull.min = "1";
      pull.placeholder = "PR #";
      pull.style.width = "7rem";
      pull.setAttribute("aria-label", "PR");
      filter = select("Status", [["all", t("All statuses")], ["pending", t("Pending")], ["disputed", t("Disputed")]]);
      filter.onchange = () => { offset = 0; render(); };
      workspace.onchange = days.onchange = pull.onchange = refresh;
      controls.append(workspace, days, pull, filter, button("Refresh", refresh));
      content = node("div");
      root.prepend(controls);
      root.append(content);
      await refresh();
    } catch (error) { failed(error, ticket); }
  }
  return { show, refresh, reset };
}
