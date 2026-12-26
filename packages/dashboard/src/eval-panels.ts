/**
 * Pure browser-safe Skill Routing Comparison (`skill-comparison.svg`) and
 * Knowledge Base Scheme Comparison (`knowledge-comparison.svg`) interactive panels.
 * Strictly ZERO `node:*` imports.
 */
import type { KnowledgeComparisonDashboardView, SkillRoutingDashboardView } from "@aicr/plugin-sdk/browser";

export interface EvalRunSummary {
  readonly runId: string;
  readonly status: string;
  readonly repositoryId: string;
  readonly targetId: string;
}

export interface EvalPanelsContext {
  readonly t: (key: string) => string;
  readonly summarize: (key: string, data: Readonly<Record<string, string | number>>) => string;
  readonly getRecentRuns?: () => readonly EvalRunSummary[];
  readonly getAuditSummary?: () => readonly { readonly repositoryId: string; readonly revision: string; readonly coveredUnits: number; readonly totalUnits: number }[];
  readonly onOpenRun?: (runId: string) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  }
  node.append(...children);
  return node;
}

function formatPct(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  const pct = rate * 100;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

export function mountEvalPanels(
  skillRoot: HTMLElement | null,
  kbRoot: HTMLElement | null,
  ctx: EvalPanelsContext,
) {
  let latestSkill: SkillRoutingDashboardView | undefined;
  let latestKb: KnowledgeComparisonDashboardView | undefined;
  let activeSkillTab = "rollout";
  let activeKbTab = "compare";
  let selectedBaseline = "";
  let inspectedSchemeId = "";

  function renderSkillPanel() {
    if (!skillRoot) return;
    skillRoot.replaceChildren();
    if (!latestSkill) return;
    const s = latestSkill;

    const header = el("div", { class: "eval-panel-head" },
      el("div", { class: "eval-meta", "data-testid": "skill-routing-meta" },
        ctx.summarize("skills.header_meta", {
          window: s.windowLabel,
          version: s.configVersion,
          defPct: s.defaultRoutingPercent,
          effPct: s.effectiveRoutingPercent,
        }),
      ),
      el("span", { class: "pill pill-cyan", "data-testid": "skill-routing-badge" },
        s.routingEnabled
          ? `${ctx.t("skills.tab.rollout")} · ${s.configSource === "workspace" ? ctx.t("live.workspace") : "default"}`
          : "OFF",
      ),
    );

    const tabsBar = el("div", { class: "sub-tabs", role: "tablist", "data-testid": "skill-tabs" });
    for (const tabId of ["rollout", "selection", "full", "ablation", "suggestions"] as const) {
      const btn = el("button", {
        type: "button",
        role: "tab",
        "aria-selected": String(activeSkillTab === tabId),
        "data-skill-tab": tabId,
      }, ctx.t(`skills.tab.${tabId}`));
      btn.onclick = () => { activeSkillTab = tabId; renderSkillPanel(); };
      tabsBar.append(btn);
    }

    const actualRatio = s.totalReviews > 0 ? s.routingReviews / s.totalReviews : null;
    const kpiGrid = el("div", { class: "kpi-grid", "data-testid": "skill-kpi-grid" },
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("skills.kpi.reviews")),
        el("strong", { class: "kpi-value" }, s.totalReviews.toLocaleString()),
        el("span", { class: "kpi-sub" }, ctx.summarize("skills.kpi.unique_changes", { count: s.uniqueChanges })),
      ),
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("skills.kpi.routing_ratio")),
        el("strong", { class: "kpi-value accent-cyan", "data-testid": "skill-actual-ratio" }, formatPct(actualRatio)),
        el("span", { class: "kpi-sub" }, ctx.summarize("skills.kpi.routing_sub", {
          routing: s.routingReviews, total: s.totalReviews, target: s.effectiveRoutingPercent,
        })),
      ),
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("skills.kpi.audited")),
        el("strong", { class: "kpi-value accent-teal" }, `${s.auditedReviews} / ${s.totalReviews}`),
        el("span", { class: "kpi-sub" }, ctx.summarize("skills.kpi.valid_labels", { count: s.validLabels })),
      ),
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("skills.kpi.cost_delta")),
        el("strong", { class: "kpi-value accent-amber", "data-testid": "skill-cost-delta" },
          s.costDeltaStatus === "pending"
            ? ctx.t("skills.kpi.cost_pending")
            : s.costDeltaStatus === "exact" && s.costDeltaText
              ? s.costDeltaText
              : ctx.t("skills.kpi.cost_unknown"),
        ),
        el("span", { class: "kpi-sub" },
          s.costDeltaStatus === "pending" ? ctx.t("skills.kpi.cost_pending_sub") : "",
        ),
      ),
    );

    // 7-column pre-assigned scheme table
    const tableWrap = el("div", { class: "table-scroll" });
    const table = el("table", { class: "eval-table", "data-testid": "skill-scheme-table" },
      el("thead", {},
        el("tr", {},
          el("th", {}, ctx.t("skills.table.group")),
          el("th", {}, ctx.t("skills.table.retrieval_mode")),
          el("th", {}, ctx.t("skills.table.retrieval_model")),
          el("th", {}, ctx.t("skills.table.selector_model")),
          el("th", {}, ctx.t("skills.table.reviews")),
          el("th", {}, ctx.t("skills.table.audited")),
          el("th", {}, ctx.t("skills.table.recall_delta")),
        ),
      ),
      el("tbody", {},
        ...s.schemes.map((row) => el("tr", {},
          el("td", {}, row.label),
          el("td", {}, row.retrievalMode),
          el("td", {}, row.retrievalModel),
          el("td", {}, row.selectorModel),
          el("td", {}, String(row.reviews)),
          el("td", {}, String(row.audited)),
          el("td", { class: "accent-cyan" }, row.recallDeltaText),
        )),
      ),
    );
    tableWrap.append(table);

    const leftCard = el("div", { class: "sub-panel" },
      el("h3", {}, ctx.t("skills.table.title")),
      tableWrap,
    );
    if (s.srmDetected && s.srmPValue !== null) {
      leftCard.append(el("p", { class: "notice-amber", "data-testid": "skill-srm-banner" },
        ctx.summarize("skills.srm_warning", { p: s.srmPValue.toFixed(6) }),
      ));
    } else if (s.ciLower95 !== null && s.ciUpper95 !== null) {
      leftCard.append(el("p", { class: "notice-amber" },
        ctx.summarize("skills.ci_notice", { low: s.ciLower95, high: s.ciUpper95 }),
      ));
    }

    // Weighted miss-selection estimate panel (Horvitz-Thompson exact recomputation!)
    const wm = s.weightedMiss;
    const sameFactor = wm.sameSampleProb > 0 ? Math.round(1 / wm.sameSampleProb) : 10;
    const diffFactor = wm.diffSampleProb > 0 ? Math.round(1 / wm.diffSampleProb) : 1;
    const wMissed = wm.diffMissed * diffFactor + wm.sameMissed * sameFactor;
    const wTotal = wm.diffAudited * diffFactor + wm.sameAudited * sameFactor;
    const recomputedRate = wTotal > 0 ? wMissed / wTotal : wm.estimatedMissRate;
    const formulaText = wTotal > 0
      ? `(${wm.diffMissed} + ${wm.sameMissed} × ${sameFactor}) / (${wm.diffAudited} + ${wm.sameAudited} × ${sameFactor}) = ${formatPct(recomputedRate)}`
      : "—";

    const rightCard = el("div", { class: "sub-panel", "data-testid": "skill-weighted-miss-panel" },
      el("h3", {}, ctx.t("skills.miss.title")),
      el("p", { class: "muted" }, ctx.t("skills.miss.subtitle")),
      el("div", { class: "big-metric-row" },
        el("strong", { class: "big-metric accent-cyan", "data-testid": "skill-weighted-miss-rate" }, formatPct(recomputedRate)),
        el("span", { class: "pill pill-cyan" }, ctx.t("skills.miss.badge")),
      ),
      el("dl", { class: "kv-list" },
        el("dt", {}, ctx.t("skills.miss.diff_row")),
        el("dd", {}, `${wm.diffMissed} / ${wm.diffAudited}`),
        el("dt", {}, ctx.t("skills.miss.same_row").replaceAll("{{pct}}", String(Math.round(wm.sameSampleProb * 100)))),
        el("dd", {}, `${wm.sameMissed} / ${wm.sameAudited}`),
      ),
      el("p", { class: "formula-line", "data-testid": "skill-weighted-miss-formula" }, formulaText),
      el("p", { class: "muted" }, ctx.summarize("skills.miss.summary", {
        comparable: wm.comparableRuns, audited: wm.auditedRuns,
      })),
    );

    const split = el("div", { class: "eval-split" }, leftCard, rightCard);

    if (activeSkillTab === "selection") {
      const runsList = buildRunDrilldownList("skill-selection-runs");
      skillRoot.append(header, tabsBar, kpiGrid, el("div", { class: "eval-split" }, rightCard, runsList));
      return;
    }
    if (activeSkillTab === "full") {
      const fullCard = el("div", { class: "sub-panel", "data-testid": "skill-full-panel" },
        el("h3", {}, ctx.t("skills.tab.full")),
        el("dl", { class: "kv-list" },
          el("dt", {}, ctx.t("skills.kpi.reviews")),
          el("dd", {}, `${s.totalReviews} (${ctx.summarize("skills.kpi.unique_changes", { count: s.uniqueChanges })})`),
          el("dt", {}, ctx.t("skills.kpi.audited")),
          el("dd", {}, `${s.auditedReviews} / ${s.totalReviews} (${ctx.summarize("skills.kpi.valid_labels", { count: s.validLabels })})`),
          el("dt", {}, ctx.t("skills.kpi.cost_delta")),
          el("dd", {}, s.costDeltaStatus === "pending" ? ctx.t("skills.kpi.cost_pending") : (s.costDeltaText ?? ctx.t("skills.kpi.cost_unknown"))),
        ),
        buildRunDrilldownList("skill-full-runs"),
      );
      skillRoot.append(header, tabsBar, kpiGrid, fullCard);
      return;
    }
    if (activeSkillTab === "ablation") {
      const ablCard = el("div", { class: "sub-panel", "data-testid": "skill-ablation-panel" },
        el("h3", {}, ctx.t("skills.tab.ablation")),
        el("p", { class: "muted" }, ctx.t("skills.notice.no_auto_apply")),
        tableWrap,
      );
      skillRoot.append(header, tabsBar, ablCard);
      return;
    }
    if (activeSkillTab === "suggestions") {
      const sugCard = el("div", { class: "sub-panel", "data-testid": "skill-suggestions-tab-panel" },
        el("h3", {}, ctx.t("skills.tab.suggestions")),
        el("p", { class: "notice-amber" }, ctx.t("skills.notice.no_auto_apply")),
        el("p", { class: "muted" }, ctx.summarize("skills.miss.summary", {
          comparable: wm.comparableRuns, audited: wm.auditedRuns,
        })),
      );
      skillRoot.append(header, tabsBar, sugCard);
      return;
    }
    skillRoot.append(header, tabsBar, kpiGrid, split);
  }

  function buildRunDrilldownList(testId: string): HTMLElement {
    const runs = ctx.getRecentRuns?.() ?? [];
    const box = el("div", { class: "sub-panel", "data-testid": testId },
      el("h3", {}, ctx.t("kb.tab.runs")),
    );
    if (!runs.length) {
      box.append(el("p", { class: "muted" }, ctx.t("live.empty")));
      return box;
    }
    const ul = el("ul");
    for (const run of runs.slice(0, 10)) {
      const btn = el("button", { type: "button", class: "link-btn" },
        `${run.repositoryId} · ${run.targetId} · ${ctx.t(`live.${run.status}`)}`,
      );
      btn.onclick = () => ctx.onOpenRun?.(run.runId);
      ul.append(el("li", {}, btn));
    }
    box.append(ul);
    return box;
  }

  function renderKbPanel() {
    if (!kbRoot) return;
    kbRoot.replaceChildren();
    if (!latestKb) return;
    const kb = latestKb;
    const baselineId = selectedBaseline || kb.defaultBaselineId || kb.schemes[0]?.schemeId || "source_only";
    const benchSet = new Set(kb.benchmarkDefectIds);
    const totalBench = benchSet.size;
    const baselineScheme = kb.schemes.find((s) => s.schemeId === baselineId) ?? kb.schemes[0];
    const baseSet = new Set((baselineScheme?.detectedDefectIds ?? []).filter((id) => benchSet.has(id)));

    const computedRows = kb.schemes.map((scheme) => {
      const det = new Set(scheme.detectedDefectIds.filter((id) => benchSet.has(id)));
      const added = [...det].filter((id) => !baseSet.has(id)).sort();
      const lost = [...baseSet].filter((id) => !det.has(id)).sort();
      return {
        ...scheme,
        detectedCount: det.size,
        added,
        lost,
        net: added.length - lost.length,
      };
    });

    const combined = computedRows.find((r) => r.schemeId === kb.combinedSchemeId);
    const wikiRow = computedRows.find((r) => r.schemeId === "llm-wiki");
    const cgRow = computedRows.find((r) => r.schemeId === "codegraph");
    const sourceRow = computedRows.find((r) => r.schemeId === "source_only");
    const marginalAfterWiki = combined && wikiRow ? combined.detectedCount - wikiRow.detectedCount : 0;
    const marginalAfterCg = combined && cgRow ? combined.detectedCount - cgRow.detectedCount : 0;

    // Header + Baseline selector
    const baselineSelect = el("select", { "data-kb-baseline": "", "aria-label": ctx.t("kb.baseline_label") });
    for (const s of kb.schemes) {
      const opt = new Option(s.label, s.schemeId, false, s.schemeId === baselineId);
      baselineSelect.add(opt);
    }
    baselineSelect.onchange = () => {
      selectedBaseline = baselineSelect.value;
      renderKbPanel();
    };

    const header = el("div", { class: "eval-panel-head" },
      el("div", { class: "eval-meta" }, `${kb.purpose} / ${kb.sampleSetId} / ${kb.modelLabel} / ${kb.snapshotLabel}`),
      el("label", { class: "inline-control" }, `${ctx.t("kb.baseline_label")}: `, baselineSelect),
    );

    const tabsBar = el("div", { class: "sub-tabs", role: "tablist", "data-testid": "kb-tabs" });
    for (const tabId of ["instances", "runs", "compare", "jobs", "learning", "auto_opt"] as const) {
      const btn = el("button", {
        type: "button",
        role: "tab",
        "aria-selected": String(activeKbTab === tabId),
        "data-kb-tab": tabId,
      }, ctx.t(`kb.tab.${tabId}`));
      btn.onclick = () => { activeKbTab = tabId; renderKbPanel(); };
      tabsBar.append(btn);
    }

    const kpiGrid = el("div", { class: "kpi-grid", "data-testid": "kb-kpi-grid" },
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("kb.kpi.defects")),
        el("strong", { class: "kpi-value", "data-testid": "kb-total-defects" }, String(totalBench)),
        el("span", { class: "kpi-sub" }, ctx.t("kb.kpi.defects_sub")),
      ),
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("kb.kpi.combined")),
        el("strong", { class: "kpi-value accent-teal", "data-testid": "kb-combined-detected" }, `${combined?.detectedCount ?? 0} / ${totalBench}`),
        el("span", { class: "kpi-sub" }, ctx.summarize("kb.kpi.source_sub", { count: sourceRow?.detectedCount ?? 0 })),
      ),
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("kb.kpi.marginal_wiki")),
        el("strong", { class: "kpi-value accent-cyan", "data-testid": "kb-marginal-wiki" }, ctx.summarize("kb.kpi.net_gain", { count: marginalAfterWiki })),
        el("span", { class: "kpi-sub" }, `${combined?.detectedCount ?? 0} − ${wikiRow?.detectedCount ?? 0}`),
      ),
      el("div", { class: "kpi-card" },
        el("span", { class: "kpi-label" }, ctx.t("kb.kpi.marginal_cg")),
        el("strong", { class: "kpi-value accent-purple", "data-testid": "kb-marginal-cg" }, ctx.summarize("kb.kpi.net_gain", { count: marginalAfterCg })),
        el("span", { class: "kpi-sub" }, `${combined?.detectedCount ?? 0} − ${cgRow?.detectedCount ?? 0}`),
      ),
    );

    // Bar-chart comparison table + defect drill-down
    const barColors: Record<string, string> = {
      source_only: "#a5b8cf",
      "llm-wiki": "#7dd3fc",
      codegraph: "#c2b3ff",
      wiki_plus_codegraph: "#61e4bd",
    };
    const tbody = el("tbody");
    for (const row of computedRows) {
      const pct = totalBench > 0 ? Math.round((row.detectedCount / totalBench) * 100) : 0;
      const bar = el("div", { class: "bar-cell" },
        el("div", { class: "bar-track" },
          el("div", { class: "bar-fill", style: `width:${pct}%;background:${barColors[row.schemeId] ?? "#7dd3fc"}` }),
        ),
        el("span", { class: "bar-num", "data-kb-detected": row.schemeId }, String(row.detectedCount)),
      );
      const inspectBtn = el("button", { type: "button", class: "link-btn" }, ctx.t("kb.table.inspect"));
      inspectBtn.onclick = () => {
        inspectedSchemeId = inspectedSchemeId === row.schemeId ? "" : row.schemeId;
        renderKbPanel();
      };
      const netStr = row.net > 0 ? `+${row.net}` : String(row.net);
      tbody.append(el("tr", { "data-kb-row": row.schemeId },
        el("td", {}, row.label),
        el("td", {}, bar),
        el("td", { "data-kb-added": row.schemeId }, String(row.added.length)),
        el("td", { "data-kb-lost": row.schemeId }, String(row.lost.length)),
        el("td", { "data-kb-net": row.schemeId }, netStr),
        el("td", {}, inspectBtn),
      ));
    }

    const leftCard = el("div", { class: "sub-panel" },
      el("h3", {}, ctx.t("kb.table.title")),
      el("div", { class: "table-scroll" },
        el("table", { class: "eval-table", "data-testid": "kb-comparison-table" },
          el("thead", {},
            el("tr", {},
              el("th", {}, ctx.t("kb.table.source")),
              el("th", {}, ctx.t("kb.table.detected")),
              el("th", {}, ctx.t("kb.table.added")),
              el("th", {}, ctx.t("kb.table.lost")),
              el("th", {}, ctx.t("kb.table.net")),
              el("th", {}, ctx.t("kb.table.detail")),
            ),
          ),
          tbody,
        ),
      ),
    );
    if (inspectedSchemeId) {
      const target = computedRows.find((r) => r.schemeId === inspectedSchemeId);
      if (target) {
        leftCard.append(el("div", { class: "drilldown-box", "data-testid": "kb-defect-drilldown" },
          el("strong", {}, `${target.label} vs ${baselineScheme?.label ?? baselineId}`),
          el("p", {}, `+${target.added.length}: ${target.added.slice(0, 12).join(", ") || "—"}`),
          el("p", {}, `−${target.lost.length}: ${target.lost.slice(0, 12).join(", ") || "—"}`),
        ));
      }
    }

    // Right-hand Learning Impact card (or Auto-Opt / Instances when switched)
    const li = kb.learningImpact;
    const adoptPct = li.adoptionRate !== null ? Math.round(li.adoptionRate * 100) : 0;
    const rightCard = el("div", { class: "sub-panel", "data-testid": "kb-learning-panel" },
      el("h3", {}, ctx.t("kb.learning.title")),
      el("span", { class: "pill pill-teal", "data-testid": "kb-learning-status" }, ctx.t(`kb.learning.status.${li.status}`)),
      el("p", { class: "muted" }, ctx.t("kb.learning.subtitle")),
      el("div", { class: "big-metric-row" },
        el("strong", { class: "big-metric accent-teal", "data-testid": "kb-adoption-rate" }, formatPct(li.adoptionRate)),
        el("span", {}, ctx.summarize("kb.learning.opps", { adopted: li.adoptedCorrectlyCount, total: li.uniqueOpportunities })),
      ),
      el("div", { class: "bar-track" },
        el("div", { class: "bar-fill", style: `width:${adoptPct}%;background:#61e4bd` }),
      ),
      el("dl", { class: "kv-list" },
        el("dt", {}, ctx.t("kb.learning.paired")),
        el("dd", { "data-testid": "kb-paired-added-lost" }, `${li.pairedAddedDefects} / ${li.pairedLostDefects}`),
        el("dt", {}, ctx.t("kb.learning.net")),
        el("dd", { class: "accent-teal", "data-testid": "kb-paired-net" },
          li.pairedNetDefectDelta > 0 ? `+${li.pairedNetDefectDelta}` : String(li.pairedNetDefectDelta),
        ),
      ),
    );

    if (activeKbTab === "auto_opt") {
      const optCard = el("div", { class: "sub-panel", "data-testid": "kb-auto-opt-panel" },
        el("h3", {}, ctx.t("kb.auto_opt.title")),
        kb.strategyPolicy
          ? el("div", {},
              el("p", {}, `v${kb.strategyPolicy.policyVersion} · ${kb.strategyPolicy.status} · topK=${kb.strategyPolicy.topK} · rrfK=${kb.strategyPolicy.rrfK} · packing=${kb.strategyPolicy.packing}${kb.strategyPolicy.canaryPercent ? ` · canary=${kb.strategyPolicy.canaryPercent}%` : ""}`),
              el("ul", {},
                ...kb.strategyPolicy.decisions.map((d) => el("li", {}, `v${d.policyVersion} · ${d.reason} · ${new Date(d.decidedAt).toISOString()}`)),
              ),
            )
          : el("p", { class: "muted" }, ctx.t("kb.auto_opt.empty")),
      );
      kbRoot.append(header, tabsBar, optCard);
      return;
    }

    if (activeKbTab === "instances") {
      const instCard = el("div", { class: "sub-panel", "data-testid": "kb-instances-panel" },
        el("h3", {}, ctx.t("kb.tab.instances")),
        el("ul", {},
          ...kb.instances.map((inst) => el("li", {}, `${inst.backendId} · v${inst.version} · ${inst.status}${inst.snapshotId ? ` · ${inst.snapshotId}` : ""}`)),
        ),
      );
      kbRoot.append(header, tabsBar, instCard);
      return;
    }

    if (activeKbTab === "runs") {
      kbRoot.append(header, tabsBar, buildRunDrilldownList("kb-runs-panel"));
      return;
    }

    if (activeKbTab === "jobs") {
      const audits = ctx.getAuditSummary?.() ?? [];
      const jobsCard = el("div", { class: "sub-panel", "data-testid": "kb-jobs-panel" },
        el("h3", {}, ctx.t("kb.tab.jobs")),
        audits.length
          ? el("ul", {},
              ...audits.map((a) => el("li", {}, `${a.repositoryId} @ ${a.revision.slice(0, 12)} · ${a.coveredUnits}/${a.totalUnits}`)),
            )
          : el("p", { class: "muted" }, ctx.t("evaluation.no_samples")),
      );
      kbRoot.append(header, tabsBar, jobsCard);
      return;
    }

    if (activeKbTab === "learning") {
      kbRoot.append(header, tabsBar, kpiGrid, rightCard);
      return;
    }

    const split = el("div", { class: "eval-split" }, leftCard, rightCard);
    kbRoot.append(header, tabsBar, kpiGrid, split);
  }

  return {
    update(skill?: SkillRoutingDashboardView, kb?: KnowledgeComparisonDashboardView) {
      latestSkill = skill;
      latestKb = kb;
      renderSkillPanel();
      renderKbPanel();
    },
    rerender() {
      renderSkillPanel();
      renderKbPanel();
    },
    clear() {
      latestSkill = undefined;
      latestKb = undefined;
      skillRoot?.replaceChildren();
      kbRoot?.replaceChildren();
    },
  };
}
