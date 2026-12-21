/**
 * Agent Improvement Loop issue reports UI for the Admin dashboard.
 *
 * Plain-browser ESM: no framework, no Node APIs. Renders into #improvement-root
 * and #improvement-detail-dialog using DOM textContent/createTextNode only
 * (zero innerHTML interpolation of dynamic or model-generated text).
 */

const PAGE_SIZE = 20;
const FIX_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/u;
const STYLE_ID = "aicr-improvement-styles";

const STYLES = `
.imp-toolbar{display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap;margin-bottom:0.75rem}
.imp-toolbar label{font-size:0.75rem;color:var(--muted)}
.imp-toolbar select,.imp-toolbar input{padding:0.375rem 0.5rem;background:var(--bg);border:1px solid var(--border);border-radius:6px;color:var(--text);font-size:0.8125rem}
.imp-toolbar input[type="search"]{min-width:14rem;flex:1 1 14rem;max-width:24rem}
.imp-pager{display:flex;gap:0.5rem;align-items:center;margin:0.75rem 0}
.imp-status-line{font-size:0.8125rem;color:var(--muted);min-height:1.25rem;margin-bottom:0.5rem}
.imp-analysis{max-width:28rem;overflow-wrap:anywhere}
.imp-code-cell{min-width:12rem;overflow-wrap:anywhere}
.imp-table-status{white-space:nowrap}
.imp-num{text-align:right;white-space:nowrap}
.imp-details{margin-top:1.25rem;background:var(--card);border:1px solid var(--border);border-radius:8px;padding:0.75rem 1rem}
.imp-details summary{cursor:pointer;font-weight:600;font-size:0.9375rem}
.imp-chips{display:flex;gap:0.5rem;flex-wrap:wrap;margin:0.75rem 0}
.imp-chip{background:var(--bg);border:1px solid var(--border);border-radius:9999px;padding:0.15rem 0.6rem;font-size:0.75rem;color:var(--muted)}
#improvement-detail-dialog{margin:auto;width:min(48rem,calc(100% - 2rem));max-height:calc(100vh - 2rem);overflow:auto;padding:1.25rem;border:1px solid var(--border);border-radius:12px;background:var(--card);color:var(--text)}
#improvement-detail-dialog::backdrop{background:#0009}
.imp-dialog-head{display:flex;justify-content:space-between;align-items:flex-start;gap:0.75rem;margin-bottom:1rem;border-bottom:1px solid var(--border);padding-bottom:0.75rem}
.imp-dialog-head h2{font-size:1.125rem;overflow-wrap:anywhere}
.imp-dialog-meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(14rem,1fr));gap:0.75rem;margin-bottom:1rem;padding:0.75rem;background:var(--bg);border:1px solid var(--border);border-radius:8px}
.imp-dialog-meta dt{font-size:0.75rem;color:var(--muted);text-transform:uppercase;letter-spacing:0.04em}
.imp-dialog-meta dd{font-size:0.8125rem;margin-top:0.15rem;overflow-wrap:anywhere}
.imp-dialog-section{margin-bottom:1rem}
.imp-dialog-section h3{font-size:0.875rem;color:var(--muted);text-transform:uppercase;letter-spacing:0.04em;margin-bottom:0.35rem}
.imp-dialog-section p,.imp-dialog-section li{font-size:0.875rem;overflow-wrap:anywhere}
.imp-dialog-section ul{padding-left:1.25rem;display:grid;gap:0.35rem}
.imp-manage{border-top:1px solid var(--border);padding-top:1rem;margin-top:1rem}
.imp-form{display:grid;gap:0.6rem;margin-top:0.5rem}
.imp-form label{display:grid;gap:0.25rem;font-size:0.8125rem;color:var(--muted)}
.imp-form input,.imp-form textarea{width:100%;padding:0.5rem;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font-size:0.875rem}
.imp-form-actions{display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center;margin-top:0.25rem}
.imp-form-actions button{white-space:normal}
.imp-dialog-section>summary{cursor:pointer;font-weight:600;margin:0.75rem 0}
.imp-btn-danger{background:rgba(239,68,68,0.15);border:1px solid rgba(239,68,68,0.4);color:var(--red)}
.imp-btn-danger:hover{opacity:0.9}
.imp-inline-row{display:flex;gap:0.4rem;align-items:center;flex-wrap:wrap}
`;

function translate(message, values) {
  return globalThis.aicrDashboardI18n?.text(message, values)
    ?? message.replace(/\{(\w+)\}/gu, (placeholder, name) => (
      values && Object.hasOwn(values, name) ? String(values[name]) : placeholder
    ));
}

function activeLocale() {
  return globalThis.aicrDashboardI18n?.language;
}

function fmtNumber(value) {
  return value == null ? "—" : Number(value).toLocaleString(activeLocale());
}

function fmtTime(ms) {
  return ms == null ? "—" : new Date(ms).toLocaleString(activeLocale());
}

