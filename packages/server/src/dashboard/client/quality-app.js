const t = label => globalThis.aicrDashboardI18n.text(label);
const labels = {
  confirmed: "Confirmed defect", false_positive: "False positive", by_design: "By design", accepted_risk: "Accepted risk",
  unknown: "Undecided", supported: "Supported fix", harmful: "Harmful fix", unverified: "Unverified fix",
  fixed: "Reported fixed", missed: "Reported miss", harmful_suggestion: "Harmful fix", needs_review: "Needs review",
  question: "Needs review", disputed: "Disputed", pending: "Pending",
};
const publicationLabels = {
  new: "New finding", duplicate: "Repeat without new evidence", recurrence: "Reintroduced after a fix",
  retained: "Retained in summary", mirror: "Channel mirror", withdraw: "Withdraw classification",
};
const matchLabels = { exact: "Exact match", moved: "Moved lines", renamed: "Renamed file", rewrite: "Possible rewrite" };
const ciLabels = { failed: "CI failed", incomplete: "CI pending or skipped", unavailable: "CI unavailable" };
function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function translated(tag, label, cls) {
  const el = node(tag, label, cls);
  globalThis.aicrDashboardI18n.localize(el, label);
  return el;
}
function counts(items) {
  const line = node("p");
  for (const [label, count] of items) {
    if (line.childNodes.length) line.append(" · ");
    line.append(translated("span", label), " " + count);
  }
  return line;
}
function button(label, handler) {
  const el = translated("button", label, "btn-sm");
  el.type = "button";
  el.onclick = handler;
  return el;
}
function select(label, options, value, literal = false) {
  const el = node("select");
  el.dataset.i18nDynamicAria = label;
  el.setAttribute("aria-label", t(label));
  for (const [key, title] of options) {
    const option = new Option(title, key);
    if (!literal) globalThis.aicrDashboardI18n.localize(option, title);
    el.add(option);
  }
  if (value != null) el.value = value;
  return el;
}
function table(parent, headers) {
  const box = node("div");
  box.style.overflowX = "auto";
  const el = node("table");
  const head = el.createTHead().insertRow();
  for (const title of headers) head.append(translated("th", title));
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
    status.replaceChildren(translated("span", error.message === "Review changed. Refresh before saving." ? error.message : "Unavailable"));
  }
  async function refresh(reopen) {
    if (!workspace?.value || !pull.reportValidity()) return;
    const ticket = ++generation;
    status.replaceChildren(translated("span", "Loading..."));
    content.replaceChildren();
    response = undefined;
    const args = new URLSearchParams({ workspace: workspace.value, days: days.value });
    if (pull.value) args.set("pull", pull.value);
    try {
      const data = await request(endpoint + "?" + args);
      if (generation !== ticket) return;
      response = { ...data, query: args.toString() };
      offset = 0;
      render(reopen?.previous && reopen?.current ? reopen : undefined);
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
    const choices = values => values.map(key => [key, labels[key]]);
    const verdict = select("Defect verdict", [["", "Pending"], ...choices(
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
  function publicationEditor(row, pair) {
    const actions = node("fieldset");
    actions.style.cssText = "display:flex;flex-wrap:wrap;gap:.4rem;border:0;min-width:13rem";
    const { kind, stale, revision, previous } = row.publication;
    const choices = pair ? ["duplicate", "recurrence", "retained"] : ["new", "mirror"];
    if (!pair && (kind || stale)) choices.push("withdraw");
    if (!pair) {
      const caption = translated("small", stale ? "Needs review" : kind ? publicationLabels[kind] : "Pending");
      if (previous) caption.append(" · " + previous);
      actions.append(caption);
    }
    const category = select("Publication type", [["", "Publication type"],
      ...choices.map(key => [key, publicationLabels[key]])]);
    const apply = button("Classify", async () => {
      const ticket = generation;
      actions.disabled = true;
      try {
        await request(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspace: response.workspace, pull: row.pull, version: row.version, reference: row.reference,
            revision, operationId: newOperationId(), kind: category.value, ...pair }) });
        if (ticket === generation) await refresh();
      } catch (error) {
        actions.disabled = false;
        failed(error, ticket);
      }
    });
    apply.disabled = true;
    category.onchange = () => { apply.disabled = !category.value || (category.value === kind && previous === pair?.previous); };
    actions.append(category, apply);
    return actions;
  }
  function comparison(rows) {
    const details = node("details");
    const choices = rows.map(row => [row.reference, "#" + row.pull + " · " + row.reference]);
    const left = select("Prev", choices, choices[1][0], true);
    const right = select("Next", choices, undefined, true);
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
        result.replaceChildren(translated("span", "Unavailable"));
        return;
      }
      const payload = { workspace: response.workspace, pull: number, previous, current };
      result.replaceChildren(translated("span", "Loading..."));
      try {
        const data = await request(endpoint + "?" + new URLSearchParams(payload));
        if (ticket !== serial || !details.isConnected) return;
        const selected = item => item.previous === previous && item.current === current;
        const kind = data.matches.find(selected)?.kind;
        const title = matchLabels[kind] ??
          (data.rewrites.some(selected) ? "Possible rewrite" : "Needs review");
        const relation = select("Manual decision", [["unknown", "Undecided"], ["same", "Same defect"],
          ["different", "Different defects"]], data.pair.verdict);
        const save = button("Save", async () => {
          save.disabled = true;
          try {
            await request(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ...payload, relation: relation.value, operationId: newOperationId(),
                revision: data.pair.revision }) });
            if (details.isConnected) await refresh(ticket === serial ? payload : undefined);
          } catch (error) {
            if (ticket === serial) result.replaceChildren(translated("span",
              error.message === "Review changed. Refresh before saving." ? error.message : "Unavailable"));
          }
        });
        save.disabled = true;
        relation.onchange = () => { save.disabled = relation.value === data.pair.verdict; };
        result.replaceChildren(translated("span", title), " · v" + data.pair.revision + " ", relation, save);
        const before = rows.find(row => row.reference === previous);
        const after = rows.find(row => row.reference === current);
        if (data.pair.verdict === "same" && !data.sameHead && before.at < after.at &&
            !data.unavailable.previous.includes(previous) && !data.unavailable.current.includes(current)) {
          const editor = publicationEditor(after, { previous, pairRevision: data.pair.revision });
          relation.onchange = () => { save.disabled = relation.value === "same"; editor.disabled = !save.disabled; };
          result.append(editor);
        }
      } catch { if (ticket === serial) result.replaceChildren(translated("span", "Unavailable")); }
    }
    controls.append(left, right, button("Compare findings", compare));
    details.append(translated("summary", "Compare findings", "section-title"), controls, result);
    function open(previous, current) {
      if (!rows.some(row => row.reference === previous) || !rows.some(row => row.reference === current)) return;
      left.value = previous;
      right.value = current;
      details.open = true;
      details.scrollIntoView({ block: "nearest" });
      void compare();
    }
    return { details, open };
  }
  function render(reopen) {
    if (!response) return;
    const { summary: s, trend, rows, costs } = response;
    content.replaceChildren();
    status.replaceChildren(response.truncated ? translated("span", "Showing the latest 100 reports") :
      rows.length ? "" : translated("span", "No data"));
    const cards = node("div", undefined, "stats-grid");
    const p = s.publications;
    for (const [title, n, d] of [["Decision coverage", s.decided, s.findings], ["Confirmed defect", s.confirmed, s.decided],
      ["False positive", s.falsePositive, s.decided], ["Harmful fix", s.harmful, s.suggestions],
      ["Feedback coverage", s.withFeedback, s.findings], ["Classified publications", p.classified, s.findings],
      ["Cross-round duplicate rate", p.duplicate, p.announced]]) {
      const card = node("div", undefined, "stat-card");
      card.append(translated("div", title, "label"), node("div", d ? (100 * n / d).toFixed(1) + "%" : "—", "value"),
        node("div", n + " / " + d, "sub"));
      cards.append(card);
    }
    content.append(cards, counts([
      ["Shadow jobs", costs.jobs], ["Cost (USD)", costs.jobs > costs.unknown ? (costs.knownMicros / 1e6).toFixed(6) : "—"],
      ["Unknown cost", costs.unknown], ["Refuted by verifier", costs.refuted],
      ["Specialist confirmations", costs.specialistConfirmed], ["Partial checks", costs.partial],
    ]));
    const { rounds } = response;
    if (response.ci && Object.values(response.ci).some(Boolean)) {
      content.append(counts([["Reported CI checks passed", response.ci.passed],
        ...Object.entries(ciLabels).map(([key, title]) => [title, response.ci[key]])]));
    }
    content.append(counts([
      ["Distinct PR heads", rounds.distinctHeads], ["Same-head reports", rounds.repeatedHeadReports],
      ["Missing snapshots", rounds.missing], ["Reintroduced after a fix", p.recurrence],
      ["Retained in summary", p.retained], ["Channel mirror", p.mirror],
    ]), button("Export summary", download));
    if (!rows.length) return;
    const details = node("details");
    details.append(translated("summary", "Daily trend (UTC)", "section-title"));
    const day = table(details, ["UTC", "Decision coverage", "Confirmed defect", "False positive", "Harmful fix",
      "Classified publications", "Cross-round duplicate rate", "Reintroduced after a fix"]);
    for (const b of trend) day([b.date, proportion(b.decided, b.findings), proportion(b.confirmed, b.decided),
      proportion(b.falsePositive, b.decided), proportion(b.harmful, b.suggestions),
      proportion(b.publications.classified, b.findings), proportion(b.publications.duplicate, b.publications.announced),
      String(b.publications.recurrence)]);
    content.append(details);
    const compare = rows.length > 1 ? comparison(rows) : undefined;
    if (compare) {
      content.append(compare.details);
      if (reopen) compare.open(reopen.previous, reopen.current);
    }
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
    const add = table(content, ["PR", "UTC", "Feedback", "Model", "Manual decision", "Publication type"]);
    const format = values => {
      const list = node("div", values.length ? "" : "—");
      for (const value of values) {
        if (list.childNodes.length) list.append(" · ");
        list.append(translated("span", labels[value] ?? value));
      }
      return list;
    };
    for (const row of page) {
      const identity = node("div", "#" + row.pull);
      identity.append(node("div", row.reference), node("small", "v" + row.revision));
      const messages = format(row.statements);
      messages.append(node("small", "   VCS " + (row.messages - row.im) + " · IM " + row.im));
      if (row.disputed) messages.append(translated("div", "Disputed"));
      if (row.stale) messages.append(translated("div", "Needs review"));
      if (row.ci && ciLabels[row.ci]) messages.append(translated("div", ciLabels[row.ci]));
      if (row.specialist === "partial" || row.specialist === "unknown") {
        messages.append(translated("div", "Check specialist coverage"));
      }
      const publication = publicationEditor(row);
      if (row.prior?.threeHeads && !row.publication.kind) {
        publication.append(translated("div", "Similar finding on three heads. Recheck the design."));
      }
      const previous = row.publication.previous ?? row.prior?.previous;
      if (compare && previous && rows.some(item => item.reference === previous)) {
        publication.append(button(row.publication.previous ? "Compare findings" : matchLabels[row.prior.kind],
          () => compare.open(previous, row.reference)));
      }
      add([identity, new Date(row.at).toISOString().slice(0, 10), messages, format(row.suggested), editor(row), publication]);
    }
  }
  function auditPanel(names) {
    const section = node("section");
    const picker = select("Workspace", names.map(name => [name, name]), undefined, true);
    const body = node("div");
    body.setAttribute("aria-live", "polite");
    let current = 0;
    async function load(change) {
      const ticket = ++current;
      const url = endpoint + "?" + new URLSearchParams({ view: "audits", workspace: picker.value });
      body.replaceChildren(translated("span", "Loading..."));
      try {
        if (change) await request(url, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(change) });
        const { rows, summary, truncated } = await request(url);
        if (!section.isConnected || ticket !== current) return;
        const { audited, confirmed, missed, falsePositive } = summary;
        body.replaceChildren(counts([["Audited runs", audited + " / " + rows.length],
          ["Sample recall", proportion(confirmed, confirmed + missed)],
          ["False positive share", proportion(falsePositive, confirmed + falsePositive)]]));
        if (truncated) body.append(translated("p", "Latest 100 successful runs only"));
        if (!rows.length) return;
        const runs = select("Review sample audits", rows.map(row => [row.id,
          (row.counts ? "✓ " : "") + new Date(row.finished).toISOString() + " · " + row.id +
          (row.head ? " · " + row.head.slice(0, 12) : "")]), change?.id, true);
        runs.style.maxWidth = "100%";
        if (runs.selectedIndex < 0) runs.selectedIndex = 0;
        const editor = node("div");
        function edit() {
          const { id, evidence, revision, reported, counts: values } = rows[runs.selectedIndex];
          const form = node("form", undefined, "toolbar");
          form.style.flexWrap = "wrap";
          function field(label, key, max) {
            const container = translated("span", label);
            const wrapper = node("label");
            const input = node("input");
            input.required = true;
            input.type = "number";
            input.min = "0";
            input.max = String(max);
            input.value = values?.[key] ?? "";
            input.style.width = "6rem";
            wrapper.append(container, " ", input);
            form.append(wrapper);
            return input;
          }
          const tp = field("Confirmed defect", "confirmed", reported);
          const fp = field("False positive", "falsePositive", reported);
          const fn = field("Verified misses", "missed", 2147483647);
          tp.oninput = () => { fp.max = String(reported - Number(tp.value)); };
          const save = translated("button", "Save", "btn-sm");
          save.type = "submit";
          form.append(save);
          if (values) form.append(button("Withdraw audit", () => load({ id, evidence, revision, counts: null })));
          form.onsubmit = event => {
            event.preventDefault();
            void load({ id, evidence, revision, counts: { confirmed: Number(tp.value),
              falsePositive: Number(fp.value), missed: Number(fn.value) } });
          };
          editor.replaceChildren(counts([["Reported findings", reported]]), form);
        }
        body.append(runs, translated("p", "Check the change for missed defects, even when the report is empty. Count each defect once."), editor);
        runs.onchange = edit;
        edit();
      } catch (error) {
        if (current === ticket) body.replaceChildren(translated("span",
          error.message === "Review changed. Refresh before saving." ? error.message : "Unavailable"));
      }
    }
    picker.onchange = () => load();
    section.append(translated("h3", "Review sample audits"), picker, " ", translated("span", "Last 30 days"),
      " ", button("Refresh", () => load()), body);
    root.append(section);
    void load();
  }
  async function show() {
    reset();
    const ticket = generation;
    status = node("div");
    status.append(translated("span", "Loading..."));
    status.setAttribute("role", "status");
    root.append(status);
    try {
      const data = await request(endpoint);
      if (generation !== ticket) return;
      if (data.auditWorkspaces?.length) auditPanel(data.auditWorkspaces);
      if (!data.workspaces.length) {
        status.replaceChildren(...(data.auditWorkspaces?.length ? [] : [translated("span", "No data")]));
        return;
      }
      controls = node("div", undefined, "toolbar");
      controls.style.flexWrap = "wrap";
      workspace = select("Workspace", data.workspaces.map(name => [name, name]), undefined, true);
      days = select("Apply time range", [["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"]], "30");
      pull = node("input");
      pull.type = "number";
      pull.min = "1";
      pull.placeholder = "PR #";
      pull.style.width = "7rem";
      pull.setAttribute("aria-label", "PR");
      filter = select("Status", [["all", "All statuses"], ["pending", "Pending"], ["disputed", "Disputed"]]);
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
