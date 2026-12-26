import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createBillionContextPlugin } from "@aicr/plugin-context-billion-context";
import { selectDescriptionExcerpts } from "@aicr/plugin-policy-skills";
import {
  BUILTIN_SPECIALIST_ROLES,
  createDagPlanner,
  createRootCauseJoiner,
  evaluateMatchExpr,
  TARGETED_SUBAGENT_ROLES,
} from "@aicr/plugin-policy-specialists";
import {
  digestStructured,
  ErrorCode,
  type AttemptId,
  type Call,
  type GenerationId,
  type InstanceId,
  type PermissionHandle,
  type WorkspaceId,
  type WorkspaceUid,
} from "@aicr/plugin-sdk";
import { MCP_PROTOCOL_VERSION } from "@aicr/plugin-sdk/mcp";
import type { SpecialistReport } from "@aicr/plugin-sdk/contracts/routing";
import type { ModelRequest } from "@aicr/plugin-sdk/contracts/model";
import { BuiltinTool, type ToolDescriptor } from "@aicr/plugin-sdk/contracts/tool";
import { DEFAULT_SKILL_ROUTE_CONFIG } from "@aicr/plugin-sdk/skills";
import { createFilesystemBlobStore } from "@aicr/plugin-storage-filesystem";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import { runReviewGraph } from "@aicr/runtime";
import {
  createControlledWebSearchTool,
  createGovernedMcpConnector,
} from "@aicr/plugin-tools-search-and-mcp";

import {
  buildSeparatedSkillCatalogs,
  createInMemorySummaryRetentionBackend,
  ManualSkillInvocationManager,
  matchSkillPathGlob,
  parseUpstreamSkill,
  WorkspaceSkillSummaryManager,
} from "../src/skills/skill-governance.js";
import {
  assignSkillRolloutForRun,
  runSkillAblation,
  SkillOptimizationEngine,
  splitSamplesByFamily,
  summarizePairedSkillEvaluations,
  validateSkillOptimizationPolicy,
} from "../src/skills/skill-routing-and-eval.js";
import { createReviewToolGuard } from "../src/pipeline/review-tool-guard.js";

const TMP_ROOT = resolve("build/tmp/p07-review-strategy");

function makeCall(ws: WorkspaceUid = "payments" as WorkspaceUid): Call {
  const signal = new AbortController().signal;
  const deadlineMs = Date.now() + 60_000;
  return {
    callId: `call-${Math.random().toString(36).slice(2, 8)}`,
    logicalCallId: "log-p07",
    operationId: `op-${Math.random().toString(36).slice(2, 8)}`,
    attemptId: "att-1" as AttemptId,
    permissionHandle: `perm-${ws}` as PermissionHandle,
    scope: {
      workspaceId: ws as unknown as WorkspaceId,
      workspaceUid: ws,
      instanceId: "inst-p07" as InstanceId,
      generation: "gen-1" as GenerationId,
      deadlineMs,
      signal,
    },
    fence: 1,
    deadlineMs,
    signal,
  };
}

