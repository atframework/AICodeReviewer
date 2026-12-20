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
function metric(title, n, d, description, warn = false) {
  const card = node("div", undefined, "stat-card" + (warn && n ? " attention" : ""));
  card.append(translated("div", title, "label"),
    node("div", d ? (100 * n / d).toFixed(1) + "%" : "—", "value"));
  if (d) {
    const bar = node("progress");
    bar.max = d;
    bar.value = n;
    bar.setAttribute("aria-hidden", "true");
    card.append(bar);
  }
  card.append(d ? node("b", n + " / " + d) : translated("span", "No samples"),
    translated("div", description, "sub"));
  return card;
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
      saveSummary(data, "review-quality.json");
    } catch (error) { failed(error, ticket); }
  }
  function saveSummary(data, name) {
      const file = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" });
      const link = node("a");
      link.href = URL.createObjectURL(file);
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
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
    const verdict = select("Defect verdict", [["", "No manual decision"], ...choices(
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
      const caption = translated("small", stale ? "Needs review" : kind ? publicationLabels[kind] : "Unclassified");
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
  const filters = [
    ["all", "All statuses", () => true],
    ["reported", "User-reported false positives", row => row.userFalsePositive],
    ["disputed", "Disputed", row => row.disputed],
    ["stale", "Needs review", row => row.stale || row.publication.stale],
    ["fp", "False positive", row => row.verdict === "false_positive"],
    ["harmful", "Harmful fix", row => row.suggestion === "harmful"],
    ["duplicate", "Repeat without new evidence", row => row.publication.kind === "duplicate"],
  ];
  function render(reopen) {
    if (!response) return;
    const { summary: s, trend, rows, costs } = response;
    content.replaceChildren();
    status.replaceChildren(response.truncated ? translated("span", "Showing the latest 100 reports") :
      rows.length ? "" : translated("span", "No data"));
    const cards = node("div", undefined, "stats-grid");
    const p = s.publications;
    if (!rows.length) content.append(translated("p", "No findings in these reports. Check the workspace, PR and dates.", "quality-hint"));
    cards.append(
      metric("User-reported false positives", s.userFalsePositive, s.findings, "Explicit reports / all findings", true),
      metric("Decision coverage", s.decided, s.findings, "Decided / reported findings"),
      metric("Confirmed defect", s.confirmed, s.decided, "Confirmed / decided findings"),
      metric("False positive", s.falsePositive, s.decided, "False positives / decided findings", true),
      metric("Harmful fix", s.harmful, s.suggestions, "Harmful / verified suggestions", true),
      metric("Cross-round duplicate rate", p.duplicate, p.announced, "Duplicates / new, duplicate and recurring findings", true),
    );
    content.append(cards);
    if (s.decided > 0 && s.decided < 10) content.append(translated("p", "Small sample. Compare only similar changes and sampling rules.", "quality-hint"));
    const diagnostics = node("details");
    const more = node("div", undefined, "stats-grid");
    more.append(metric("Feedback coverage", s.withFeedback, s.findings, "With feedback / reported findings"),
      metric("Classified publications", p.classified, s.findings, "Classified / reported findings"));
    diagnostics.append(translated("summary", "Feedback, publication and background checks", "section-title"), more, counts([
      ["Shadow jobs", costs.jobs], ["Cost (USD)", costs.jobs > costs.unknown ? (costs.knownMicros / 1e6).toFixed(6) : "—"],
      ["Unknown cost", costs.unknown], ["Refuted by verifier", costs.refuted],
      ["Specialist confirmations", costs.specialistConfirmed], ["Partial checks", costs.partial],
    ]));
    const { rounds } = response;
    if (response.ci && Object.values(response.ci).some(Boolean)) {
      diagnostics.append(counts([["Reported CI checks passed", response.ci.passed],
        ...Object.entries(ciLabels).map(([key, title]) => [title, response.ci[key]])]));
    }
    diagnostics.append(counts([
      ["Distinct PR heads", rounds.distinctHeads], ["Same-head reports", rounds.repeatedHeadReports],
      ["Missing snapshots", rounds.missing], ["Reintroduced after a fix", p.recurrence],
      ["Retained in summary", p.retained], ["Channel mirror", p.mirror],
    ]));
    if (!rows.length) {
      content.append(diagnostics, button("Export summary", download));
      return;
    }
    const details = node("details");
    details.append(translated("summary", "Daily trend (UTC)", "section-title"));
    const day = table(details, ["UTC", "User-reported false positives", "Decision coverage", "Confirmed defect", "False positive", "Harmful fix",
      "Classified publications", "Cross-round duplicate rate", "Reintroduced after a fix"]);
    for (const b of trend) day([b.date, proportion(b.userFalsePositive, b.findings), proportion(b.decided, b.findings), proportion(b.confirmed, b.decided),
      proportion(b.falsePositive, b.decided), proportion(b.harmful, b.suggestions),
      proportion(b.publications.classified, b.findings), proportion(b.publications.duplicate, b.publications.announced),
      String(b.publications.recurrence)]);
    const tools = node("div", undefined, "quality-tools");
    tools.append(details, diagnostics);
    content.append(tools);
    const compare = rows.length > 1 ? comparison(rows) : undefined;
    if (compare) {
      tools.append(compare.details);
      if (reopen) compare.open(reopen.previous, reopen.current);
    }
    const shortcuts = node("div", undefined, "toolbar");
    for (const [key, label, test] of filters) {
      const chip = button(label, () => { filter = key; offset = 0; render(); });
      const count = rows.filter(test).length;
      chip.append(" · " + count);
      chip.setAttribute("aria-pressed", String(filter === key));
      chip.disabled = !count && filter !== key;
      shortcuts.append(chip);
    }
    content.append(translated("h3", "Filter findings", "section-title"), shortcuts);
    const filtered = rows.filter(filters.find(([key]) => key === filter)[2]);
    const page = filtered.slice(offset, offset + pageSize);
    shortcuts.append(button("Export summary", download));
    if (filtered.length > pageSize) {
      const back = button("Prev", () => { offset -= pageSize; render(); });
      const next = button("Next", () => { offset += pageSize; render(); });
      back.disabled = !offset;
      next.disabled = offset + pageSize >= filtered.length;
      const pager = node("div", undefined, "toolbar");
      pager.append(back, node("span", (offset + 1) + "–" + (offset + page.length) + " / " + filtered.length), next);
      content.append(pager);
    }
    if (!page.length) {
      content.append(translated("p", "No data", "quality-notes"));
      return;
    }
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
      if (row.disputed) messages.append(translated("div", "Disputed", "attention-text"));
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
  function auditPanel(section, names, preferred) {
    const model = select("Model", []);
    let selectedModel = "";
    const range = select("Apply time range", [["7", "Last 7 days"], ["30", "Last 30 days"]], "30");
    const picker = select("Workspace", names.map(name => [name, name]), preferred, true);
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
        const data = await request(url);
        if (!section.isConnected || ticket !== current) return;
        const { truncated, incidents = [], until = Date.now() } = data;
        const models = [...new Set([...data.rows, ...incidents].map(row => row.model).filter(Boolean))].sort();
        model.replaceChildren(new Option(t("All models"), ""), ...models.map(value => new Option(value, value)));
        if (models.includes(selectedModel)) model.value = selectedModel;
        else selectedModel = "";
        const since = until - Number(range.value) * 86400000;
        const includes = row => (!selectedModel || row.model === selectedModel) && (range.value === "30" || row.finished >= since);
        const rows = data.rows.filter(includes);
        const daily = new Map();
        const summary = { audited: 0, confirmed: 0, falsePositive: 0, missed: 0, empty: 0, specialist: 0 };
        for (const row of rows) {
          const date = new Date(row.finished).toISOString().slice(0, 10);
          if (!daily.has(date)) daily.set(date, { date, runs: 0, audited: 0, confirmed: 0, falsePositive: 0, missed: 0 });
          const day = daily.get(date);
          day.runs++;
          if (!row.counts) continue;
          if (!row.reported) summary.empty++;
          if (row.specialist) summary.specialist++;
          for (const group of [day, summary]) {
            group.audited++;
            for (const key of ["confirmed", "falsePositive", "missed"]) group[key] += row.counts[key];
          }
        }
        const { audited, confirmed, missed, falsePositive } = summary;
        const metrics = node("div", undefined, "stats-grid");
        metrics.append(metric("Audited runs", audited, rows.length, "Audited / completed reviews in this sample"),
          metric("Sample recall", confirmed, confirmed + missed, "Confirmed / (confirmed + missed)"),
          metric("False positive share", falsePositive, confirmed + falsePositive, "False positives / (confirmed + false positives)", true));
        const missedCard = node("div", undefined, "stat-card" + (missed ? " attention" : ""));
        missedCard.append(translated("div", "Verified misses", "label"), node("div", String(missed), "value"),
          counts([["Confirmed defect", confirmed], ["False positive", falsePositive]]));
        metrics.append(metric("Sample precision", confirmed, confirmed + falsePositive, "Confirmed / (confirmed + false positives)"),
          metric("Miss rate", missed, confirmed + missed, "Missed / (confirmed + missed)", true));
        const overview = counts([["Reviews", rows.length], ["No findings", rows.filter(row => !row.reported).length],
          ["Reported findings", rows.reduce((sum, row) => sum + row.reported, 0)],
          ["Risk flagged for specialist review", rows.filter(row => row.specialist).length]]);
        overview.className = "quality-overview";
        const replyFindings = rows.reduce((sum, row) => sum + (row.replyFindings ?? 0), 0);
        const reported = rows.reduce((sum, row) => sum + (row.userFalsePositive ?? 0), 0);
        body.replaceChildren(overview);
        const samples = rows.filter(row => row.blindAudit).sort((left, right) =>
          (right.blindAudit.additional ?? 0) - (left.blindAudit.additional ?? 0));
        if (data.blindAudit?.enabled || samples.length) {
          const section = node("section", undefined, "quality-notes");
          const completed = samples.filter(row => row.blindAudit.state === "reviewed");
          const billed = samples.filter(row => row.blindAudit.costMicros != null);
          const withPrice = billed.reduce((sum, row) => sum + row.blindAudit.costMicros, 0);
          const sampledShare = filter => proportion(samples.filter(filter).length, rows.filter(filter).length);
          section.append(translated("strong", "Independent AI audit"),
            translated("p", "New locations are leads for optional human review. Only human audits affect precision and recall.", "quality-hint"),
            counts([["Sampled runs", proportion(samples.length, rows.length)],
              ["Completed", proportion(completed.length, samples.length)],
              ["No findings", sampledShare(row => !row.reported)],
              ["Risk flagged for specialist review", sampledShare(row => row.specialist)],
              ["Known costs", billed.length ? (withPrice / 1000000).toFixed(6) + " USD" : "—"],
              ["Unknown cost", samples.length - billed.length],
              ["Additional AI findings", completed.reduce((sum, row) => sum + row.blindAudit.additional, 0)],
              ["Unknown", samples.filter(row => row.blindAudit.state === "unknown").length],
              ["Pending", samples.filter(row => row.blindAudit.state === "pending").length]]));
          if (data.blindAudit?.enabled) section.append(counts([["AI audit sampling rate", (data.blindAudit.sampleRate * 100) + "%"],
            ["Daily AI audit budget (USD)", data.blindAudit.dailyBudgetUsd]]));
          if (samples.length) {
            const details = node("details");
            details.open = completed.some(row => row.blindAudit.additional > 0);
            details.append(translated("summary", "Sampled runs"));
            const add = table(details, ["UTC", "Run ID", "Status", "Additional AI findings", "AI audit model group", "Model", "AI audit sampling rate", "Patch rows", "Duration", "USD"]);
            for (const row of samples) {
              const ai = row.blindAudit;
              const locations = ai.locations?.filter(item => item.additional).map(item =>
                "#" + item.fileNumber + " L" + item.line + " · " + item.category);
              add([new Date(row.finished).toISOString(), row.id, ai.reason || t(ai.state === "reviewed" ? "Completed" :
                ai.state === "pending" ? "Pending" : "Unknown"), locations?.join(", ") || (locations ? "0" : "—"),
                ai.modelChain ?? "—",
                ai.model ?? "—", ai.sampleRate == null ? "—" : (ai.sampleRate * 100).toFixed(1) + "%",
                ai.rows ?? "—", ai.durationMs == null ? "—" : ai.durationMs + " ms",
                ai.costMicros == null ? "—" : String(ai.costMicros / 1000000)]);
            }
            section.append(details);
          }
          body.append(section);
        }
        if (replyFindings) {
          const replies = node("div", undefined, "quality-notes");
          replies.append(translated("strong", "User-reported false positives"), " · " + proportion(reported, replyFindings));
          if (reported) {
            const add = table(replies, ["UTC", "Run ID", "User-reported false positives"]);
            for (const row of rows.filter(r => r.userFalsePositive)) {
              add([new Date(row.finished).toISOString(), row.id, proportion(row.userFalsePositive, row.replyFindings)]);
            }
          }
          body.append(replies);
        }
        if (truncated) body.append(translated("p", "Latest 100 completed reviews only"));
        const failed = incidents.filter(includes);
        if (failed.length) {
          const alerts = node("details", undefined, "quality-notes");
          const heading = node("summary", undefined, "section-title");
          const recent = failed.filter(row => row.finished >= until - 7 * 86400000);
          const partial = data.incidentsTruncated && incidents.at(-1).finished >= since;
          heading.append(translated("span", "Failures and timeouts"), " · " + failed.length + (partial ? "+" : ""));
          if (range.value === "30") heading.append("  ·  ", translated("span", "Last 7 days"), " " + recent.length +
            (partial && incidents.at(-1).finished >= until - 7 * 86400000 ? "+" : ""));
          alerts.append(heading);
          alerts.append(translated("p", "Inspect these runs separately. Failed reviews are excluded from recall."));
          const reasons = { timeout: "Timed out", agent_exit: "Agent exited", restart: "Service restarted" };
          const add = table(alerts, ["UTC", "Run ID", "Reason", "Model"]);
          for (const row of failed) add([new Date(row.finished).toISOString(), row.id,
            translated("span", reasons[row.reason] ?? (row.status === "timeout" ? "Timed out" : "Failed")), row.model || "—"]);
          body.append(alerts);
        }
        if (!rows.length) {
          body.append(translated("p", "No data", "quality-hint"));
          return;
        }
        const manual = node("details");
        const title = node("summary", undefined, "section-title");
        title.append(translated("span", "Audited runs"), " · " + audited + " / " + rows.length);
        manual.open = Boolean(audited || change);
        manual.append(title, translated("p", "Audit whole runs to find missed defects. Rates describe audited runs only.", "quality-hint"), metrics);
        body.append(manual);
        if (audited) {
          metrics.append(missedCard);
          if (audited < 10 || confirmed + missed < 10 || confirmed + falsePositive < 10) {
            manual.append(translated("p", "Small sample. Compare only similar changes and sampling rules.", "quality-hint"));
          }
          const history = node("details", undefined, "quality-notes");
          history.append(translated("summary", "Daily trend (UTC)", "section-title"));
          const add = table(history, ["UTC", "Audited runs", "Sample precision", "Sample recall", "Verified misses"]);
          for (const day of daily.values()) add([day.date, proportion(day.audited, day.runs),
            proportion(day.confirmed, day.confirmed + day.falsePositive), proportion(day.confirmed, day.confirmed + day.missed), day.missed]);
          manual.append(history, button("Export summary", () => saveSummary({
            version: 1, since, until, filteredByModel: Boolean(selectedModel), truncated: Boolean(truncated),
            runs: rows.length, summary: { ...summary, replyFindings, userFalsePositive: reported }, trend: [...daily.values()],
          }, "review-audits.json")));
        }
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
        const panel = node("div", undefined, "audit-editor");
        const shortcuts = node("div", undefined, "toolbar");
        const choices = [
          ["All statuses", () => true],
          ["Additional AI findings", row => row.blindAudit?.additional > 0],
          ["Not audited (optional)", row => !row.counts],
          ["No findings", row => !row.reported],
          ["Reported findings", row => row.reported > 0],
          ["Risk flagged for specialist review", row => row.specialist],
          ["Verified misses", row => row.counts?.missed],
          ["False positive", row => row.counts?.falsePositive],
        ];
        for (const [title, matches] of choices) {
          const chip = button(title, () => {
            for (const other of shortcuts.children) other.setAttribute("aria-pressed", String(other === chip));
            for (const option of runs.options) option.hidden = !matches(rows[option.index]);
            runs.selectedIndex = rows.findIndex(matches);
            edit();
          });
          const count = rows.filter(matches).length;
          chip.append(" · " + count);
          chip.disabled = !count;
          chip.setAttribute("aria-pressed", String(title === "All statuses"));
          shortcuts.append(chip);
        }
        panel.append(shortcuts, runs, translated("p", "Check the change for missed defects, even when the report is empty. Count each defect once.", "quality-notes"), editor);
        manual.append(panel);
        runs.onchange = edit;
        edit();
      } catch (error) {
        if (current === ticket) body.replaceChildren(translated("span",
          error.message === "Review changed. Refresh before saving." ? error.message : "Unavailable"));
      }
    }
    picker.onchange = () => { selectedModel = ""; void load(); };
    model.onchange = () => { selectedModel = model.value; void load(); };
    range.onchange = () => load();
    const toolbar = node("div", undefined, "toolbar");
    toolbar.append(picker, model, range, button("Refresh", () => load()));
    section.append(translated("p", "Auditing is optional. Unaudited runs require no action and do not affect sample rates.", "quality-hint"), toolbar, body);
    void load();
  }
  async function show(preferred) {
    reset();
    const ticket = generation;
    status = node("div");
    status.append(translated("span", "Loading..."));
    status.setAttribute("role", "status");
    root.append(status);
    try {
      const data = await request(endpoint);
      if (generation !== ticket) return;
      const audit = node("section");
      const reports = node("section");
      const hasAudits = !!data.auditWorkspaces?.length;
      const hasReports = !!data.workspaces.length;
      const modes = node("div", undefined, "toolbar");
      const findings = button("Check reported findings", () => panel(false));
      const samples = button("Review sample audits", () => panel(true));
      function panel(showAudit) {
        audit.hidden = !showAudit;
        reports.hidden = showAudit;
        findings.setAttribute("aria-pressed", String(!showAudit));
        samples.setAttribute("aria-pressed", String(showAudit));
      }
      modes.append(findings, samples);
      root.replaceChildren(modes, reports, audit);
      reports.append(translated("p", "Only explicit user reports count. No reply counts as no reported false positive. Manual decisions are separate.", "quality-hint"), status);
      const selected = data.auditWorkspaces?.includes(preferred) ? preferred : undefined;
      panel(!hasReports || !!selected);
      if (hasAudits) auditPanel(audit, data.auditWorkspaces, selected);
      else audit.append(translated("p", "Enable review.routing.evaluation.enabled for a workspace to audit runs.", "quality-hint"));
      if (!hasReports) {
        status.replaceChildren(translated("span", "See direct replies under Review sample audits. Configure review_feedback for PR comparisons."));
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
      filter = "all";
      workspace.onchange = days.onchange = pull.onchange = refresh;
      controls.append(workspace, days, pull, button("Refresh", refresh));
      content = node("div");
      reports.insertBefore(controls, status);
      reports.append(content);
      await refresh();
    } catch (error) { failed(error, ticket); }
  }
  return { show, refresh, reset };
}
