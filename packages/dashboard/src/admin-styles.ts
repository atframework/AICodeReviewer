/** Layout shared by the authenticated views. Preserve native keyboard and touch scrolling. */
export const ADMIN_CSS = `
  [data-projects-root] { display:grid; gap:14px; grid-template-columns:minmax(0,1fr); font-variant-numeric:tabular-nums; }
  [data-projects-root] details { margin-top:.45rem; }
  [data-projects-root] summary { color:#99d8fb; cursor:pointer; padding-block:3px; }
  [data-projects-root] td { padding:12px 10px; line-height:1.5; }
  [data-projects-root] td:first-child { width:23%; }
  [data-projects-root] td:has(details[open]) { min-width:min(19rem,65vw); }
  .project-controls, .project-levels { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
  .project-controls :is(input,select) { width:auto; min-width:0; max-width:100%; }
  .project-controls input { flex:1 1 16rem; }
  .project-controls.muted { gap:8px 22px; }
  .project-pair { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:baseline; column-gap:10px; padding-block:2px; }
  .project-pair span { color:#a4b9d3; font-size:.83rem; }
  .project-pair strong { overflow-wrap:anywhere; color:#edf4fc; }
  .project-trend, .project-space { display:flex; align-items:flex-end; height:24px; gap:2px; width:clamp(76px,8vw,160px); margin:6px 0; }
  .project-trend span { background:#6cccf4; border-radius:2px; flex:1; }
  .project-space { height:7px; border-radius:2px; overflow:hidden; background:#253952; }
  .project-space span { background:hsl(calc(198 + var(--i) * 47) 65% 65%); height:100%; }
  @media(max-width:860px) {
    [data-projects-root] td:first-child { width:auto; }
    [data-projects-root] td:has(details[open]) { min-width:0; }
    .project-controls input { flex-basis:100%; }
  }
  .event-filters, .event-levels, .event-pager { display:flex; flex-wrap:wrap; gap:6px; align-items:center; }
  .event-filters > select { width:auto; max-width:100%; }
  .event-filters > input { width:8.5rem; }
  .event-pager { justify-content:flex-end; font-size:.85rem; margin:.55rem 0; }
  .event-verdict { display:flex; flex-wrap:wrap; align-items:center; gap:5px; min-width:9rem; }
  .event-verdict small { flex-basis:100%; }
  .event-verdict button.pill { padding:5px 10px; font-weight:700; }
  .event-verdict button:hover { text-decoration:underline; }
  .event-report { width:min(50rem,94vw); max-height:85vh; border:1px solid #426486; background:#0e1a2e;
    color:#e2e8f0; border-radius:14px; padding:1.25rem; overflow-wrap:anywhere; }
  .event-report::backdrop { background:rgb(4 10 20 / 76%); }
  .event-report article { border-top:1px solid #2e435e; padding:.9rem 0; }
  .event-report article code { display:block; margin:.6rem 0; color:#93c5fd; }
  .event-report p { white-space:pre-wrap; line-height:1.55; }
  .event-report a { color:#7dd3fc; }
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
  .hook-chain { display:grid; gap:8px; grid-template-columns:minmax(0,1fr); overflow-wrap:anywhere; }
  .review-diagram { min-width:0; margin-block:1rem; overflow-wrap:anywhere; }
  .review-diagram:empty, .diagram-detail:empty { display:none; }
  .review-diagram :is(input,textarea,select,button), [data-testid=diagram-review] > * { max-width:100%; }
  .review-diagram button { white-space:normal; }
  .diagram-viewport { max-width:100%; max-height:min(64vh,680px); overflow:auto; overscroll-behavior:contain;
    cursor:grab; border:1px solid #425a75; border-radius:10px; margin-block:10px; background:#091221; }
  .diagram-viewport:active { cursor:grabbing; }
  .diagram-viewport svg { display:block; margin:auto; user-select:none; }
  .diagram-viewport text { fill:#e1edfa; font:14px system-ui,sans-serif; }
  .diagram-viewport .diagram-caption { font-weight:700; fill:#93d8fe; }
  .diagram-viewport .diagram-bg { fill:#0e1b2e; stroke:#334a66; }
  .diagram-viewport path { fill:none; stroke:#96bddd; stroke-width:2; }
  .diagram-viewport .diagram-life { stroke:#57718e; stroke-dasharray:5 6; }
  .diagram-viewport [role=button] { cursor:pointer; }
  .diagram-viewport [role=button] rect { fill:#172d45; stroke:#537596; }
  .diagram-viewport [data-risk=true] :is(rect,path) { stroke:#ffae68; stroke-width:3; }
  .diagram-viewport [data-risk=true] rect { fill:#452a20; }
  .diagram-viewport [role=button]:is([aria-pressed=true],:hover,:focus-visible) rect { stroke:#88e8ff; stroke-width:3; }
  .diagram-viewport [role=button]:focus-visible { outline:2px solid #fff; outline-offset:3px; }
  .diagram-detail { padding:8px 12px; border-inline-start:3px solid #68c9f5; background:#13243b; }
  .diagram-detail button { margin-inline-start:8px; }
  [data-testid=diagram-channel] img { display:block; max-width:100%; height:auto; }
  [data-testid=diagram-source] mark { background:#ffda98; color:#192337; }
  [data-testid=diagram-feedback] :is(p,h4) { overflow-wrap:anywhere; }
  .hook-filters { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(138px,100%),1fr)); gap:8px; }
  .hook-filters label { display:grid; gap:4px; min-width:0; color:#a5b8cf; font-size:.81rem; }
  .hook-filters :is(select,input) { width:100%; min-width:0; }
  .hook-tree { margin-top:14px; font-size:.88rem; }
  .hook-target { border-inline-start:2px solid #385875; padding:2px 0 2px 12px; margin:12px 0; }
  .hook-target h4 { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
  .hook-target > details { padding:5px 8px; border-top:1px solid #293c55; }
  .hook-target > details[open] { background:#0b1628; }
  .hook-target summary:focus-visible { outline:2px solid #7dd3fc; outline-offset:2px; }
  .hook-state, .hook-alert { margin-inline-start:12px; }
  .hook-alert, [data-warning=true] > summary :is(.hook-state,strong) { color:#ffd187; }
  .hook-step > summary { display:grid; align-items:center; gap:8px; padding:6px 3px;
    grid-template-columns:minmax(0,.8fr) minmax(0,2fr) minmax(0,2fr) minmax(0,1fr) minmax(0,1.1fr); }
  .hook-step > summary:hover { background:#14253d; }
  .hook-step > summary > span:nth-of-type(3) { text-align:end; font-variant-numeric:tabular-nums; }
  .hook-step meter { width:100%; min-width:0; height:14px; }
  .hook-step meter::-webkit-meter-optimum-value { background:#67c9ef; }
  .hook-step[data-warning=true] meter::-webkit-meter-optimum-value { background:#efb45c; }
  .hook-step > div { padding-inline-start:8px; border-inline-start:2px solid #3d718e; }
  @media(max-width:860px) {
    .hook-target { padding-inline-start:5px; }
    .hook-step > summary { grid-template-columns:1fr 1.4fr 1fr; font-size:.8rem; }
    .hook-step meter { grid-column:1/3; grid-row:2; }
    .hook-step strong { grid-row:1; grid-column:3; }
  }
  #live .review-columns { gap:8px; grid-template-columns:minmax(165px, .9fr) minmax(0, 2.8fr); }
  #live .review-columns section { min-width:0; overflow-wrap:anywhere; padding:9px; }
  #live .review-columns:not([data-mobile-step=body]) [data-pane=body] { display:none; }
  #live .review-columns[data-mobile-step=body] { grid-template-columns:minmax(0,1.3fr) minmax(0,1fr); }
  #live .review-columns[data-mobile-step=body] [data-pane=tasks] { display:none; }
  #live .review-columns h3 { font-size:.92rem; }
  #live #review-events { display:block; max-height:max(320px, calc(100dvh - 444px)); overflow:auto; margin:4px 0 0; }
  #live #review-events button { display:grid; grid-template-columns:5ch 8ch minmax(0,1fr) minmax(0,1.8fr) auto;
    width:100%; text-align:left; align-items:center; gap:2px 8px; border:1px solid transparent; border-block-end-color:#20324b; border-radius:0;
    font-size:var(--row-size); padding:var(--row-pad) 5px; font-variant-numeric:tabular-nums; }
  #live #review-events button[aria-pressed=true], #live #review-events button:hover { background:#14344a; border-color:#39769b; }
  #review-events span { min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  #live .timed-node { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:3px 8px; align-items:baseline; overflow-wrap:anywhere; }
  #live .node-elapsed { color:#a6e4fc; font-variant-numeric:tabular-nums; white-space:nowrap; font-size:.9em; }
  #live .node-dependencies { grid-column:1 / -1; color:#acbfd5; }
  #review-events .live-title { white-space:normal; overflow-wrap:anywhere; }
  #review-events time, #review-events .live-seq { color:#a5b8cf; font-family:ui-monospace,monospace; font-size:.94em; }
  #review-events .live-meta { grid-column:3 / -1; color:#b4c8df; font-size:.94em; white-space:normal; overflow-wrap:anywhere; }
  #review-events .live-state { font-size:.93em; color:#b9cddd; }
  #review-events [data-state=completed] .live-state { color:#78dfb6; }
  #review-events [data-state=running] .live-state { color:#7dd3fc; }
  #review-events :is([data-state=warning],[data-state=missing],[data-state=retrying]) .live-state { color:#fcd58a; }
  #review-events [data-error=true] { box-shadow: inset 2px 0 #fb7185; }
  #review-events [data-error=true] .live-state { color:#fda4af; }
  #review-events details { padding:2px 5px; }
  #review-detail .panel-bar :is(div,select), #review-events li { min-width:0; max-width:100%; }
  #review-detail .panel-bar select { max-width:min(100%, 15em); }
  .live-inspector { display:grid; gap:6px; font-size:.86rem; margin-block:.7rem; }
  .live-context { display:flex; flex-wrap:wrap; align-items:center; gap:5px 10px; margin-block:6px;
    background:#111f32; padding:7px; border-radius:8px; font-size:.8rem; font-variant-numeric:tabular-nums; }
  .live-context meter { flex:1 1 62px; min-width:0; max-width:170px; height:14px; }
  .live-context small, .live-context dl { margin:0; width:100%; font-size:.79rem; }
  #review-context button { white-space:normal; overflow-wrap:anywhere; padding:3px 7px; max-width:100%; }
  .event-controls { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
  #event-search { min-width:0; flex:1 1 110px; }
  #review-detail .panel-bar { margin-bottom:6px; }
  #review-input-open { margin-top:12px; width:100%; white-space:normal; }
  #review-input-modal { width:min(620px, 94vw); max-height:90dvh; overflow:auto; padding:clamp(12px,3vw,22px); color:#e2ecfc;
    border:1px solid #3f658a; border-radius:14px; background:#101c30; box-shadow:0 20px 58px #0008; }
  #review-input-modal::backdrop { background:#020819a8; }
  #review-input-modal[open], #review-manual-skill { display:grid; gap:14px; }
  #review-input-modal .panel-bar { margin:0; }
  #review-input label { display:grid; gap:5px; min-width:0; }
  #review-input :is(fieldset,select,input,textarea) { min-width:0; width:100%; }
  #review-input :is(label,legend) { font-size:.82rem; }
  #review-manual-skill { border:0; border-block-start:1px solid #293f5f; padding:8px 0 0; margin:0; }
  #review-manual-skill legend { padding-right:10px; color:#94dafa; }
  #review-input p:empty { display:none; }
  #review-input-modal button[type=submit] { justify-self:end; min-width:7em; padding-block:8px; }
  #review-skill-selected { margin-block:6px; font-size:.8rem; max-height:14vh; overflow:auto; }
  #review-skill-selected button { max-width:100%; white-space:normal; overflow-wrap:anywhere; padding:2px 7px; color:#9addff; }
  #review-skill-list { border:1px solid #2e4566; border-radius:9px; background:#091323; overflow:auto; max-height:30dvh; }
  #review-skill-list label { align-items:center; cursor:pointer; padding:9px 10px; grid-template-columns:auto minmax(0,1fr) auto; gap:4px 10px; }
  #review-skill-list label + label { border-top:1px solid #20324b; }
  #review-skill-list label:hover, #review-skill-list label:has(input:checked) { background:#14344a; }
  #review-skill-list input { width:16px; height:16px; accent-color:#7dd3fc; }
  #review-skill-list small { grid-column:2 / -1; font-size:.78rem; }
  #review-skill-list code { color:#a8c2d9; font-size:.76rem; }
  #review-skill-list > span { display:block; padding:10px; }
  #review-skill-picker, #review-skill-list { min-width:0; overflow-wrap:anywhere; }
  #review-detail [data-pane=body] { max-height:max(370px, calc(100dvh - 340px)); overflow:auto; }
  #review-body { max-height:none; overflow:visible; }
  #review-detail .kv-list { grid-template-columns:minmax(0,auto) minmax(0,1fr); }
  #live .review-heading > div { display:flex; gap:4px; }
  @media(min-width:861px) {
    #review-detail[data-mobile-step=body] [data-pane=body] .panel-bar { position:sticky; top:-9px; z-index:1; background:#101a2b; padding-block:6px; }
  }
  .stats-group, [data-models-root] { display:grid; gap:10px; min-width:0; }
  [data-issues] { grid-template-columns:minmax(0,1fr); overflow-wrap:anywhere; }
  [data-issues] :is(p, .inline-form) { margin:6px 0; }
  [data-issues] details { margin-top:6px; }
  [data-issues] .panel-bar strong { min-width:0; overflow-wrap:anywhere; flex:1; }
  [data-issues] [hidden] { display:none; }
  [data-issues] :is(textarea, select, input) { min-width:0; max-width:100%; }
  [data-issues] input[type=checkbox] { width:18px; height:18px; flex:none; }
  [data-issues] textarea { resize:vertical; width:100%; }
  [data-issues] summary { cursor:pointer; color:#9edbff; }
  [data-issues] .issue-next { color:#c4def1; font-size:.88rem; }
  [data-issues] .issue-batch:not([hidden]) { display:flex; align-items:center; flex-wrap:wrap; gap:8px; background:#192d42; border:1px solid #406380; padding:10px; border-radius:8px; }
  [data-issues] .issue-batch textarea { flex:1 1 200px; }
  [data-issues] [aria-busy=true] { opacity:.7; pointer-events:none; }
  [data-analytics-root] .inline-form { min-width:0; max-width:100%; }
  [data-analytics-root] .inline-form :is(input,select) { min-width:0; max-width:100%; }
  .issue-analysis { border-inline-start:2px solid #4e7398; padding-inline-start:10px; margin:10px 0; }
  .issue-analysis p { white-space:pre-wrap; }
  [data-testid=trial-form] fieldset { min-width:0; border:1px solid #334a66; border-radius:8px; }
  [data-testid=trial-form] :is(input, select) { max-width:100%; }
  [data-testid=trial-comparisons] { overflow-wrap:anywhere; min-width:0; }
  [data-testid=trial-comparisons] tr td:first-child { white-space:normal; }
  [data-models-root] { grid-template-columns:minmax(0,1fr); }
  #tab-overview .kpi-card, #budget .kpi-card { padding:10px; }
  .config-summary { display:flex; flex-wrap:wrap; gap:6px 20px; margin:6px 0 12px; font-size:.86rem; }
  .config-summary > div { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 8px; min-width:0; }
  .config-summary dt { color:#a3b7cf; }
  .config-summary dd { margin:0; min-width:0; overflow-wrap:anywhere; }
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
    .topbar-controls [data-testid=current-user] { display:none; }
    header:has(+ #nav-toggle[aria-expanded=true]) [data-testid=current-user] {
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
    #live #review-events button { grid-template-columns:4ch 8ch minmax(0,1fr) auto; font-size:.76rem; gap:3px; }
    #review-events .live-title { grid-column:1 / -1; grid-row:2; white-space:normal; overflow-wrap:anywhere; }
    #review-events .live-meta { grid-column:1 / -1; }
    #review-skill-list label { grid-template-columns:auto minmax(0,1fr); }
    #review-skill-list code { grid-column:2; }
    #review-skill-list { max-height:21dvh; }
    #review-input-modal[open], #review-manual-skill { gap:9px; }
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