describe("P07 — Specialists DAG, Tools/MCP/Pi-Extensions, billion-context & Complete Skill Governance/Routing/Eval/Optimization", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(TMP_ROOT, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it("T58: description advice rejects false line numbers and altered source quotes", async () => {
    const author = { description: "Check timeout changes.", origin: "frontmatter" as const, sourceFormat: "agent-skills" as const };
    const body = "Compare the downstream request deadline.\nNever prescribe silent retries.\n";
    const claims = [{ line: 1, quote: "Compare the downstream request deadline." }, { line: 2, quote: "Never prescribe silent retries." }];
    const run = (excerpts: typeof claims) => selectDescriptionExcerpts({
      author, body, modelRef: "advice-model",
      model: { async complete(request: ModelRequest) {
        expect(request.purpose).toBe("skill_description_advice");
        expect(request.tools).toEqual([]);
        expect(JSON.parse(request.messages[1]!.content)).toEqual({ author, body });
        return { requestId: "description", content: JSON.stringify({ excerpts }), toolCalls: [], finishReason: "stop" };
      } },
    }, makeCall());
    expect(await run(claims)).toEqual(claims.map(({ quote }) => quote));
    await expect(run([{ ...claims[0]!, line: 10 }])).rejects.toThrow(ErrorCode.InvalidContract);
    await expect(run([{ line: 2, quote: "Prescribe silent retries." }])).rejects.toThrow(ErrorCode.InvalidContract);
  });

  it("T23: reuses pinned reads and blocks a repeated tool cycle before source dispatch", async () => {
    const descriptor: ToolDescriptor = {
      name: BuiltinTool.FetchMoreContext, version: "1", description: "pinned range",
      inputSchema: {}, effects: "read", capabilities: ["vcs:read_pinned"], maxResultBytes: 1000, idempotent: true,
    };
    const call = makeCall();
    let reads = 0;
    const guard = createReviewToolGuard({
      tools: [descriptor], beforeInvoke: async () => {},
      provider: {
        list: async () => ({ items: [descriptor], snapshot: "one", truncated: false }),
        dispose: async () => { throw new Error("Unexpected dispose"); },
        resolve: async () => ({
          describe: async () => descriptor,
          cancel: async () => { throw new Error("Unexpected cancel"); },
          async *invoke(args, scope) {
            reads++;
            const path = (args as { path: string }).path;
            yield { kind: "result", toolCallId: scope.callId, contentRef: path, isError: false, summary: JSON.stringify({ path, content: "const setting = 1;" }) };
          },
        }),
      },
    });
    const tool = await guard.provider.resolve({ toolId: descriptor.name, version: descriptor.version }, call);
    const invoke = async (path: string) => {
      for await (const event of tool.invoke({ path }, call)) if (event.kind === "result") return event;
      throw new Error("Missing tool result");
    };
    await invoke("a.ts");
    expect(guard.consumeProgress()).toBe(true);
    for (let i = 0; i < 2; i++) {
      expect((await invoke("a.ts")).isError).toBe(false);
      expect(guard.consumeProgress()).toBe(false);
    }
    expect(await invoke("a.ts")).toMatchObject({ isError: true, summary: '{"code":"tool_loop_detected","period":1}' });
    expect(reads).toBe(1);
    expect((await invoke("b.ts")).isError).toBe(false);
    expect(guard.consumeProgress()).toBe(true);
    expect(reads).toBe(2);
  });

  it("T111: skill selection and specialist rules agree on hidden, renamed and relative paths", () => {
    const pattern = "**/.review/config?.yaml";
    const renamed = [".review/config1.yaml", "review/config1.yaml"];
    const paths = ["src\\.review\\config2.yaml", "/.review/config0.yaml", "../.review/config0.yaml", "C:/repo/.review/config0.yaml"];
    expect(paths.map((path) => matchSkillPathGlob(pattern, path))).toEqual([true, false, false, false]);
    const expr = { field: "paths", op: "anyGlob", value: pattern } as const;
    expect(paths.map((path) => evaluateMatchExpr(expr, { paths: [path] }))).toEqual(["yes", "no", "no", "no"]);
    expect(evaluateMatchExpr(expr, { paths: renamed })).toBe("yes");
    for (const rule of ["../*.yaml", "//stream/.review/**", "src/{a,b}/**", "src/foo**/config.yaml"]) {
      expect(() => matchSkillPathGlob(rule, renamed[0]!)).toThrow();
      expect(() => evaluateMatchExpr({ ...expr, value: rule }, { paths: renamed })).toThrow();
    }
  });

  it("Specialists (T02, T03): 10 roles + 4 subagents, 3-valued logic, concurrent fan-out, required failure blocks publish, optional continues, blind verify", async () => {
    expect(BUILTIN_SPECIALIST_ROLES.map(({ roleId }) => roleId).sort()).toEqual([
      "access_control", "compatibility", "concurrency", "configuration", "deployment", "memory_safety",
      "migration", "performance", "recovery", "reliability",
    ]);
    expect(TARGETED_SUBAGENT_ROLES).toEqual(["evidence", "contract", "state", "fix"]);

    // Three-valued logic: missing field -> unknown, not(unknown) -> unknown, all(no, unknown) -> no, any(yes, unknown) -> yes
    expect(evaluateMatchExpr({ not: { field: "risks", op: "contains", value: "x" } }, {})).toBe("unknown");
    expect(evaluateMatchExpr({ all: [{ field: "paths", op: "anyGlob", value: "a/**" }, { field: "risks", op: "contains", value: "x" }] }, { paths: ["b/c.ts"] })).toBe("no");
    expect(evaluateMatchExpr({ any: [{ field: "paths", op: "anyGlob", value: "migrations/**" }, { field: "risks", op: "contains", value: "x" }] }, { paths: ["migrations/001.sql"] })).toBe("yes");

    const call = makeCall();
    const planner = createDagPlanner();
    const plan = await planner.propose(
      {
        facts: { paths: ["migrations/002_drop_col.sql", "src/rollback.ts"], risks: ["performance"] },
        roles: BUILTIN_SPECIALIST_ROLES,
      },
      call,
    );
    // Should match migration (required), recovery (parallel), performance (shadow)
    const specNodes = plan.nodes.filter((n) => n.kind === "specialist");
    expect(specNodes.map((n) => n.roleId).sort()).toEqual(["migration", "performance", "recovery"]);
    expect(plan.nodes.find((n) => n.kind === "join")?.dependsOn).toEqual(["primary", "spec:migration", "spec:recovery"]);
    expect(plan.nodes.find((n) => n.kind === "verify")?.dependsOn).toEqual(["join"]);

    const single = await planner.propose({ facts: {}, roles: [] }, call);
    const evidence = {
      id: "evidence-ref", digest: "fixed-digest", scope: "payments", revision: "git-sha",
      kind: "code", mediaType: "text/plain", byteLength: 10,
    };
    const revised = await planner.revise({ current: single, newEvidenceRef: evidence }, call);
    const added = revised.nodes.find((n) => n.nodeId.startsWith("recheck:"));
    expect(added?.dependsOn).toEqual(["primary"]);
    expect(revised.nodes.find((n) => n.kind === "join")?.dependsOn).toEqual(["primary", added?.nodeId]);
    expect(revised.nodes.find((n) => n.kind === "compose")?.dependsOn).toEqual(["verify"]);
    expect(revised.planVersion).toBe(single.planVersion + 1);
    expect(await planner.revise({ current: revised, newEvidenceRef: evidence }, call)).toBe(revised);

    const executedIds: string[] = [];
    const graphOptions = {
      plan, maxParallel: 3, signal: call.signal, scope: { canRun: () => true }, save: async () => {},
    };
    const run1 = await runReviewGraph<SpecialistReport>({
      ...graphOptions,
      execute: async (node) => {
        executedIds.push(node.nodeId);
        if (node.roleId === "recovery") return { state: "failed", reason: "timeout" };
        return {
          state: "succeeded",
          value: {
            roleId: node.roleId, state: "completed", counterEvidence: [], uncoveredScopes: [],
            findings: node.kind === "specialist" ? [{
              id: `f-${node.roleId}`, roleId: node.roleId, file: "migrations/002_drop_col.sql", line: 3,
              severity: "high", mechanism: "column_drop_breaks_readers", claim: "Dropping column breaks active readers",
              evidenceRefs: ["migrations/002_drop_col.sql:3"], rootCauseKey: "drop-col-users",
            }] : [],
          },
        };
      },
    });
    expect(run1.terminal.state).toBe("succeeded");
    expect(run1.results.get("spec:recovery")?.state).toBe("failed");
    expect(executedIds).not.toContain("spec:performance");

    const retriedNodes: string[] = [];
    await runReviewGraph<SpecialistReport>({
      ...graphOptions,
      initial: new Map([["spec:migration", run1.results.get("spec:migration")!]]),
      execute: async (node) => {
        retriedNodes.push(node.nodeId);
        return { state: "succeeded", value: { roleId: node.roleId, state: "completed", findings: [], counterEvidence: [], uncoveredScopes: [] } };
      },
    });
    expect(retriedNodes).not.toContain("spec:migration");
    const runBlocked = await runReviewGraph<SpecialistReport>({
      ...graphOptions,
      execute: async (node) => node.roleId === "migration" ? { state: "failed", reason: "timeout" } : {
        state: "succeeded", value: { roleId: node.roleId, state: "completed", findings: [], counterEvidence: [], uncoveredScopes: [] },
      },
    });
    expect(runBlocked.terminal.state).toBe("blocked");

    // Blind independent verifier receives NO roleId / role count metadata!
    let sawRoleIdInVerifier = false;
    const joiner = createRootCauseJoiner({
      verifyEvidence: async (blind) => {
        if ("roleId" in (blind as Record<string, unknown>)) sawRoleIdInVerifier = true;
        return { verdict: "confirmed", reasonCode: "code_confirmed", evidenceRefs: blind.evidenceRefs };
      },
    });
    const groups = await joiner.group([...run1.results.values()].flatMap((result) => result.state === "succeeded" ? [result.value] : []), call);
    expect(groups).toHaveLength(1);
    const v = await joiner.verify(
      { rootCauseKey: groups[0]!.rootCauseKey, finding: groups[0]!.findings[0]!, sourceRef: { id: "s", kind: "source", digest: "d", byteLength: 0, mediaType: "text/plain", scope: "ws" } },
      call,
    );
    expect(v.verdict).toBe("confirmed");
    expect(sawRoleIdInVerifier).toBe(false);
  });

  it("Formal billion-context plugin (T16): delegate=false guard, BCP v1 sidecar, branch isolation, revocation & 7-day expire", async () => {
    const call = makeCall();
    const bcDir = join(testDir, "billion-ctx");

    // Refuses load if delegate=true OR unauthorized tool appears (single subagent scheduler invariant!)
    expect(() => createBillionContextPlugin({ runPrivateDir: bcDir, delegate: true })).toThrow(ErrorCode.Denied);
    expect(() => createBillionContextPlugin({ runPrivateDir: bcDir, declaredTools: ["compress", "subagent"] })).toThrow(ErrorCode.Denied);

    const bc = createBillionContextPlugin({
      runPrivateDir: bcDir,
      resolveEntryText: (ref) => ({ text: `Code context for ${ref}`, tokens: 800, sourceRefs: [ref] }),
    });
    const acpJson = JSON.parse(readFileSync(bc.getAcpConfigPath(), "utf8")) as { readonly delegate: boolean; readonly tools: string[] };
    expect(acpJson.delegate).toBe(false);
    expect(acpJson.tools).toEqual(["compress", "decompress", "search_context", "acp_status"]);

    // Append on main branch, fork into branch A & branch B -> strict branch isolation!
    const l1 = await bc.memory.append({ leaf: "root", entryRefs: ["src/auth.ts"] }, call);
    const forkA = await bc.memory.fork({ leaf: l1.leaf, scopeRef: "scope-A" }, call);
    const forkB = await bc.memory.fork({ leaf: l1.leaf, scopeRef: "scope-B" }, call);
    const leafA = await bc.memory.append({ leaf: forkA.leaf, entryRefs: ["src/secret-branch-A.ts"] }, call);
    const leafB = await bc.memory.append({ leaf: forkB.leaf, entryRefs: ["src/only-branch-B.ts"] }, call);

    const recallB = await bc.memory.recall({ leaf: leafB.leaf, query: "secret-branch-A" }, call);
    expect(recallB.items).toHaveLength(0); // Branch A memory NEVER leaks into Branch B!

    // Compact on Branch A -> writes BCP v1 sidecar -> decompress succeeds until sourceRef revoked!
    const planA = {
      leaf: leafA.leaf,
      digest: "dA",
      hardLimit: 4000,
      target: 1500,
      segments: [
        { id: "sys", owner: "host", digest: "ds", role: "system", bodyRef: "sys", tokens: 300, required: true, trust: "platform" as const, sourceRefs: ["sys"] },
        { id: "e1", owner: "bc", digest: "d1", role: "user", bodyRef: "src/auth.ts", tokens: 800, required: false, trust: "untrusted_code" as const, sourceRefs: ["src/auth.ts"] },
        { id: "e2", owner: "bc", digest: "d2", role: "user", bodyRef: "src/secret-branch-A.ts", tokens: 800, required: false, trust: "untrusted_code" as const, sourceRefs: ["src/secret-branch-A.ts"] },
        { id: "e3", owner: "bc", digest: "d3", role: "user", bodyRef: "latest", tokens: 200, required: false, trust: "untrusted_code" as const, sourceRefs: ["latest"] },
      ],
    };
    const cut = await bc.compactor.propose(planA, call);
    const compacted = await bc.compactor.compact({ cut: cut!, expectedLeaf: leafA.leaf, limit: { currency: "USD" } }, call);
    expect(compacted.totalTokens).toBeLessThan(2100);
    const blkId = compacted.summarySegment.id;
    expect(bc.decompressBlock({ branch: forkA.branch, blockId: blkId }).schemaVersion).toBe(1);

    // Revoking src/auth.ts immediately blocks decompression & removes from restored checkpoint!
    bc.revokeSourceRef("src/auth.ts");
    expect(() => bc.decompressBlock({ branch: forkA.branch, blockId: blkId })).toThrow(ErrorCode.NotFound);

    // Expire cleans branches & removes sidecar
    await bc.memory.expire({ branch: "main", cutoff: Date.now() }, call);
    await bc.memory.expire({ branch: forkA.branch, cutoff: Date.now() }, call);
    await bc.memory.expire({ branch: forkB.branch, cutoff: Date.now() }, call);
    expect(existsSync(join(bcDir, "session.acp.json"))).toBe(false);
  });

  it("Controlled web_search, Governed MCP Connector (T12) & Pinned Pi Extension Packages verification", async () => {
    const call = makeCall();

    // Verify all pinned Pi extension packages are physically present in their new plugin owner node_modules
    expect(existsSync(resolve("plugins/engine/pi/node_modules/pi-lens/package.json"))).toBe(true);
    expect(existsSync(resolve("plugins/engine/pi/node_modules/pi-mcp-adapter/package.json"))).toBe(true);
    expect(existsSync(resolve("plugins/engine/pi/node_modules/pi-subagents/package.json"))).toBe(true);
    expect(existsSync(resolve("plugins/tools/search-and-mcp/node_modules/pi-web-access/package.json"))).toBe(true);

    // Controlled web_search: forbids direct URL fetch, strips secrets, falls back brave -> tavily, marks untrustedExternal
    let sentQuery = "";
    const webTool = createControlledWebSearchTool({
      allowedProviders: ["brave", "tavily"],
      executeProviderQuery: async (provider, q) => {
        if (provider === "brave") throw new Error("429");
        sentQuery = q;
        return [{ title: "CVE Advisory", url: "https://example.org/cve", snippet: "Patch immediately" }];
      },
    });
    await expect(async () => {
      for await (const _e of webTool.invoke({ query: "test", url: "http://169.254.169.254" }, call)) {
        // should throw
      }
    }).rejects.toThrow(ErrorCode.Denied);

    let webSummary = "";
    for await (const ev of webTool.invoke({ query: "CVE-2026-1234 ghp_secret1234567890123456" }, call)) {
      if (ev.kind === "result") webSummary = ev.summary;
    }
    expect(sentQuery).not.toContain("ghp_secret");
    expect(JSON.parse(webSummary).items[0].untrustedExternal).toBe(true);

    // Governed MCP Connector: pre-turn init, frozen catalogDigest, drift rejection, allowlist, shutdown
    let closed = false;
    const mcp = createGovernedMcpConnector(
      new Map([
        [
          "docs-mcp",
          {
            listTools: async () => [
              { name: "read_doc", canonicalId: "mcp.docs.read", version: "1.0", description: "Read doc", inputSchema: {}, effect: "read" },
              { name: "delete_all", canonicalId: "mcp.docs.delete", version: "1.0", description: "Danger", inputSchema: {}, effect: "write" },
            ],
            invoke: async (method, args) => ({ method, args, ok: true }),
            close: async () => {
              closed = true;
            },
          },
        ],
      ]),
    );
    await mcp.initialize(
      { serverId: "docs-mcp", transport: "stdio", allowedProtocolVersions: [MCP_PROTOCOL_VERSION], toolAllowlist: ["read_doc"], maxResponseBytes: 4096, allowSampling: false, allowRoots: false, allowElicitation: false },
      call,
    );
    const listed = await mcp.listTools({ server: "docs-mcp" }, call);
    expect(listed.items.map((t) => t.name)).toEqual(["read_doc"]);

    // Mid-session catalog drift rejected!
    await expect(async () => {
      for await (const _e of mcp.invoke({ server: "docs-mcp", catalogDigest: "stale-digest", method: "read_doc", toolCallId: "tc1", requestId: "r1", args: {}, effect: "read", maxBytes: 1024 }, call)) {
        // should throw
      }
    }).rejects.toThrow(ErrorCode.Conflict);

    // Unauthorized tool rejected!
    await expect(async () => {
      for await (const _e of mcp.invoke({ server: "docs-mcp", catalogDigest: listed.snapshot, method: "delete_all", toolCallId: "tc2", requestId: "r2", args: {}, effect: "write", maxBytes: 1024 }, call)) {
        // should throw
      }
    }).rejects.toThrow(ErrorCode.Denied);

    await mcp.shutdown("docs-mcp", call);
    expect(closed).toBe(true);
  });

  it("Skill Governance, Manual-Only Enforcement, Private Summaries, 75/20/5/10 Routing, Paired Eval, Ablation & Suggestion-Only Optimization (T21, T22, T28, T31-T41, T51-T65, T92)", async () => {
    const sqlite = createSqliteStorageBundle({ dbPath: join(testDir, "skills.sqlite") });
    const call = makeCall("payments" as WorkspaceUid);

    try {
      // 1. Parse skills across formats + strict validation (rejects string booleans, empty paths, invalid glob)
      expect(() =>
        parseUpstreamSkill({
          id: "bad-bool",
          owner: "repo",
          directoryName: "bad",
          format: "agent-skills",
          version: "1",
          bodyRef: "b",
          scope: "repository",
          markdown: '---\nname: bad\ndescription: x\ndisable-model-invocation: "true"\n---\nbody',
        }),
      ).toThrow(ErrorCode.InvalidContract);

      const authSkill = parseUpstreamSkill({
        id: "sk-auth",
        owner: "repo",
        directoryName: "security-audit",
        format: "claude",
        version: "1.0.0",
        bodyRef: "b-auth",
        scope: "repository",
        markdown: "---\nname: security-audit\ndescription: Check auth and tenant isolation\nwhen_to_use: On login or session changes\npaths:\n  - \"src/auth/**\"\ndisable-model-invocation: false\n---\nLine 1: Verify tenant_id check.\nLine 2: Skip pure comment edits.\n",
      });

      const manualSkill = parseUpstreamSkill({
        id: "sk-rotate",
        owner: "repo",
        directoryName: "cred-rotate",
        format: "codex",
        version: "1.0.0",
        bodyRef: "b-rot",
        scope: "repository",
        codexOpenAiYaml: { policy: { allow_implicit_invocation: false } },
        markdown: "---\nname: cred-rotate\ndescription: Manual credential rotation check\npaths:\n  - \"src/auth/**\"\n---\nManual rotation steps.\n",
      });

      const dependentSkill = parseUpstreamSkill({
        id: "sk-dep",
        owner: "repo",
        directoryName: "dep-audit",
        format: "agent-skills",
        version: "1.0.0",
        bodyRef: "b-dep",
        scope: "repository",
        requires: ["sk-rotate"],
        markdown: "---\nname: dep-audit\ndescription: Audits auth and invokes rotation\n---\nDepends on cred-rotate.\n",
      });

      // 2. Three separated catalogs: manual-only NEVER enters autoCatalog OR force_skills! (T21, T28)
      const catalogs = buildSeparatedSkillCatalogs({
        skills: [authSkill, manualSkill],
        changedPaths: [{ path: "src/auth/login.ts" }],
        forceSkills: ["cred-rotate"],
      });
      expect(catalogs.autoCatalog.map((s) => s.name)).toEqual(["security-audit"]);
      expect(catalogs.manualMenu.map((s) => s.name)).toContain("cred-rotate");
      expect(catalogs.forcedSkillIds).toHaveLength(0);
      expect(catalogs.forceConflicts).toEqual([{ skillName: "cred-rotate", reasonCode: "manual_only_cannot_be_force_loaded" }]);

      // 3. Explicit manual invocation requires atomic consent for manual-only dependency & does NOT inherit across executions!
      const manualMgr = new ManualSkillInvocationManager(sqlite.stateStore);
      await expect(
        manualMgr.invokeManual(
          {
            command: { operationId: "op1", executionId: "exec-1", nodeId: "primary", expectedLeaf: "leaf-1", issuerRef: "alice", selections: [{ id: "sk-dep", digest: dependentSkill.digest, args: {} }] },
            currentLeaf: "leaf-1",
            availableSkills: [dependentSkill, manualSkill],
          },
          call,
        ),
      ).rejects.toThrow(ErrorCode.Denied);

      const manual = {
          command: {
            operationId: "op2",
            executionId: "exec-1",
            nodeId: "primary",
            expectedLeaf: "leaf-1",
            issuerRef: "alice",
            selections: [
              { id: "sk-dep", digest: dependentSkill.digest, args: {} },
              { id: "sk-rotate", digest: manualSkill.digest, args: {} },
            ],
          },
          currentLeaf: "leaf-1",
          availableSkills: [dependentSkill, manualSkill],
      };
      const act = await manualMgr.invokeManual(manual, call);
      const middle = { ...authSkill, id: "sk-middle", name: "intermediate", requires: [manualSkill.name] };
      const outer = { ...dependentSkill, requires: [middle.name] };
      const transitive = {
        ...manual,
        command: { ...manual.command, operationId: "transitive", selections: [manual.command.selections[0]!] },
        availableSkills: [outer, middle, manualSkill],
      };
      await expect(manualMgr.invokeManual(transitive, call)).rejects.toMatchObject({ code: ErrorCode.Denied });
      await expect(manualMgr.invokeManual({
        ...transitive, command: { ...transitive.command, selections: manual.command.selections },
      }, call)).resolves.toMatchObject({ skillIds: ["sk-rotate", "sk-middle", "sk-dep"] });
      await expect(manualMgr.invokeManual({
        ...transitive, command: { ...transitive.command, operationId: "cycle" },
        availableSkills: [outer, { ...middle, requires: [outer.id] }, manualSkill],
      }, call)).rejects.toMatchObject({ code: ErrorCode.InvalidContract });
      expect(await manualMgr.invokeManual({ ...manual, currentLeaf: "later-leaf" }, call)).toEqual(act);
      expect(await manualMgr.isActivationValid({ invocationId: act.invocationId, executionId: "exec-1", nodeId: "primary" }, call)).toBe(true);
      expect(await manualMgr.isActivationValid({ invocationId: act.invocationId, executionId: "exec-fork", nodeId: "primary" }, call)).toBe(false);
      const foreignCall = makeCall("game" as WorkspaceUid);
      expect(await manualMgr.isActivationValid({ invocationId: act.invocationId, executionId: "exec-1", nodeId: "primary" }, foreignCall)).toBe(false);
      await expect(manualMgr.revokeActivation(act.invocationId, foreignCall)).rejects.toThrow(ErrorCode.Denied);
      await manualMgr.revokeActivation(act.invocationId, call);
      expect(await manualMgr.isActivationValid({ invocationId: act.invocationId, executionId: "exec-1", nodeId: "primary" }, call)).toBe(false);

      // 4. Workspace-private summaries + immediate revocation & multi-backend verified purge (T33, T40, T41)
      const privateSummary = createFilesystemBlobStore({ rootDir: join(testDir, "skill-summary") });
      const sumMgr = new WorkspaceSkillSummaryManager(sqlite.stateStore, { blobs: privateSummary.blobStore, purgeBackend: privateSummary.purgeAdapter });
      const authBody = "Line 1: Verify tenant_id check.\nLine 2: Skip pure comment edits.\n";
      // Manual-only skill rejected from summary publishing!
      await expect(
        sumMgr.publishSummary(
          { workspaceUid: "payments" as WorkspaceUid, scopeUid: "repo", skill: manualSkill, bodyMarkdown: "x", sourceGeneration: 1, locale: "en", hints: { summary: "x", applicableConditions: [], nonApplicableConditions: [], keywords: [], lineCitations: [], sourceVersion: "1" } },
          call,
        ),
      ).rejects.toThrow(ErrorCode.Denied);

      const idxKeys = new Set(["payments:repo:sk-auth:v1", "game:repo:sk-auth:v1", "payments:repo:sk-auth:v2"]);
      const summary = {
          workspaceUid: "payments" as WorkspaceUid,
          scopeUid: "repo",
          skill: authSkill,
          bodyMarkdown: authBody,
          sourceGeneration: 1,
          locale: "en",
          hints: { summary: "Verify tenant_id", applicableConditions: ["auth"], nonApplicableConditions: ["comment only"], keywords: ["tenant_id"], lineCitations: [{ claim: "tenant_id", lineStart: 1, lineEnd: 1 }], sourceVersion: "1" },
      };
      await sumMgr.publishSummary(summary, call);
      const { items: summaryRows } = await sqlite.stateStore.scan<{ readonly blobVersion: string }>({ collection: "skill_private_summary" }, call);
      expect(summaryRows).toHaveLength(1);
      expect(JSON.stringify(summaryRows[0])).not.toContain("Verify tenant_id");
      const oldBlob = summaryRows[0]!.value.blobVersion;
      const objectPath = join(testDir, "skill-summary", "objects", oldBlob, "body.enc");
      expect(readFileSync(objectPath).includes("Verify tenant_id")).toBe(false);
      await sumMgr.publishSummary(
        {
          workspaceUid: "game" as WorkspaceUid,
          scopeUid: "repo",
          skill: authSkill,
          bodyMarkdown: authBody,
          sourceGeneration: 1,
          locale: "en",
          hints: { summary: "Game tenant_id", applicableConditions: ["auth"], nonApplicableConditions: [], keywords: ["tenant_id"], lineCitations: [{ claim: "tenant_id", lineStart: 1, lineEnd: 1 }], sourceVersion: "1" },
        },
        makeCall("game" as WorkspaceUid),
      );

      // Revoke & purge in payments ONLY -> game's same-named skill remains intact; late write for gen=1 rejected!
      const purgeRes = await sumMgr.revokeAndPurge(
        {
          workspaceUid: "payments" as WorkspaceUid,
          scopeUid: "repo",
          skillUid: "sk-auth",
          revokedUpToSourceGen: 1,
          retentionBackends: [createInMemorySummaryRetentionBackend("idx", idxKeys)],
        },
        call,
      );
      expect(purgeRes.status).toBe("verified");
      expect(existsSync(objectPath)).toBe(false);
      expect(await privateSummary.blobStore.head(oldBlob, call)).toBeNull();
      expect(await sumMgr.readActiveSummary({ workspaceUid: "payments" as WorkspaceUid, scopeUid: "repo", skillUid: "sk-auth", expectedSourceGen: 1 }, call)).toBeNull();
      expect(await sumMgr.readActiveSummary({ workspaceUid: "game" as WorkspaceUid, scopeUid: "repo", skillUid: "sk-auth", expectedSourceGen: 1 }, makeCall("game" as WorkspaceUid))).not.toBeNull();
      expect(await sumMgr.readActiveSummary({ workspaceUid: "game" as WorkspaceUid, scopeUid: "repo", skillUid: "sk-auth", expectedSourceGen: 1 }, call)).toBeNull();
      await expect(sumMgr.publishSummary(summary, call)).rejects.toThrow(ErrorCode.Conflict);
      expect(idxKeys.has("game:repo:sk-auth:v1")).toBe(true);
      expect(idxKeys.has("payments:repo:sk-auth:v1")).toBe(false);
      expect(idxKeys.has("payments:repo:sk-auth:v2")).toBe(true);
      const replacement = await sumMgr.publishSummary({ ...summary, sourceGeneration: 2, hints: { ...summary.hints, sourceVersion: "2" } }, call);
      expect(replacement.summaryGeneration).toBe(2);
      await sumMgr.revokeAndPurge({
        workspaceUid: "payments" as WorkspaceUid, scopeUid: "repo", skillUid: "sk-auth", revokedUpToSourceGen: 1,
        retentionBackends: [createInMemorySummaryRetentionBackend("idx", idxKeys)],
      }, call);
      expect(await sumMgr.readActiveSummary({ workspaceUid: "payments" as WorkspaceUid, scopeUid: "repo", skillUid: "sk-auth", expectedSourceGen: 2 }, call)).toEqual(replacement);

      // 5. 75% rollout + 20%/5%/10% sampling stability across retries + paired eval & offline ablation (T36, T51-T56, T92)
      let routedCount = 0;
      for (let i = 0; i < 200; i += 1) {
        const a = await assignSkillRolloutForRun(
          { store: sqlite.stateStore, workspaceUid: "payments" as WorkspaceUid, rootRunId: `run-${i}`, config: DEFAULT_SKILL_ROUTE_CONFIG },
          call,
        );
        if (a.assignedGroup === "routing") routedCount += 1;
      }
      // 75% rollout over 200 deterministic runs should be well within [120, 180]
      expect(routedCount).toBeGreaterThan(120);
      expect(routedCount).toBeLessThan(180);

      // Re-reading assignment for run-0 after config change returns ORIGINAL pinned group!
      const firstOrig = await assignSkillRolloutForRun({ store: sqlite.stateStore, workspaceUid: "payments" as WorkspaceUid, rootRunId: "run-0", config: { ...DEFAULT_SKILL_ROUTE_CONFIG, enabled: false } }, call);
      expect(firstOrig.effectiveRolloutPercent).toBe(75);

      const evalSummary = summarizePairedSkillEvaluations([
        { changeId: "pr-1", runId: "r1", formalGroup: "routing", routingSelectedIds: ["sk-auth"], rulesSelectedIds: ["sk-auth"], routingFoundDefects: ["d1"], rulesFoundDefects: ["d1"], groundTruthDefects: ["d1", "d2"], formalCostMicros: 500, shadowCostMicros: 400, shadowDeliveredExternally: false, shadowMutatedKnowledge: false },
        // Retry on same changeId pr-1: adds physical cost, does NOT inflate uniqueChanges!
        { changeId: "pr-1", runId: "r1-retry", formalGroup: "routing", routingSelectedIds: ["sk-auth"], rulesSelectedIds: ["sk-auth"], routingFoundDefects: ["d1"], rulesFoundDefects: ["d1"], groundTruthDefects: ["d1", "d2"], formalCostMicros: 500, shadowCostMicros: 0, shadowDeliveredExternally: false, shadowMutatedKnowledge: false },
      ]);
      expect(evalSummary.uniqueChanges).toBe(1);
      expect(evalSummary.formalTotalCostMicros).toBe(1000);
      expect(evalSummary.sharedMissChanges).toEqual(["pr-1"]); // d2 missed by both!

      const ablated = await runSkillAblation({
        baseSkills: [dependentSkill, manualSkill],
        removeSkillIds: ["sk-rotate"],
        evaluateSet: async (active) => ({ recall: active.some((s) => s.id === "sk-rotate") ? 1 : 0.4, costMicros: 100 }),
      });
      expect(ablated.activeIds).toEqual([]);
      expect(ablated.inapplicableSkillIds).toEqual(["sk-dep"]);
      expect(ablated.inapplicableReason).toBe("required_dependency_removed");
      expect(ablated.recallDrop).toBeCloseTo(0.6);

      // 6. Suggestion & Draft-Only Self-Improvement Engine (T57-T65)
      expect(() => validateSkillOptimizationPolicy({ auto_apply: true })).toThrow(ErrorCode.Denied);
      expect(() => validateSkillOptimizationPolicy({ auto_commit: true })).toThrow(ErrorCode.Denied);

      const samples = [
        { sampleId: "s1", familyId: "fam-a", isPositive: true },
        { sampleId: "s2", familyId: "fam-a", isPositive: true },
        { sampleId: "s3", familyId: "fam-b", isPositive: false },
        { sampleId: "s4", familyId: "fam-c", isPositive: true },
        { sampleId: "s5", familyId: "fam-d", isPositive: true },
        { sampleId: "s6", familyId: "fam-e", isPositive: false },
      ];
      const splits = splitSamplesByFamily(samples);
      // Family fam-a NEVER split across optimize/validate/holdout!
      const famASets = [splits.optimize, splits.validate, splits.holdout].filter((arr) => arr.some((x) => x.familyId === "fam-a"));
      expect(famASets).toHaveLength(1);
      const groups = (data: typeof splits) => Object.fromEntries(Object.entries(data).flatMap(([group, entries]) =>
        entries.map(({ sampleId }) => [sampleId, group])));
      const extended = splitSamplesByFamily([{ sampleId: "new", familyId: "fam-0", isPositive: true }, ...samples.toReversed(), samples[0]!]);
      expect(groups(extended)).toMatchObject(groups(splits));
      expect(extended.optimize.length + extended.validate.length + extended.holdout.length).toBe(samples.length + 1);
      expect(() => splitSamplesByFamily([...samples, { ...samples[0]!, familyId: "fam-other" }]))
        .toThrow(ErrorCode.Conflict);

      const optEngine = new SkillOptimizationEngine(sqlite.stateStore);
      const optPolicy = validateSkillOptimizationPolicy({ analyze: true, propose: true, draft_missing: true });
      const sug = await optEngine.createSuggestionOrDraft(
        {
          workspaceUid: "payments" as WorkspaceUid,
          policy: optPolicy,
          kind: "paths",
          targetSkillId: "sk-auth",
          sourceVersion: "1.0.0",
          proposedDiff: "+ - src/gateway/session/**",
          rationale: "Covers session gateway missed in shared-miss pr-1",
        },
        call,
      );
      const ver = await optEngine.recordIsolatedVerification(
        { suggestionId: sug.suggestionId, optGain: 0.25, holdoutGain: 0.07, severeMissRegression: false },
        call,
      );
      expect(ver.generalizationGap).toBe(0.18); // Exact 18 percentage points generalization gap check (T60)!
      expect(ver.status).toBe("verified_isolated");

      // Maintainer manually edits & commits -> recheck verifies exact digest!
      const committedContent = "updated SKILL.md with src/gateway/session/**";
      const recheck = await optEngine.recheckMaintainerCommit(
        { suggestionId: sug.suggestionId, actualTrustedContent: committedContent, expectedContentDigest: digestStructured({ content: committedContent }) },
        call,
      );
      expect(recheck.matched).toBe(true);
      expect(recheck.record.status).toBe("maintainer_applied_verified");
    } finally {
      sqlite.close();
    }
  });
});
