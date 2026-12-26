/** Layout shared by the authenticated views. Preserve native keyboard and touch scrolling. */
export const ADMIN_CSS = `
  :root { color-scheme: dark; scroll-padding-top: 86px; }
  @media (pointer:fine) and (forced-colors:none) {
    html { overflow-y: scroll; }
    #review-events, #review-runs, .code-preview { scrollbar-gutter: stable; }
    * { scrollbar-color: #617d9d #111d31; scrollbar-width: thin; }
    :is(:hover,:focus-within) { scrollbar-color: #8cb6d8 #111d31; }
    @supports not (scrollbar-color: auto) {
      ::-webkit-scrollbar { height: 10px; width: 10px; }
      ::-webkit-scrollbar-track { background: #111d31; }
      ::-webkit-scrollbar-thumb { border: 2px solid #111d31; border-radius: 8px; background: #617d9d; }
      ::-webkit-scrollbar-thumb:hover { background: #8cb6d8; }
    }
  }
  button:not(:disabled):hover, a:hover { color: #b7e6ff; border-color: #548eb6; }
  button:focus-visible, input:focus-visible, select:focus-visible { outline-offset: -2px; }
  #nav-toggle, .group-label { display: none; }
  .tab-group { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; min-width: 0; }
  .tab-group + .tab-group { padding-inline-start: 6px; border-inline-start: 1px solid #39506a; }
  .main-tab-btn { font-size: .85rem; padding: 6px 8px; }
  .tab-nav { gap: 6px; padding: 6px 12px; }
  .tab-panel.active { grid-template-columns: minmax(0,1fr); }
  .inventory-list { display:grid; gap:6px; }
  .inventory-list .plugin-card { display:grid; align-items:center; gap:12px; grid-template-columns:minmax(0,1.2fr) 170px minmax(0,1.5fr) auto; padding:8px 12px; }
  .inventory-list .plugin-card h3 { margin:0; }
  .plugin-card > div, .plugin-card h3 { min-width:0; }
  .plugin-card h3 button { text-align:left; padding:0; }
  .inventory-tags, .plugin-card > div:last-child { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
  .inventory-summary { overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; margin:0; }
  .inventory-controls > input { flex:1 1 210px; min-width:0; }
  [data-plugin-details] { padding:12px; border:1px solid #3d718e; background:#0b1220; border-radius:8px; overflow-wrap:anywhere; }
  .sub-tabs button[aria-pressed=true] { color:#7dd3fc; background:#14344a; border-color:#7dd3fc; }
  #live .review-heading h2, #review-list h3 { margin:0; }
  #live { --row-pad: 4px; --row-size:.82rem; }
  #live.comfort { --row-pad:9px; --row-size:.96rem; }
  #live .review-heading { margin-bottom:6px; }
  #live #review-status:empty { margin:0; }
  #live button, #live select, #live input { font-size:.83rem; }
  #live .run-view { display:grid; gap:10px; grid-template-columns:minmax(180px, 22%) minmax(0, 1fr); }
  #live .run-view > * { min-width:0; }
  #review-list { min-height:120px; }
  #review-list h3 { font-size:.95rem; }
  #live:not(.has-run) #review-main, #live.runs-hidden #review-list { display:none; }
  #live:not(.has-run) .run-view, #live.runs-hidden .run-view { grid-template-columns:minmax(0,1fr); }
  #live #review-runs { max-height:calc(100dvh - 280px); overflow:auto; gap:4px; }
  #live #review-runs button { padding:7px 9px; display:grid; gap:3px; }
  #review-runs .run-label, #review-runs .run-label strong { display:block; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  #review-runs button[aria-pressed=true] { border-inline-start:3px solid #7dd3fc; }
  .run-header { align-items:start; gap:8px; padding:6px 10px; margin:0; }
  .run-header > div:first-child { min-width:0; flex:1; }
  #review-header-title { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  #review-progress { font-size:.81rem; margin:2px 0; }
  #review-header details { font-size:.78rem; }
  #review-header summary { padding:0; }
  #review-tabs { gap:4px; margin:6px 0; padding-bottom:4px; }
  #review-tabs button { padding:4px 8px; }
  #live .review-columns { gap:8px; grid-template-columns:minmax(165px, .9fr) minmax(0, 2.8fr); }
  #live .review-columns section { min-width:0; overflow-wrap:anywhere; padding:9px; }
  #live .review-columns:not([data-mobile-step=body]) [data-pane=body] { display:none; }
  #live .review-columns[data-mobile-step=body] { grid-template-columns:minmax(0,1.3fr) minmax(0,1fr); }
  #live .review-columns[data-mobile-step=body] [data-pane=tasks] { display:none; }
  #live .review-columns h3 { font-size:.92rem; }
  #live #review-events { display:block; max-height:max(320px, calc(100dvh - 444px)); overflow:auto; margin:4px 0 0; }
  #live #review-events button { display:grid; grid-template-columns:4ch 8ch minmax(0,1fr) minmax(0,1.35fr);
    align-items:center; gap:8px; border:1px solid transparent; border-block-end-color:#20324b; border-radius:0;
    font-size:var(--row-size); padding:var(--row-pad) 5px; font-variant-numeric:tabular-nums; }
  #live #review-events button[aria-pressed=true], #live #review-events button:hover { background:#14344a; border-color:#39769b; }
  #review-events span { min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  #review-events time, #review-events span:first-child { color:#a5b8cf; font-family:ui-monospace,monospace; font-size:.94em; }
  #review-events [data-error=true] span:last-child { color:#fecaca; }
  .event-controls { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
  #event-search { min-width:0; flex:1 1 110px; }
  #review-detail .panel-bar { margin-bottom:6px; }
  #review-input label { display:grid; gap:4px; min-width:0; }
  #review-input :is(fieldset,select,input,textarea) { min-width:0; width:100%; }
  #review-input :is(label,legend) { font-size:.82rem; }
  #review-detail [data-pane=body] { max-height:max(370px, calc(100dvh - 340px)); overflow:auto; }
  #review-body { max-height:none; overflow:visible; }
  #review-detail .kv-list { grid-template-columns:minmax(0,auto) minmax(0,1fr); }
  #live .review-heading > div { display:flex; gap:4px; }
  @media(min-width:861px) {
    #review-detail[data-mobile-step=body] [data-pane=body] .panel-bar { position:sticky; top:-9px; z-index:1; background:#101a2b; padding-block:6px; }
  }
  .stats-group, [data-models-root] { display:grid; gap:10px; min-width:0; }
  [data-models-root] { grid-template-columns:minmax(0,1fr); }
  #tab-overview .kpi-card, #budget .kpi-card { padding:10px; }
  [data-config-controls] .sub-tabs button { border-color:#334a66; }
  [data-config-effective] td button { display:block; margin-top:4px; padding:1px 6px; font-size:.76rem; }
  [data-config-effective] td:nth-child(1) { max-width:38vw; white-space:normal; }
  [data-config-effective] .code-preview { max-height:none; overflow:visible; }
  [data-config-effective] .table-scroll { overflow-y:visible; }
  .config-fields [aria-invalid=true] { border-color:#f87171; }
  .stack-label, .inline-form > *, .sub-panel { min-width:0; }
  [data-models-root] td { min-width:7rem; }
  [data-models-root] td:first-child { min-width:10rem; }
  [data-models-root] td:has(details[open]) { min-width:15rem; }
  .sub-panel > h3 { overflow-wrap:anywhere; }
  .table-scroll summary { max-width:100%; white-space:normal; overflow-wrap:anywhere; }
  .panel-card :is(h3, h4, code, strong), .kpi-card, .sub-panel { overflow-wrap:anywhere; }
  .table-scroll td .pill { max-width:100%; }
  #templates [data-testid=template-preview-box] { margin-bottom:12px; }
  #templates [data-template-preview] { min-height:34px; }
  [data-config-draft], [data-config-controls], [data-config-history], #effective-details { scroll-margin-top:12px; }
  @media(max-width:1100px) {
    .inventory-list .plugin-card { grid-template-columns:minmax(0,1fr) auto; }
  }
  @media(max-width:860px) {
    :root { scroll-padding-top:10px; }
    header.topbar { padding:6px 10px; gap:5px; }
    .topbar-brand { width:100%; justify-content:space-between; }
    .topbar-brand h1 { font-size:.94rem; }
    .topbar-brand .pill, .topbar-controls [data-testid=current-user] { display:none; }
    header:has(+ #nav-toggle[aria-expanded=true]) :is(.topbar-brand .pill,[data-testid=current-user]) {
      display:block; white-space:normal; overflow-wrap:anywhere; grid-row:2; grid-column:1/-1;
    }
    .topbar-controls { display:grid; width:100%; gap:5px; grid-template-columns:minmax(0,1fr) auto auto auto; }
    .topbar-controls :is(button,select,.lang-switch) { font-size:.81rem; }
    .topbar-controls button, #global-workspace-select { padding:6px; }
    #global-workspace-select { max-width:100%; width:100%; }
    .topbar-controls .inline-control span { position:absolute; clip-path:inset(50%); width:1px; overflow:hidden; }
    #nav-toggle { display:flex; align-items:center; justify-content:space-between; font-size:.91rem; gap:8px; width:100%; padding:8px 14px; border:none; background:#14253d; color:#b7e6ff; }
    #nav-toggle strong { text-overflow:ellipsis; overflow:hidden; }
    .tab-nav { display:none; }
    #nav-toggle[aria-expanded=true] + .tab-nav { display:grid; gap:8px; grid-template-columns:minmax(0,1fr); }
    .tab-group + .tab-group { border:0; padding:0; }
    .group-label { display:block; width:100%; color:#8cb6d8; font-size:.8rem; }
    .tab-group { gap:4px; }
    .main-tab-btn { color:#dfebfa; background:#18243b; }
    #live { padding:9px; }
    #live .review-heading h2 { font-size:.96rem; }
    #live button, #live select { font-size:.79rem; padding:5px 7px; }
    #live.has-run #review-list { display:none; }
    #live .run-view, #live .review-columns, #live .review-columns[data-mobile-step=body] { grid-template-columns:minmax(0,1fr); }
    #live #review-runs { max-height:none; overflow:visible; }
    #live .run-header { padding:6px; font-size:.86rem; }
    #review-tabs button { font-size:.78rem; padding:4px; }
    #live #review-events button { grid-template-columns:3ch 7ch minmax(0,.7fr) minmax(0,1.7fr); font-size:.76rem; gap:4px; }
    #live #review-events time { font-size:.84em; }
    #live .review-columns[data-mobile-step=tasks] [data-pane=tasks] { display:block; }
    #live #review-detail [data-pane=body] { max-height:none; overflow:visible; }
    #live #review-events { max-height:max(320px, calc(100dvh - 480px)); }
    #live #review-events li button { min-height:34px; }
    #tab-config .panel-card { padding:8px; }
    #tab-config .inline-control { display:grid; grid-template-columns:minmax(0,1fr); width:100%; }
    #tab-config .config-fields .inline-form { flex-wrap:wrap; }
    #tab-config .config-fields button { overflow:hidden; text-overflow:ellipsis; }
    #tab-config .stack-label { overflow-wrap:anywhere; }
    #tab-config .config-advanced, #tab-config .code-preview { max-height:none; }
    .field-grid { grid-template-columns:minmax(0,1fr); }
    .kpi-grid { grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; }
    .kpi-value { font-size:1.05rem; }
    .kpi-grid .sub-panel { padding:8px; }
    .kpi-grid .kpi-label { font-size:.79rem; }
    .table-scroll:has(table.responsive) { overflow:visible; }
    .table-scroll table.responsive { display:block; min-width:0; max-width:100%; }
    table.responsive thead { position:absolute; clip-path:inset(50%); width:1px; height:1px; overflow:hidden; }
    table.responsive tbody { display:grid; gap:8px; grid-template-columns:minmax(0,1fr); }
    table.responsive tr { display:grid; background:#0b1626; border:1px solid #293c55; border-radius:7px; padding:6px 8px; grid-template-columns:minmax(0,1fr); }
    .table-scroll table.responsive tr td { display:grid; grid-template-columns:minmax(0,34%) minmax(0,1fr); column-gap:6px; align-items:start;
      min-width:0; max-width:100%; border:none; white-space:normal; padding:4px 0; }
    table.responsive td::before { content:attr(data-heading); grid-row:1 / span 4; color:#a5b8cf; font-size:.79rem; overflow-wrap:anywhere; }
    .table-scroll table.responsive tr td > * { min-width:0; max-width:100%; }
    table.responsive td .pill, table.responsive td button { white-space:normal; overflow-wrap:anywhere; }
    .table-scroll table.responsive td :is(code, details, span) { overflow-wrap:anywhere; }
    [data-testid=templates-table].responsive tr { grid-template-columns:minmax(0,1fr) auto; }
    [data-testid=templates-table].responsive tr td:nth-child(-n+4) { display:block; grid-column:1; }
    [data-testid=templates-table].responsive tr td:nth-child(2) { font-weight:bold; grid-row:1; }
    [data-testid=templates-table].responsive tr td:last-child { display:block; grid-area:1 / 2 / 3 / 3; }
    [data-testid=templates-table].responsive tr td::before { display:none; }
    .table-scroll [data-testid=config-inheritance-table].responsive tr td:first-child { display:block; }
    .table-scroll [data-testid=config-inheritance-table].responsive tr td:first-child::before { display:none; }
    .inventory-controls > select { flex:1 1 120px; }
    .inventory-list .plugin-card { grid-template-columns:minmax(0,1fr); gap:4px; }
    .inventory-output .table-scroll table { min-width:0; }
    .inventory-output thead { position:absolute; clip-path:inset(50%); }
    .inventory-output :is(table, tbody, tr, td) { display:block; white-space:normal; }
    .inventory-output tr { padding:8px; margin-block:6px; background:#101a2b; border-radius:8px; }
    .inventory-output td { display:inline-block; max-width:100%; border:none; padding:4px; }
    .inventory-output button { white-space:normal; overflow-wrap:anywhere; }
  }
`;