function fmtDuration(ms) {
  if (ms == null) return "—";
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function fmtBytes(bytes) {
  const value = Number(bytes || 0);
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return translate("{count} bytes", { count: fmtNumber(value) });
}

function libraryDisplayLabel(label, labelSource) {
  if (labelSource === "unmatched") {
    return translate("Archived / unmatched ({id})", { id: label });
  }
  return label;
}

function reopenLabel(cause) {
  return translate(cause === "new_evidence" ? "New evidence after closure" :
    cause === "verified_scope" ? "Recurrence in verified scope" : "Unclassified reopening");
}

function issueStatusLabel(status) {
  if (status === "open") return translate("Open");
  if (status === "reopened") return translate("Reopened");
  if (status === "resolved") return translate("Resolved");
  if (status === "closed") return translate("Closed");
  return String(status);
}

function issueBadgeClass(status) {
  if (status === "resolved") return "badge badge-success";
  if (status === "closed") return "badge";
  if (status === "reopened") return "badge badge-failure";
  return "badge badge-analyzing";
}

function jobStatusLabel(status) {
  const labels = {
    pending: "Pending",
    applied: "Waiting export",
    exported: "Exported",
    no_issue: "No issue",
    insufficient_evidence: "Insufficient evidence",
    failed: "Failed",
    skipped: "Skipped",
    preview: "Preview",
  };
  return translate(labels[status] || status);
}

function jobBadgeClass(status) {
  if (status === "exported" || status === "no_issue") return "badge badge-success";
  if (status === "failed") return "badge badge-failure";
  if (status === "pending" || status === "applied") return "badge badge-running";
  return "badge badge-skip";
}

function entryOwnerLabel(owner) {
  const labels = {
    review_run: "Review run",
    auto_commit: "Auto-commit",
    review_api: "Machine API",
    im_command: "IM command",
    orchestration: "v2 task",
  };
  return translate(labels[owner] || owner);
}

function unavailableReasonText(reason) {
  const messages = {
    improvement_loop_disabled: "Improvement loop is currently disabled. Saved reports are shown in read-only mode.",
    export_pending: "An export is currently in progress for this library. Refresh shortly to update issues.",
    no_exported_task: "No retained exported v2 task is available for this library to trigger a re-export.",
    orchestration_unavailable: "v2 orchestration runtime is not active on this server.",
  };
  return translate(messages[reason] || "Issue updates are currently unavailable.");
}

function createEl(doc, tag, props, ...children) {
  const node = doc.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue;
      if (key === "className") node.className = value;
      else if (key === "text") node.textContent = String(value);
      else if (key === "disabled") node.disabled = Boolean(value);
      else if (key === "open") node.open = Boolean(value);
      else if (key === "value") node.value = String(value);
      else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === "string" ? doc.createTextNode(child) : child);
  }
  return node;
}

function readAdminToken() {
  if (typeof globalThis.authToken === "string" && globalThis.authToken) return globalThis.authToken;
  try {
    return globalThis.localStorage?.getItem("aicr_token") ?? null;
  } catch {
    return null;
  }
}

