import type { StoreDb } from "@aicr/store";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createServerApp } from "../src/index.js";
import { getDashboardClientAsset } from "../src/dashboard/index.js";

describe("dashboard routes", () => {
  afterEach(() => vi.useRealTimers());
  async function dashboardScript() {
    const html = await (await createServerApp({}).request("/dashboard")).text();
    const elements = new Map<string, { innerHTML: string; textContent: string; disabled: boolean; value: string;
      removeAttribute: () => void; style: Record<string, string>; classList: { active: boolean; contains: () => boolean }; addEventListener: () => void }>();
    const listeners = new Map<string, () => void>();
    const element = (id: string) => {
      let value = elements.get(id);
      if (!value) {
        value = { innerHTML: "", textContent: "", disabled: false, value: "0", style: {}, removeAttribute() {},
          classList: { active: id === "tab-overview", contains() { return this.active; } }, addEventListener() {} };
        elements.set(id, value);
      }
      return value;
    };
    const context = createContext({ AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
      localStorage: { removeItem() {} }, document: {
      hidden: false,
      addEventListener: (name: string, listener: () => void) => listeners.set(name, listener),
      getElementById: element,
      querySelectorAll: () => [],
      createElement: () => ({ textContent: "", get innerHTML() {
        return this.textContent.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      } }),
    } });
    const script = html.match(/<script>([\s\S]*?)<\/script>/u)![1]!;
    runInContext(script.replace("initDashboard();", ""), context);
    return { context, element, listeners };
  }

  it("renders overview tokens, cache hit rate and absent usage", async () => {
    const { context, element } = await dashboardScript();
    runInContext(`renderRunsTable([
      {workspaceId:'ws',status:'succeeded',llmUsage:{tokensTotal:1200,tokensIn:1000,tokensOut:200,cachedTokens:800}},
      {workspaceId:'empty',status:'skipped'}
    ],document.getElementById('overview-runs'),true)`, context);
    const rendered = element("overview-runs").innerHTML;
    expect(rendered).toContain("80.0%");
    expect(rendered).toContain("miss 200");
    expect(rendered.match(/<td(?: |>)/gu)).toHaveLength(18);
    expect(rendered).toContain("<td>—</td>");
  });

  it("filters recent failures and separates assigned agents from completed requests", async () => {
    const { context, element } = await dashboardScript();
    element("overview-filter").value = "failed";
    runInContext(`currentData={recentRuns:[
      {id:"r1",workspaceId:"ws1",status:"timeout",specialistAgents:{assigned:["migration","recovery"],completed:["migration"]}},
      {id:"r2",workspaceId:"ws2",status:"succeeded"}
    ]};renderRecentActivity();renderRunsTable(currentData.recentRuns)`, context);
    for (const id of ["overview-recent", "runs-table"]) {
      expect(element(id).innerHTML).toContain("Assigned · recovery");
      expect(element(id).innerHTML).toContain("Model request completed · migration</strong>");
    }
    expect(element("overview-recent").innerHTML).not.toContain("ws2");
    expect(element("runs-table").innerHTML).toContain("ws2");
  });

  it("renders specialist failure reasons, HTTP status and input/output token breakdown safely", async () => {
    const { context, element } = await dashboardScript();
    runInContext(`renderRunsTable([
      {id:"r1",workspaceId:"ws1",status:"succeeded",specialistAgents:{
        assigned:["memory_safety","concurrency","compatibility"],
        completed:["memory_safety","compatibility"],
        executed:["memory_safety","concurrency","compatibility"],
        failed:["memory_safety","concurrency","compatibility"],
        failureDetails:[
          {role:"memory_safety",state:"invalid_output",detail:"truncated",finishReason:"length"},
          {role:"concurrency",state:"request_failed",httpStatus:503},
          {role:"compatibility",state:"invalid_output"}
        ],
        uncovered:[],valid:[],duplicates:[],findings:[],confirmed:[],refuted:[],inconclusive:[],
        requests:3,verificationRequests:0,tokens:47320,promptTokens:45784,completionTokens:1536,
        durationMs:7862,costMicros:0,budget:false,blocked:false,settled:true
      }}
    ],document.getElementById("runs-table"),true)`, context);
    const rendered = element("runs-table").innerHTML;
    expect(rendered).toContain("memory_safety (Invalid output: Output truncated)");
    expect(rendered).toContain("concurrency (Request failed: HTTP 503)");
    expect(rendered).toContain("compatibility (Invalid output)");
    expect(rendered).toContain("47,320 (Input 45,784 / Output 1,536)");
  });

  it("renders branch, short revision and commit time in the revision cell", async () => {
    const { context, element } = await dashboardScript();
    runInContext(`renderRunsTable([
      {workspaceId:'ws',status:'succeeded',branch:'main',vcsKind:'git',
        headSha:'0123456789abcdef0123456789abcdef01234567',headCommittedAt:'2026-09-10T08:00:00.000Z'},
      {workspaceId:'svn-ws',status:'succeeded',vcsKind:'svn',headSha:'42'},
      {workspaceId:'p4-ws',status:'succeeded',vcsKind:'p4',headSha:'12345'},
      {workspaceId:'unknown-ws',status:'succeeded',headSha:'0123456789abcdef0123456789abcdef01234567'}
    ],document.getElementById('runs-out'),true)`, context);
    const rendered = element("runs-out").innerHTML;
    expect(rendered).toContain("main");
    expect(rendered).toContain("01234567");
    expect(rendered).toContain("r42");
    expect(rendered).toContain("CL 12345");
    expect(rendered).toContain('title="0123456789abcdef0123456789abcdef01234567"');
    expect(rendered).toContain(new Date("2026-09-10T08:00:00.000Z").toLocaleString());
  });

  it("renders the live tab with per-run tokens, cache hit, request count and cost", async () => {
    const { context, element } = await dashboardScript();
    runInContext(`liveData=[{
      runId:'run-1',source:'auto_commit',provider:'gitea',eventName:'push',workspaceId:'ws',triggerName:'nightly',
      repoRef:'org/repo',targetKind:'push',branch:'main',headSha:'0123456789abcdef0123456789abcdef01234567',vcsKind:'git',
      headCommittedAt:'2026-09-10T08:00:00.000Z',modelProviderId:'openai',modelId:'gpt-4o',agentKind:'opencode',attempt:2,
      startedAt:'2026-09-11T10:00:00.000Z',phase:'analyzing',promptTokenEstimate:5000,
      metrics:{promptTokens:1000,completionTokens:200,totalTokens:1200,cachedPromptTokens:600,requestCount:3,estimatedCostUsd:0.0123}
    },{
      runId:'run-2',source:'webhook',provider:'gitlab',eventName:'merge_request',workspaceId:'ws2',triggerName:null,
      repoRef:'org/repo2',targetKind:'pull_request',modelProviderId:'anthropic',modelId:'claude',attempt:1,
      startedAt:'2026-09-11T10:05:00.000Z',phase:'preparing',promptTokenEstimate:5000,metrics:{}
    }];renderLiveTable()`, context);
    const rendered = element("live-table").innerHTML;
    expect(rendered).toContain("auto-commit");
    expect(rendered).toContain("attempt 2");
    expect(rendered).toContain("analyzing");
    expect(rendered).toContain("openai / gpt-4o");
    expect(rendered).toContain("opencode");
    expect(rendered).toContain("1,200");
    expect(rendered).toContain("60.0%");
    expect(rendered).toContain("$0.0123");
    expect(rendered).toContain("main");
    expect(rendered).toContain("01234567");
    expect(rendered).toContain("~5,000 est. prompt");
    expect(rendered).toContain('data-started="2026-09-11T10:00:00.000Z"');
    runInContext("liveData=[];renderLiveTable()", context);
    expect(element("live-table").innerHTML).toContain("No running analyses");
  });

  it("escapes revision attributes and task links and preserves unknown revisions", async () => {
    const { context, element } = await dashboardScript();
    context.row = { branch: '<img src=x>', headSha: 'hash" onmouseover="alert(1)', runId: '<script>',
      title: '<img src=x>', url: 'javascript:alert(1)', workerId: 1, metrics: { totalTokens: 0 } };
    runInContext("liveData=[row];renderLiveTable()", context);
    const html = element("live-table").innerHTML;
    expect(html).toContain('title="hash&quot; onmouseover=&quot;alert(1)"');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('Run &lt;script&gt;');
    expect(html).toContain('Committed —');
    expect(html).toContain('<div>0</div>');
    expect(runInContext("formatRevisionShort({headSha:'0123456789abcdef0123456789abcdef01234567'})", context))
      .toBe('0123456789abcdef0123456789abcdef01234567');
  });

  it("defaults to manual refresh and serializes polling after slow requests finish", async () => {
    vi.useFakeTimers();
    const { context, element } = await dashboardScript();
    element("tab-live").classList.active = true;
    let respond!: (value: unknown) => void;
    const fetch = vi.fn(() => new Promise((resolve) => { respond = resolve; }));
    Object.assign(context, { fetch, authToken: "token" });
    runInContext("setLiveAuto()", context);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
    element("live-auto").value = "5000";
    runInContext("setLiveAuto()", context);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(element("live-refresh").disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    await runInContext("loadLiveRuns()", context);
    expect(fetch).toHaveBeenCalledTimes(1);
    respond({ ok: true, status: 200, json: async () => ({ serverTime: new Date().toISOString(), runs: [] }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(element("live-refresh").disabled).toBe(false);
    expect(element("live-table").innerHTML).toContain("No running analyses");
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    runInContext("stopLiveRefresh()", context);
    respond({ ok: true, status: 200, json: async () => ({ serverTime: new Date().toISOString(), runs: [] }) });
  });

  it("reports HTTP and malformed responses as errors instead of an empty success", async () => {
    const { context, element } = await dashboardScript();
    element("tab-live").classList.active = true;
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    Object.assign(context, { fetch, authToken: "token" });
    await runInContext("loadLiveRuns()", context);
    expect(element("live-indicator").textContent).toContain("HTTP 503");
    expect(element("live-table").textContent).toContain("unavailable");
    fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ error: "broken" }) });
    await runInContext("liveData=[];loadLiveRuns()", context);
    expect(element("live-indicator").textContent).toContain("Invalid live response");
    expect(element("live-indicator").textContent).toContain("stale");
  });

  it("stops polling on hide/logout and ignores responses from an earlier session", async () => {
    vi.useFakeTimers();
    const { context, element, listeners } = await dashboardScript();
    element("tab-live").classList.active = true;
    let respond!: (value: unknown) => void;
    const fetch = vi.fn(() => new Promise((resolve) => { respond = resolve; }));
    Object.assign(context, { fetch, authToken: "old-token" });
    element("live-auto").value = "5000";
    const pending = runInContext("loadLiveRuns()", context);
    runInContext("document.hidden=true", context);
    listeners.get("visibilitychange")!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    runInContext("logout();authToken='new-token'", context);
    respond({ ok: false, status: 401 });
    await pending;
    expect(context.authToken).toBe("new-token");
    expect(element("live-auto").value).toBe("0");
    expect(element("live-table").innerHTML).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("serves the dashboard shell with the live tab and auto-refresh controls", async () => {
    const app = createServerApp({});
    const response = await app.request("http://localhost/dashboard");
    const html = await response.text();
    expect(html).toContain('data-tab="live"');
    expect(html).toContain('id="tab-live"');
    expect(html).toContain('id="live-auto"');
    expect(html).toContain('id="live-table"');
    expect(html).toContain("api/admin/runs/live");
    expect(html).toContain("Off (manual)");
    expect(html).toContain('data-tab="improvement"');
    expect(html).toContain('id="tab-improvement"');
    expect(html).toContain('id="improvement-root"');
    expect(html).toContain('id="improvement-detail-dialog"');
    expect(html).toContain("./dashboard/client/improvement-app.js");
    const clientRes = await app.request("http://localhost/dashboard/client/improvement-app.js");
    expect(clientRes.status).toBe(200);
    expect(clientRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(await clientRes.text()).toContain("api/admin/improvement/reports");
  });

  it("lands on the Overview tab instead of the live worker view", async () => {
    const app = createServerApp({});
    const response = await app.request("http://localhost/dashboard");
    const html = await response.text();
    expect(html).toContain('<div class="tab active" data-tab="overview"');
    expect(html).toContain('<div id="tab-overview" class="tab-content active">');
    expect(html).not.toContain('<div class="tab active" data-tab="live"');
    expect(html).not.toContain('<div id="tab-live" class="tab-content active">');
  });

  it("loads event pages from the server and escapes event text and reasons", async () => {
    const { context, element } = await dashboardScript();
    const requests: string[] = [];
    context.apiFetch = async (url: string) => {
      requests.push(url);
      const page = Number(new URL(url, "http://localhost").searchParams.get("page"));
      return { ok: true, json: async () => ({ items: Array.from({ length: page === 1 ? 20 : 5 }, (_, i) => ({
        provider: "gitea", eventName: `event-${(page - 1) * 20 + i}`, decision: ["queued", "executed", "deferred"][i % 3],
      })), hasMore: page === 1 }) };
    };
    runInContext(`eventsHasMore=true;eventsData=Array.from({length:20},function(_,i){return {
      provider:'gitea',repoRef:'<img src=x onerror=alert(1)>',eventName:'event-'+i,
      decision:'ignored',reason:'ignored_by_label',detail:{matchedLabels:['<script>']}
    }});renderEventsPage()`, context);
    expect(element("events-table").innerHTML.match(/<tr>/gu)).toHaveLength(20);
    expect(element("events-table").innerHTML).toContain("event-19");
    expect(element("events-table").innerHTML).not.toContain("event-20");
    expect(element("events-table").innerHTML).not.toContain("<img");
    expect(element("events-table").innerHTML).toContain("&lt;script&gt;");
    expect(element("events-prev").disabled).toBe(true);
    await runInContext("eventsPage=2;loadEvents()", context);
    expect(requests).toEqual(["api/admin/events?limit=20&page=2"]);
    expect(element("events-page-info").textContent).toBe("Page 2 · 5 events");
    expect(element("events-next").disabled).toBe(true);
    const history = element("events-table").innerHTML;
    expect(history).toContain("queued at receipt");
    expect(history).toContain("execution accepted");
    expect(history).toContain("deferred at receipt");
    expect(history).not.toContain("badge-running");
    expect(history).not.toContain("badge-success");
    // Queue states still describe current work; receipt history must not look active.
    expect(runInContext("statusBadge('queued')", context)).toContain('badge-running">queued');
    runInContext("eventsPage=1;eventsData=[];renderEventsPage()", context);
    expect(element("events-page-info").textContent).toBe("Page 1 · 0 events");
    expect(element("events-table").innerHTML).toContain("No events");
  });

  it("serves the dashboard shell at / when observability is disabled", async () => {
    const app = createServerApp({});

    const response = await app.request("http://localhost/");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("AICodeReviewer Admin");
    expect(html).toContain("The admin dashboard is not configured.");
  });

  it("serves the dashboard shell at /dashboard when observability is disabled", async () => {
    const app = createServerApp({});

    const response = await app.request("http://localhost/dashboard");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("AICodeReviewer Admin");
    expect(html).toContain("var dashboardEnabled=false");
  });

  it("serves the enabled dashboard shell at / when observability is configured", async () => {
    const app = createServerApp({
      observability: {
        store: {} as StoreDb,
        adminAuth: {
          username: "admin",
          password: "secret",
          sessionTtlSeconds: 3600,
        },
      },
    });

    const response = await app.request("http://localhost/");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("var dashboardEnabled=true");
    expect(html).toContain("var src=data||providerStatsData;");
  });

  it("redirects the top-level root to the prefixed dashboard", async () => {
    const app = createServerApp({ pathPrefix: "console" });

    const response = await app.request("http://localhost/");

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/console/dashboard");
  });

  it("serves the prefixed dashboard shell", async () => {
    const app = createServerApp({ pathPrefix: "console" });

    const response = await app.request("http://localhost/console/dashboard");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("AICodeReviewer Admin");
  });

  it("serves the same brand icon referenced by root and prefixed dashboards", async () => {
    for (const pathPrefix of [undefined, "/console"]) {
      const app = createServerApp({ pathPrefix });
      const pageUrl = `http://localhost${pathPrefix ?? ""}/dashboard`;
      const page = await (await app.request(pageUrl)).text();
      expect(page).toContain('href="dashboard/favicon.svg"');
      expect(page).toContain('src="dashboard/favicon.svg"');

      const iconUrl = new URL("dashboard/favicon.svg", pageUrl);
      const icon = await app.request(iconUrl.href);
      expect(icon.status).toBe(200);
      expect(icon.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
      expect(await icon.text()).toContain("<title id=\"title\">AICodeReviewer</title>");
    }
  });
});

describe("getDashboardClientAsset", () => {
  it("reads an allowlisted asset from the base directory and caches it", () => {
    const dir = mkdtempSync(join(tmpdir(), "aicr-client-assets-"));
    try {
      writeFileSync(join(dir, "config-app.js"), "export default {};\n");
      const asset = getDashboardClientAsset("config-app.js", dir);
      expect(asset).toEqual({ content: "export default {};\n", contentType: "application/javascript; charset=utf-8" });
      // Per-name cache: the asset survives removal of the underlying file.
      rmSync(join(dir, "config-app.js"));
      expect(getDashboardClientAsset("config-app.js", dir)).toEqual(asset);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects traversal, separators, uppercase, non-js and missing names", () => {
    const dir = mkdtempSync(join(tmpdir(), "aicr-client-assets-"));
    try {
      writeFileSync(join(dir, "present.js"), "present");
      for (const name of ["../secret.js", "..%2F..%2Fsecret.js", "/abs.js", "CONFIG-APP.js", "nested/app.js", "app.css", "missing.js"]) {
        expect(getDashboardClientAsset(name, dir)).toBeNull();
      }
      // A cached miss stays a miss even after the file appears.
      writeFileSync(join(dir, "missing.js"), "late");
      expect(getDashboardClientAsset("missing.js", dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dashboard client asset route", () => {
  it("answers 404 JSON for well-formed but missing assets", async () => {
    const app = createServerApp({});
    const response = await app.request("/dashboard/client/definitely-missing.js");
    expect(response.status).toBe(404);
    expect((await response.json() as { error: string }).error).toBe("not_found");
  });

  it("rejects traversal and names outside the allowlist", async () => {
    const app = createServerApp({});
    for (const path of [
      "/dashboard/client/..%2F..%2Fsecret.js",
      "/dashboard/client/%2Fetc%2Fpasswd",
      "/dashboard/client/CONFIG-APP.js",
      "/dashboard/client/nested%2Fapp.js",
    ]) {
      const response = await app.request(path);
      expect([path, response.status]).toEqual([path, 404]);
    }
    // Names rejected by the allowlist still hit the handler and answer JSON.
    const uppercase = await app.request("/dashboard/client/CONFIG-APP.js");
    expect((await uppercase.json() as { error: string }).error).toBe("not_found");
  });

  it("serves an allowlisted asset with MIME and no-store when the client build exists", async () => {
    const clientDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "dashboard", "client");
    const present = existsSync(clientDir) ? readdirSync(clientDir).find((entry) => /^[a-z0-9-]+\.js$/u.test(entry)) : undefined;
    const app = createServerApp({});
    if (present === undefined) {
      // Client modules are produced by the build/copy step; without them the
      // route must still answer a clean 404 rather than throw.
      const response = await app.request("/dashboard/client/config-app.js");
      expect(response.status).toBe(404);
      return;
    }
    const response = await app.request(`/dashboard/client/${present}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(getDashboardClientAsset(present)?.content);
  });

  it("hits the same handler under a path prefix", async () => {
    const app = createServerApp({ pathPrefix: "/x" });
    const response = await app.request("/x/dashboard/client/definitely-missing.js");
    expect(response.status).toBe(404);
    expect((await response.json() as { error: string }).error).toBe("not_found");
  });
});