function ensureStyles(doc) {
  if (!doc.head || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = STYLES;
  doc.head.append(style);
}

export function createImprovementApp(deps) {
  const doc = deps.root;
  const fetchFn = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const getToken = deps.getToken ?? readAdminToken;
  const onUnauthorized = deps.onUnauthorized ?? (() => {
    if (typeof globalThis.logout === "function") globalThis.logout();
  });
  const confirmFn = deps.confirm ?? ((msg) => globalThis.confirm(msg));

  ensureStyles(doc);
  let dialogBound = false;
  function ensureDialogBound() {
    const dialog = dialogEl();
    if (!dialog || dialogBound || typeof dialog.addEventListener !== "function") return;
    dialogBound = true;
    dialog.addEventListener("close", () => {
      detailRequestSeq++;
      activeDetail = null;
      detailLoading = false;
      detailError = null;
      detailActionStatus = "";
      detailBusy = false;
    });
  }

  let visible = false;
  let listRequestSeq = 0;
  let detailRequestSeq = 0;
  let lastData = null;
  let lastError = null;
  let loading = false;
  let recentJobsOpen = false;
  let activeDetail = null;
  let detailLoading = false;
  let detailError = null;
  let detailActionStatus = "";
  let detailBusy = false;
  let detailDraft = { fix: "", verification: "", reason: "" };

  const filters = {
    library: "",
    status: "all",
    component: "all",
    q: "",
    sort: "default",
    page: 1,
  };

  async function apiJson(path, init) {
    const token = getToken();
    const headers = Object.assign({ Accept: "application/json" }, init?.headers || {});
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetchFn(path, Object.assign({}, init || {}, { headers }));
    let body = null;
    try { body = await response.json(); } catch { /* Non-JSON error bodies leave body null. */ }
    if (response.status === 401) {
      if (token && token === getToken()) onUnauthorized();
      throw Object.assign(new Error("unauthorized"), { status: 401, body });
    }
    return { ok: response.ok, status: response.status, body };
  }

  function rootEl() { return doc.getElementById("improvement-root"); }
  function dialogEl() { return doc.getElementById("improvement-detail-dialog"); }

  async function loadReports() {
    if (!getToken()) return;
    const seq = ++listRequestSeq;
    loading = true;
    lastError = null;
    render();
    const params = new URLSearchParams({
      page: String(filters.page),
      limit: String(PAGE_SIZE),
      status: filters.status,
      component: filters.component,
      sort: filters.sort,
    });
    if (filters.library) params.set("library", filters.library);
    if (filters.q.trim()) params.set("q", filters.q.trim());
    try {
      const res = await apiJson(`api/admin/improvement/reports?${params}`, { cache: "no-store" });
      if (seq !== listRequestSeq || !getToken()) return;
      if (!res.ok) {
        lastError = res.status === 503
          ? translate("Improvement reports are unavailable because the business database is not configured.")
          : (res.body?.message || `HTTP ${res.status}`);
        lastData = null;
        return;
      }
      lastData = res.body;
      if (lastData.items.length === 0 && filters.page > 1 && lastData.total > 0) {
        filters.page = 1;
        loading = false;
        await loadReports();
        return;
      }
    } catch (error) {
      if (seq !== listRequestSeq || !getToken()) return;
      lastError = error instanceof Error ? error.message : String(error);
      lastData = null;
    } finally {
      if (seq === listRequestSeq) {
        loading = false;
        render();
      }
    }
  }

  async function openDetail(libraryId, issueId) {
    const dialog = dialogEl();
    if (!dialog || !getToken()) return;
    ensureDialogBound();
    const seq = ++detailRequestSeq;
    detailLoading = true;
    detailError = null;
    detailActionStatus = "";
    detailBusy = false;
    detailDraft = { fix: "", verification: "", reason: "" };
    activeDetail = { libraryId, issueId, data: null };
    renderDialog();
    if (!dialog.open && typeof dialog.showModal === "function") dialog.showModal();
    try {
      const res = await apiJson(
        `api/admin/improvement/libraries/${encodeURIComponent(libraryId)}/issues/${encodeURIComponent(issueId)}`,
        { cache: "no-store" },
      );
      if (seq !== detailRequestSeq || !getToken()) return;
      if (!res.ok) {
        detailError = res.body?.withdrawn
          ? translate("This issue card has been withdrawn.")
          : (res.body?.message || translate("Could not load issue details."));
        return;
      }
      activeDetail = { libraryId, issueId, data: res.body };
    } catch (error) {
      if (seq !== detailRequestSeq || !getToken()) return;
      detailError = error instanceof Error ? error.message : String(error);
    } finally {
      if (seq === detailRequestSeq) {
        detailLoading = false;
        renderDialog();
      }
    }
  }

  async function submitResolve(event) {
    event.preventDefault();
    if (detailBusy || !activeDetail?.data) return;
    const { library, issue } = activeDetail.data;
    if (!library.actionTask) return;
    const fix = detailDraft.fix.trim();
    const verification = detailDraft.verification.trim();
    if (fix === "maintenance:closed_insufficient_evidence") {
      detailActionStatus = translate("The update was rejected because one or more fields were invalid.");
      renderDialog();
      return;
    }
    if (!FIX_ID_PATTERN.test(fix)) {
      detailActionStatus = translate("Fix identifier must be 1–128 characters using letters, digits, or . _ : -.");
      renderDialog();
      return;
    }
    if (!verification || verification.length > 256 || /[\p{Cc}<>]|https?:\/\//u.test(verification)) {
      detailActionStatus = translate("Verification must be plain text up to 256 characters without angle brackets or URLs.");
      renderDialog();
      return;
    }
    await runIssueMutation("resolve", {
      expected_edition: library.edition,
      fix,
      verification,
    }, library.actionTask, issue.id);
  }

  async function submitInsufficientEvidence(event) {
    event.preventDefault();
    if (detailBusy || !activeDetail?.data) return;
    const { library, issue } = activeDetail.data;
    if (!library.actionTask || !["open", "reopened"].includes(issue.status)) return;
    const reason = detailDraft.reason.trim();
    if (!reason || reason.length > 256 || /[\p{Cc}<>]|https?:\/\//u.test(reason)) {
      detailActionStatus = translate("The reason must be plain text up to 256 characters without angle brackets or URLs.");
      renderDialog();
      return;
    }
    if (!confirmFn(translate("Close for insufficient evidence? New observations may reopen this issue."))) return;
    await runIssueMutation("close", { expected_edition: library.edition, reason }, library.actionTask, issue.id);
  }

  async function submitWithdraw() {
    if (detailBusy || !activeDetail?.data) return;
    const { library, issue } = activeDetail.data;
    if (!library.actionTask) return;
    if (!confirmFn(translate("Withdraw this issue card? It will be removed from exported editions and this issue ID will not form new cards."))) {
      return;
    }
    await runIssueMutation("withdraw", { expected_edition: library.edition }, library.actionTask, issue.id);
  }

  async function runIssueMutation(operation, payload, task, issueId) {
    if (!activeDetail) return;
    const targetLibraryId = activeDetail.libraryId;
    const targetIssueId = activeDetail.issueId;
    const issueIsClosed = activeDetail.data?.issue.status === "closed";
    const isSameDetail = () => activeDetail?.libraryId === targetLibraryId && activeDetail?.issueId === targetIssueId;
    detailBusy = true;
    detailActionStatus = translate("Submitting update…");
    renderDialog();
    try {
      const url = operation === "close" || operation === "resolve" && issueIsClosed
        ? `api/admin/improvement/libraries/${encodeURIComponent(targetLibraryId)}/issues/${encodeURIComponent(issueId)}/${operation}`
        : `api/admin/review-long-tasks/v2/${encodeURIComponent(task.taskId)}/improvement/issues/${encodeURIComponent(issueId)}/${operation}?workspace_id=${encodeURIComponent(task.workspaceId)}`;
      const res = await apiJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!getToken()) return;
      if (res.status === 202 || res.ok) {
        const edition = res.body?.edition;
        const successMessage = operation === "withdraw"
          ? translate("Issue withdrawn (edition {edition}). Background export is queued.", { edition: fmtNumber(edition) })
          : operation === "close"
            ? translate("Closed for insufficient evidence (edition {edition}). Background export is queued.", { edition: fmtNumber(edition) })
            : translate("Issue marked resolved (edition {edition}). Background export is queued.", { edition: fmtNumber(edition) });
        await loadReports();
        if (!isSameDetail()) return;
        detailDraft = { fix: "", verification: "", reason: "" };
        detailBusy = false;
        if (operation === "withdraw") {
          activeDetail = { ...activeDetail, withdrawn: true };
          detailActionStatus = successMessage;
          renderDialog();
        } else {
          await openDetail(targetLibraryId, targetIssueId);
          if (!isSameDetail()) return;
          detailActionStatus = successMessage;
          renderDialog();
        }
        return;
      }
      if (!isSameDetail()) return;
      if (res.status === 409) {
        if (res.body?.error === "knowledge_capacity_reached") {
          detailActionStatus = translate("Knowledge library capacity limit reached. Free space before updating.");
        } else {
          detailActionStatus = translate("Edition conflict: the library changed. Reloading the latest version…");
          detailBusy = false;
          renderDialog();
          await Promise.all([loadReports(), openDetail(targetLibraryId, targetIssueId)]);
          if (!isSameDetail()) return;
          detailActionStatus = translate("Reloaded the latest edition after a version conflict. Review and submit again.");
          renderDialog();
          return;
        }
      } else if (res.status === 400) {
        detailActionStatus = translate("The update was rejected because one or more fields were invalid.");
      } else if (res.status === 404) {
        detailActionStatus = translate("This issue or reference task is no longer available for updates.");
      } else {
        detailActionStatus = res.body?.message || `HTTP ${res.status}`;
      }
    } catch (error) {
      if (isSameDetail()) detailActionStatus = error instanceof Error ? error.message : String(error);
    } finally {
      if (isSameDetail()) {
        detailBusy = false;
        renderDialog();
      }
    }
  }

  function closeDialog() {
    const dialog = dialogEl();
    detailRequestSeq++;
    activeDetail = null;
    detailLoading = false;
    detailError = null;
    detailActionStatus = "";
    detailBusy = false;
    if (dialog?.open && typeof dialog.close === "function") dialog.close();
  }

  function renderSummaryCards(data) {
    const grid = createEl(doc, "div", { className: "stats-grid" });
    const cfg = data.config;
    const quota = data.quota;
    const cards = data.summary.cards;
    const jobs = data.summary.jobs;
    const activeCount = cards.open + cards.reopened;
    const quotaRatio = quota.maxBytes > 0 ? Math.min(100, (quota.usedBytes / quota.maxBytes) * 100) : 0;

    const kpis = [
      {
        label: translate("Improvement loop"),
        value: cfg.enabled ? translate("Enabled") : translate("Disabled"),
        sub: cfg.enabled
          ? translate("Model chain: {chain}", { chain: cfg.modelChain || "—" })
          : translate("Read-only review of saved libraries"),
      },
      {
        label: translate("Knowledge quota"),
        value: `${fmtNumber(quota.librariesUsed)} / ${fmtNumber(quota.librariesLimit)}`,
        sub: `${fmtBytes(quota.usedBytes)} / ${fmtNumber(cfg.maxKnowledgeMib)} MiB (${quotaRatio.toFixed(1)}%)`,
      },
      {
        label: translate("Active issue cards"),
        value: fmtNumber(activeCount),
        sub: translate("Open {open} · Reopened {reopened} · Resolved {resolved} · Closed {closed} · Withdrawn {withdrawn}", {
          open: fmtNumber(cards.open),
          reopened: fmtNumber(cards.reopened),
          resolved: fmtNumber(cards.resolved),
          closed: fmtNumber(cards.closed ?? 0),
          withdrawn: fmtNumber(cards.withdrawn),
        }) + (data.summary.reopenCauses && cards.reopened ? " · " +
          Object.entries(data.summary.reopenCauses).map(([cause, count]) => reopenLabel(cause) + " " + fmtNumber(count)).join(" · ") : ""),
        extra: (cards.overflow > 0 || cards.reviewNeeded > 0)
          ? translate("Overflow {overflow} · Review needed {review}", {
            overflow: fmtNumber(cards.overflow),
            review: fmtNumber(cards.reviewNeeded),
          })
          : null,
      },
      {
        label: translate("Diagnostic jobs"),
        value: fmtNumber(jobs.total),
        sub: translate("Exported {exported} · Waiting export {applied} · Pending {pending} · Failed {failed}", {
          exported: fmtNumber(jobs.statusCounts.exported),
          applied: fmtNumber(jobs.statusCounts.applied),
          pending: fmtNumber(jobs.statusCounts.pending),
          failed: fmtNumber(jobs.statusCounts.failed),
        }),
        extra: jobs.oldestBacklogAgeMs !== null
          ? translate("Oldest backlog: {age}", { age: fmtDuration(jobs.oldestBacklogAgeMs) })
          : translate("No pending backlog"),
      },
    ];

    for (const kpi of kpis) {
      grid.append(createEl(doc, "div", { className: "stat-card" },
        createEl(doc, "div", { className: "label", text: kpi.label }),
        createEl(doc, "div", { className: "value", text: kpi.value }),
        createEl(doc, "div", { className: "sub", text: kpi.sub }),
        kpi.extra ? createEl(doc, "div", { className: "sub", text: kpi.extra }) : null,
      ));
    }
    return grid;
  }

  function renderToolbar(data) {
    const librarySelect = createEl(doc, "select", {
      id: "improvement-library",
      onchange: (event) => {
        filters.library = event.target.value;
        filters.page = 1;
        void loadReports();
      },
    }, createEl(doc, "option", { value: "", text: translate("All libraries") }));
    for (const lib of data?.libraries ?? []) {
      const label = libraryDisplayLabel(lib.label, lib.labelSource);
      const active = lib.cardCounts.open + lib.cardCounts.reopened;
      const option = createEl(doc, "option", {
        value: lib.libraryId,
        text: `${label} (ed. ${lib.edition} · ${fmtNumber(active)}/${fmtNumber(lib.cardCounts.total)})`,
      });
      librarySelect.append(option);
    }
    librarySelect.value = filters.library;

    const statusSelect = createEl(doc, "select", {
      id: "improvement-status",
      onchange: (event) => {
        filters.status = event.target.value;
        filters.page = 1;
        void loadReports();
      },
    },
      createEl(doc, "option", { value: "all", text: translate("All statuses") }),
      createEl(doc, "option", { value: "active", text: translate("Open & reopened") }),
      createEl(doc, "option", { value: "open", text: translate("Open") }),
      createEl(doc, "option", { value: "reopened", text: translate("Reopened") }),
      createEl(doc, "option", { value: "resolved", text: translate("Resolved") }),
      createEl(doc, "option", { value: "closed", text: translate("Closed") }),
    );
    statusSelect.value = filters.status;

    const componentSelect = createEl(doc, "select", {
      id: "improvement-component",
      onchange: (event) => {
        filters.component = event.target.value;
        filters.page = 1;
        void loadReports();
      },
    },
      createEl(doc, "option", { value: "all", text: translate("All components") }),
      createEl(doc, "option", { value: "agent", text: "agent" }),
      createEl(doc, "option", { value: "model", text: "model" }),
      createEl(doc, "option", { value: "tool", text: "tool" }),
    );
    componentSelect.value = filters.component;

    const sortSelect = createEl(doc, "select", {
      id: "improvement-sort",
      onchange: (event) => {
        filters.sort = event.target.value;
        filters.page = 1;
        void loadReports();
      },
    },
      createEl(doc, "option", { value: "default", text: translate("Unresolved first") }),
      createEl(doc, "option", { value: "count", text: translate("Most affected tasks") }),
      createEl(doc, "option", { value: "last_seen", text: translate("Most recently seen") }),
      createEl(doc, "option", { value: "first_seen", text: translate("First seen") }),
    );
    sortSelect.value = filters.sort;

    const searchInput = createEl(doc, "input", {
      id: "improvement-search",
      type: "search",
      maxlength: "128",
      value: filters.q,
      placeholder: translate("Search code, stage, analysis, or ID…"),
      oninput: (event) => { filters.q = event.target.value; },
      onkeydown: (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          filters.page = 1;
          void loadReports();
        }
      },
    });

    const searchBtn = createEl(doc, "button", {
      id: "improvement-search-btn",
      type: "button",
      className: "btn btn-sm btn-ghost",
      text: translate("Search"),
      onclick: () => {
        filters.page = 1;
        void loadReports();
      },
    });

    const refreshBtn = createEl(doc, "button", {
      id: "improvement-refresh-btn",
      type: "button",
      className: "btn btn-sm btn-ghost",
      disabled: loading,
      text: translate("Refresh"),
      onclick: () => { void loadReports(); },
    });

    return createEl(doc, "div", { className: "imp-toolbar" },
      createEl(doc, "label", { for: "improvement-library", text: translate("Library") }), librarySelect,
      createEl(doc, "label", { for: "improvement-status", text: translate("Status") }), statusSelect,
      createEl(doc, "label", { for: "improvement-component", text: translate("Component") }), componentSelect,
      createEl(doc, "label", { for: "improvement-sort", text: translate("Sort") }), sortSelect,
      searchInput,
      searchBtn,
      refreshBtn,
    );
  }

  function renderIssuesTable(data) {
    const pager = createEl(doc, "div", { className: "imp-pager" },
      createEl(doc, "button", {
        id: "improvement-prev",
        type: "button",
        className: "btn btn-sm btn-ghost",
        disabled: loading || filters.page <= 1,
        text: translate("Prev"),
        onclick: () => {
          if (filters.page > 1) {
            filters.page--;
            void loadReports();
          }
        },
      }),
      createEl(doc, "span", {
        id: "improvement-page-info",
        className: "cell-sub",
        text: translate("Page {page} · {shown} of {total} issues", {
          page: fmtNumber(data.page),
          shown: fmtNumber(data.items.length),
          total: fmtNumber(data.total),
        }),
      }),
      createEl(doc, "button", {
        id: "improvement-next",
        type: "button",
        className: "btn btn-sm btn-ghost",
        disabled: loading || !data.hasMore,
        text: translate("Next"),
        onclick: () => {
          if (data.hasMore) {
            filters.page++;
            void loadReports();
          }
        },
      }),
    );

    const tbody = createEl(doc, "tbody", { id: "improvement-table" });
    if (data.items.length === 0) {
      const hasFilter = Boolean(filters.library || filters.status !== "all" || filters.component !== "all" || filters.q.trim());
      tbody.append(createEl(doc, "tr", null,
        createEl(doc, "td", {
          colspan: "8",
          style: "text-align:center;color:var(--muted)",
          text: hasFilter
            ? translate("No issue reports match the current filters.")
            : translate("No improvement issue reports recorded yet."),
        }),
      ));
    } else {
      for (const item of data.items) {
        const libLabel = libraryDisplayLabel(item.libraryLabel, item.libraryLabelSource);
        const analysisCell = createEl(doc, "td", { className: "imp-analysis" },
          createEl(doc, "div", { text: item.analysis }),
          item.check && (item.status === "open" || item.status === "reopened") ? createEl(doc, "div", { className: "cell-sub", text: item.check }) : null,
          createEl(doc, "div", {
            className: "cell-sub",
            text: translate("Observations: {samples} · Notes: {notes}", {
              samples: fmtNumber(item.sampleCount),
              notes: fmtNumber(item.noteCount),
            }),
          }),
        );
        const detailBtn = createEl(doc, "button", {
          type: "button",
          className: "btn btn-sm btn-ghost",
          text: translate("Details"),
          onclick: () => { void openDetail(item.libraryId, item.id); },
        });
        tbody.append(createEl(doc, "tr", null,
          createEl(doc, "td", { className: "imp-code-cell" },
            createEl(doc, "div", { className: "mono", text: item.code }),
            createEl(doc, "div", { className: "cell-sub", text: `${item.stage} · ${item.id.slice(0, 10)}` }),
          ),
          createEl(doc, "td", { className: "imp-table-status" },
            createEl(doc, "span", { className: issueBadgeClass(item.status), text: issueStatusLabel(item.status) }),
            item.status === "reopened" ? createEl(doc, "div", { className: "cell-sub", text: reopenLabel(item.reopenCause) }) : null,
          ),
          createEl(doc, "td", { className: "mono", text: item.component }),
          createEl(doc, "td", null,
            createEl(doc, "div", { text: libLabel }),
            createEl(doc, "div", { className: "cell-sub mono", text: `ed. ${item.edition} · ${item.libraryId.slice(0, 8)}` }),
          ),
          createEl(doc, "td", { className: "imp-num", text: fmtNumber(item.count) }),
          createEl(doc, "td", null,
            createEl(doc, "div", { text: fmtTime(item.lastAt) }),
            createEl(doc, "div", { className: "cell-sub", text: translate("First: {time}", { time: fmtTime(item.firstAt) }) }),
          ),
          analysisCell,
          createEl(doc, "td", null, detailBtn),
        ));
      }
    }

    const table = createEl(doc, "div", { className: "table-scroll" },
      createEl(doc, "table", null,
        createEl(doc, "thead", null,
          createEl(doc, "tr", null,
            createEl(doc, "th", { scope: "col", text: translate("Issue") }),
            createEl(doc, "th", { scope: "col", className: "imp-table-status", text: translate("Status") }),
            createEl(doc, "th", { scope: "col", text: translate("Component") }),
            createEl(doc, "th", { scope: "col", text: translate("Library") }),
            createEl(doc, "th", { scope: "col", className: "imp-num", text: translate("Affected tasks") }),
            createEl(doc, "th", { scope: "col", text: translate("Last seen") }),
            createEl(doc, "th", { scope: "col", text: translate("Possible cause") }),
            createEl(doc, "th", { scope: "col", text: translate("Actions") }),
          ),
        ),
        tbody,
      ),
    );
    return createEl(doc, "div", null, pager, table);
  }

  function renderRecentJobs(data) {
    const jobs = data.summary.jobs;
    const details = createEl(doc, "details", {
      id: "improvement-recent-jobs",
      className: "imp-details",
      open: recentJobsOpen,
      ontoggle: (event) => { recentJobsOpen = Boolean(event.target.open); },
    });
    details.append(createEl(doc, "summary", {
      text: translate("Recent diagnostic jobs ({count})", { count: fmtNumber(data.recentJobs.length) }),
    }));

    const chips = createEl(doc, "div", { className: "imp-chips" });
    for (const status of ["exported", "applied", "pending", "no_issue", "insufficient_evidence", "failed", "skipped", "preview"]) {
      const count = jobs.statusCounts[status] ?? 0;
      chips.append(createEl(doc, "span", {
        className: "imp-chip",
        text: `${jobStatusLabel(status)}: ${fmtNumber(count)}`,
      }));
    }
    details.append(chips);

    const reasonEntries = Object.entries(jobs.reasonCounts || {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (reasonEntries.length > 0) {
      const reasons = createEl(doc, "div", { className: "imp-chips" });
      for (const [reason, count] of reasonEntries.slice(0, 8)) {
        reasons.append(createEl(doc, "span", { className: "imp-chip mono", text: `${reason}: ${fmtNumber(count)}` }));
      }
      details.append(reasons);
    }

    if (jobs.truncated) {
      details.append(createEl(doc, "p", {
        className: "cell-sub",
        style: "margin-bottom:0.5rem",
        text: translate("Summary counts cover the latest {count} diagnostic runs.", { count: fmtNumber(jobs.scannedRuns) }),
      }));
    }

    const tbody = createEl(doc, "tbody", { id: "improvement-jobs-table" });
    if (data.recentJobs.length === 0) {
      tbody.append(createEl(doc, "tr", null,
        createEl(doc, "td", {
          colspan: "7",
          style: "text-align:center;color:var(--muted)",
          text: translate("No diagnostic jobs recorded yet."),
        }),
      ));
    } else {
      for (const job of data.recentJobs) {
        const reasonParts = [];
        if (job.jobReason) reasonParts.push(job.jobReason);
        if (job.previewCount > 0) {
          const codes = job.preview.map((item) => item.code).join(", ");
          reasonParts.push(translate("Preview ({count}): {codes}", { count: fmtNumber(job.previewCount), codes }));
        }
        const sourceCell = createEl(doc, "td", null,
          createEl(doc, "div", { text: entryOwnerLabel(job.entryOwner) }),
          job.mode === "shadow"
            ? createEl(doc, "span", { className: "badge badge-skip", text: "shadow" })
            : null,
        );
        tbody.append(createEl(doc, "tr", null,
          createEl(doc, "td", null,
            createEl(doc, "div", { text: fmtTime(job.finishedAt ?? job.createdAt) }),
            job.finishedAt ? createEl(doc, "div", { className: "cell-sub", text: fmtTime(job.createdAt) }) : null,
          ),
          createEl(doc, "td", null,
            createEl(doc, "div", { text: job.libraryLabel }),
            job.repoRef ? createEl(doc, "div", { className: "cell-sub", text: job.repoRef }) : null,
          ),
          sourceCell,
          createEl(doc, "td", null,
            createEl(doc, "div", { className: "mono", title: job.taskId, text: job.taskId.slice(0, 12) }),
            createEl(doc, "div", { className: "cell-sub", text: job.stopReason ? `${job.runStatus} (${job.stopReason})` : job.runStatus }),
          ),
          createEl(doc, "td", { className: "imp-table-status" },
            createEl(doc, "span", { className: jobBadgeClass(job.jobStatus), text: jobStatusLabel(job.jobStatus) }),
          ),
          createEl(doc, "td", { className: "mono", text: reasonParts.join(" · ") || "—" }),
          createEl(doc, "td", { className: "imp-num", text: fmtNumber(job.requests) }),
        ));
      }
    }

    details.append(createEl(doc, "div", { className: "table-scroll" },
      createEl(doc, "table", null,
        createEl(doc, "thead", null,
          createEl(doc, "tr", null,
            createEl(doc, "th", { scope: "col", text: translate("Time") }),
            createEl(doc, "th", { scope: "col", text: translate("Library") }),
            createEl(doc, "th", { scope: "col", text: translate("Source") }),
            createEl(doc, "th", { scope: "col", text: translate("Task") }),
            createEl(doc, "th", { scope: "col", className: "imp-table-status", text: translate("Diagnosis status") }),
            createEl(doc, "th", { scope: "col", text: translate("Reason / Preview") }),
            createEl(doc, "th", { scope: "col", className: "imp-num", text: translate("Requests") }),
          ),
        ),
        tbody,
      ),
    ));
    return details;
  }

  function render() {
    const root = rootEl();
    if (!root) return;
    const statusText = loading
      ? translate("Loading improvement reports…")
      : lastError
        ? translate("Error: {error}", { error: lastError })
        : lastData
          ? translate("Showing {shown} of {total} issue reports across {libraries} libraries.", {
            shown: fmtNumber(lastData.items.length),
            total: fmtNumber(lastData.total),
            libraries: fmtNumber(lastData.quota.librariesUsed),
          })
          : "";

    const fragment = doc.createDocumentFragment();
    if (lastData) fragment.append(renderSummaryCards(lastData));
    fragment.append(renderToolbar(lastData));
    fragment.append(createEl(doc, "p", {
      id: "improvement-status-msg",
      className: "imp-status-line",
      role: "status",
      "aria-live": "polite",
      text: statusText,
    }));
    if (lastData) {
      fragment.append(renderIssuesTable(lastData));
      fragment.append(renderRecentJobs(lastData));
    }
    root.replaceChildren(fragment);
  }

  function renderDialog() {
    const dialog = dialogEl();
    if (!dialog) return;
    const fragment = doc.createDocumentFragment();
    const title = activeDetail?.data?.issue?.code || translate("Issue report details");
    const statusBadge = activeDetail?.data?.issue
      ? createEl(doc, "span", {
        className: issueBadgeClass(activeDetail.data.issue.status),
        text: issueStatusLabel(activeDetail.data.issue.status) + (activeDetail.data.issue.status === "reopened" ? " · " + reopenLabel(activeDetail.data.issue.reopenCause) : ""),
      })
      : null;

    fragment.append(createEl(doc, "div", { className: "imp-dialog-head" },
      createEl(doc, "div", { className: "imp-inline-row" },
        createEl(doc, "h2", { id: "improvement-detail-title", className: "mono", text: title }),
        statusBadge,
      ),
      createEl(doc, "button", {
        type: "button",
        className: "btn btn-sm btn-ghost",
        text: translate("Close"),
        onclick: closeDialog,
      }),
    ));

    if (detailLoading) {
      fragment.append(createEl(doc, "p", { className: "cell-sub", text: translate("Loading...") }));
      dialog.replaceChildren(fragment);
      return;
    }
    if (detailError) {
      fragment.append(createEl(doc, "p", { className: "error-msg", style: "text-align:left", text: detailError }));
      dialog.replaceChildren(fragment);
      return;
    }
    if (activeDetail?.withdrawn) {
      fragment.append(createEl(doc, "p", {
        role: "status",
        "aria-live": "polite",
        text: detailActionStatus || translate("This issue card has been withdrawn."),
      }));
      dialog.replaceChildren(fragment);
      return;
    }
    if (!activeDetail?.data) {
      dialog.replaceChildren(fragment);
      return;
    }

    const { library, issue } = activeDetail.data;
    const libLabel = libraryDisplayLabel(library.label, library.labelSource);

    const meta = createEl(doc, "dl", { className: "imp-dialog-meta" },
      createEl(doc, "div", null,
        createEl(doc, "dt", { text: translate("Issue ID") }),
        createEl(doc, "dd", { className: "mono", text: issue.id }),
      ),
      createEl(doc, "div", null,
        createEl(doc, "dt", { text: translate("Library") }),
        createEl(doc, "dd", null,
          createEl(doc, "div", { text: `${libLabel} (ed. ${library.edition})` }),
          createEl(doc, "div", { className: "cell-sub mono", text: library.libraryId }),
        ),
      ),
      createEl(doc, "div", null,
        createEl(doc, "dt", { text: translate("Component / Stage") }),
        createEl(doc, "dd", { className: "mono", text: `${issue.component} / ${issue.stage}` }),
      ),
      createEl(doc, "div", null,
        createEl(doc, "dt", { text: translate("Affected tasks") }),
        createEl(doc, "dd", { text: fmtNumber(issue.count) }),
      ),
      createEl(doc, "div", null,
        createEl(doc, "dt", { text: translate("First seen") }),
        createEl(doc, "dd", null,
          createEl(doc, "div", { text: fmtTime(issue.firstAt) }),
          createEl(doc, "div", { className: "cell-sub mono", text: issue.firstRunId }),
        ),
      ),
      createEl(doc, "div", null,
        createEl(doc, "dt", { text: translate("Last seen") }),
        createEl(doc, "dd", null,
          createEl(doc, "div", { text: fmtTime(issue.lastAt) }),
          createEl(doc, "div", { className: "cell-sub mono", text: issue.lastRunId }),
        ),
      ),
    );
    fragment.append(meta);

    const observationsList = createEl(doc, "ul");
    for (const sample of issue.samples || []) {
      observationsList.append(createEl(doc, "li", { text: sample }));
    }
    fragment.append(
      createEl(doc, "section", { className: "imp-dialog-section" },
        createEl(doc, "h3", { text: translate("Observations") }),
        observationsList,
      ),
      createEl(doc, "section", { className: "imp-dialog-section" },
        createEl(doc, "h3", { text: translate("Possible cause") }),
        createEl(doc, "p", { text: issue.analysis }),
      ),
      createEl(doc, "section", { className: "imp-dialog-section" },
        createEl(doc, "h3", { text: translate("Suggested check") }),
        createEl(doc, "p", { text: issue.check }),
      ),
    );

    if (issue.notes && issue.notes.length > 0) {
      const notesList = createEl(doc, "ul");
      for (const note of issue.notes) {
        notesList.append(createEl(doc, "li", {
          text: `${note.analysis} — ${translate("Suggested check")}: ${note.check}`,
        }));
      }
      fragment.append(createEl(doc, "section", { className: "imp-dialog-section" },
        createEl(doc, "h3", { text: translate("Other explanations to verify") }),
        notesList,
      ));
    }

    if (issue.resolution) {
      fragment.append(createEl(doc, "section", { className: "imp-dialog-section" },
        createEl(doc, "h3", { text: translate(issue.closureReason ? "Closed" : "Resolution") }),
        issue.closureReason ? null : createEl(doc, "p", { text: `${translate("Fix")}: ${issue.resolution.fix}` }),
        createEl(doc, "p", { text: `${translate(issue.closureReason ? "Reason" : "Verification")}: ${issue.closureReason ?? issue.resolution.verification}` }),
        ...["build", "snapshot"].filter(key => issue.resolution.verifiedScope?.[key]).map(key =>
          createEl(doc, "p", { className: "cell-sub", text:
            `${translate(key === "build" ? "Verified build" : "Verified snapshot")}: ${issue.resolution.verifiedScope[key]}` })),
        createEl(doc, "p", { className: "cell-sub", text: `${translate("Recorded")}: ${fmtTime(issue.resolution.at)}` }),
        issue.status === "reopened" && issue.reopenedAt
          ? createEl(doc, "p", { className: "cell-sub", text: `${translate("Reopened")}: ${fmtTime(issue.reopenedAt)}` })
          : null,
      ));
    }

    const manage = createEl(doc, "section", { className: "imp-manage" },
      createEl(doc, "h3", { text: translate("Manage issue") }),
    );
    if (library.actionTask) {
      manage.append(createEl(doc, "p", {
        className: "cell-sub",
        text: translate("Edition {edition} · Reference task {task}", {
          edition: fmtNumber(library.edition),
          task: library.actionTask.taskId.slice(0, 12),
        }),
      }));
      const form = createEl(doc, "form", { className: "imp-form", onsubmit: submitResolve },
        createEl(doc, "label", null,
          translate("Fix identifier"),
          createEl(doc, "input", {
            id: "improvement-resolve-fix",
            type: "text",
            maxlength: "128",
            required: "",
            placeholder: "PR-123",
            value: detailDraft.fix,
            disabled: detailBusy,
            oninput: (event) => { detailDraft.fix = event.target.value; },
          }),
        ),
        createEl(doc, "label", null,
          translate("Verification result"),
          createEl(doc, "textarea", {
            id: "improvement-resolve-verification",
            rows: "3",
            maxlength: "256",
            required: "",
            placeholder: translate("Describe how the fix was verified…"),
            value: detailDraft.verification,
            disabled: detailBusy,
            oninput: (event) => { detailDraft.verification = event.target.value; },
          }),
        ),
        createEl(doc, "div", { className: "imp-form-actions" },
          createEl(doc, "button", {
            id: "improvement-resolve-submit",
            type: "submit",
            className: "btn btn-sm btn-ghost",
            disabled: detailBusy,
            text: translate("Mark resolved"),
          }),
          createEl(doc, "button", {
            id: "improvement-withdraw-btn",
            type: "button",
            className: "btn btn-sm imp-btn-danger",
            disabled: detailBusy,
            text: translate("Withdraw issue"),
            onclick: submitWithdraw,
          }),
        ),
      );
      manage.append(form);
      if (["open", "reopened"].includes(issue.status)) {
        const title = translate("Close for insufficient evidence");
        manage.append(createEl(doc, "details", { className: "imp-dialog-section", open: Boolean(detailDraft.reason) },
          createEl(doc, "summary", { text: title }),
          createEl(doc, "form", { className: "imp-form", onsubmit: submitInsufficientEvidence },
            createEl(doc, "label", null, translate("Reason"),
              createEl(doc, "textarea", {
                id: "improvement-close-reason", rows: "3", maxlength: "256", required: "",
                value: detailDraft.reason, disabled: detailBusy,
                oninput: event => { detailDraft.reason = event.target.value; },
              }),
            ),
            createEl(doc, "div", { className: "imp-form-actions" },
              createEl(doc, "button", {
                id: "improvement-close-submit", type: "submit", className: "btn btn-sm btn-ghost",
                disabled: detailBusy, text: title,
              }),
            ),
          ),
        ));
      }
    } else {
      manage.append(createEl(doc, "p", {
        className: "cell-sub",
        text: unavailableReasonText(library.actionUnavailableReason),
      }));
    }

    if (detailActionStatus) {
      manage.append(createEl(doc, "p", {
        id: "improvement-action-status",
        className: "imp-status-line",
        style: "margin-top:0.5rem",
        role: "status",
        "aria-live": "polite",
        text: detailActionStatus,
      }));
    }

    fragment.append(manage);
    dialog.replaceChildren(fragment);
  }

  return {
    async show() {
      visible = true;
      await loadReports();
    },
    async refresh() {
      if (visible) await loadReports();
    },
    hide() {
      visible = false;
      listRequestSeq++;
      closeDialog();
    },
    onLanguageChange() {
      if (visible) render();
      if (dialogEl()?.open) renderDialog();
    },
    reset() {
      visible = false;
      listRequestSeq++;
      closeDialog();
      lastData = null;
      lastError = null;
      loading = false;
      recentJobsOpen = false;
      filters.library = "";
      filters.status = "all";
      filters.component = "all";
      filters.q = "";
      filters.sort = "default";
      filters.page = 1;
      const root = rootEl();
      if (root) root.replaceChildren();
    },
  };
}

let activeApp = null;

function ensureDefaultApp() {
  activeApp ??= createImprovementApp({ root: document });
  return activeApp;
}

const defaultExport = {
  async show() {
    await ensureDefaultApp().show();
  },
  async refresh() {
    if (activeApp) await activeApp.refresh();
  },
  hide() {
    if (activeApp) activeApp.hide();
  },
  onLanguageChange() {
    if (activeApp) activeApp.onLanguageChange();
  },
  reset() {
    if (activeApp) activeApp.reset();
  },
};

export default defaultExport;
