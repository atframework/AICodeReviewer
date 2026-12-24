import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createBillionContextPlugin } from "@aicr/plugin-context-billion-context";
import {
  BUILTIN_SPECIALIST_ROLES,
  createDagPlanner,
  createRootCauseJoiner,
  evaluateMatchExpr,
  executeSpecialistPlan,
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
import { DEFAULT_SKILL_ROUTE_CONFIG } from "@aicr/plugin-sdk/skills";
import { createSqliteStorageBundle } from "@aicr/plugin-storage-sqlite";
import {
  createControlledWebSearchTool,
  createGovernedMcpConnector,
} from "@aicr/plugin-tools-search-and-mcp";

import {
  buildSeparatedSkillCatalogs,
  createInMemorySummaryRetentionBackend,
  ManualSkillInvocationManager,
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

  it("Specialists (T02, T03): 9 roles + 4 subagents, 3-valued logic, concurrent fan-out, required failure blocks publish, optional continues, blind verify", async () => {
    expect(BUILTIN_SPECIALIST_ROLES).toHaveLength(9);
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

    // Run 1: migration (required) succeeds, recovery (parallel) fails -> NOT blocked, recovery recorded in uncoveredScopes; shadow isolated!
    const executedIds: string[] = [];
    const run1 = await executeSpecialistPlan({
      plan,
      maxParallel: 3,
      runNode: async (node) => {
        executedIds.push(node.nodeId);
        if (node.roleId === "recovery") throw new Error("timeout");
        return {
          roleId: node.roleId,
          state: "completed",
          findings: [
            {
              id: `f-${node.roleId}`,
              roleId: node.roleId,
              file: "migrations/002_drop_col.sql",
              line: 3,
              severity: "high",
              mechanism: "column_drop_breaks_readers",
              claim: "Dropping column breaks active readers",
              evidenceRefs: ["migrations/002_drop_col.sql:3"],
              rootCauseKey: "drop-col-users",
            },
          ],
          counterEvidence: [],
          uncoveredScopes: [],
        };
      },
    });
    expect(run1.blockedByRequiredFailure).toHaveLength(0);
    expect(run1.uncoveredScopes).toContain("specialist:recovery");
    expect(run1.shadowReports).toHaveLength(1);
    expect(run1.formalReports).toHaveLength(2);

    // Run 2: retry ONLY failed node when completed siblings are preserved (T02)
    const completedMap = new Map([["spec:migration", run1.formalReports.find((r) => r.roleId === "migration")!]]);
    const retriedNodes: string[] = [];
    await executeSpecialistPlan({
      plan,
      maxParallel: 2,
      completedNodeReports: completedMap,
      runNode: async (node) => {
        retriedNodes.push(node.nodeId);
        return { roleId: node.roleId, state: "completed", findings: [], counterEvidence: [], uncoveredScopes: [] };
      },
    });
    expect(retriedNodes).not.toContain("spec:migration"); // Already-succeeded sibling NOT re-run!

    // Required failure MUST block publish!
    const runBlocked = await executeSpecialistPlan({
      plan,
      maxParallel: 2,
      runNode: async (node) => ({
        roleId: node.roleId,
        state: node.roleId === "migration" ? "timed_out" : "completed",
        findings: [],
        counterEvidence: [],
        uncoveredScopes: [],
      }),
    });
    expect(runBlocked.blockedByRequiredFailure).toEqual(["migration"]);

    // Blind independent verifier receives NO roleId / role count metadata!
    let sawRoleIdInVerifier = false;
    const joiner = createRootCauseJoiner({
      verifyEvidence: async (blind) => {
        if ("roleId" in (blind as Record<string, unknown>)) sawRoleIdInVerifier = true;
        return { verdict: "confirmed", reasonCode: "code_confirmed", evidenceRefs: blind.evidenceRefs };
      },
    });
    const groups = await joiner.group(run1.formalReports, call);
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

      const act = await manualMgr.invokeManual(
        {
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
        },
        call,
      );
      expect(await manualMgr.isActivationValid({ invocationId: act.invocationId, executionId: "exec-1", nodeId: "primary" }, call)).toBe(true);
      expect(await manualMgr.isActivationValid({ invocationId: act.invocationId, executionId: "exec-fork", nodeId: "primary" }, call)).toBe(false);
      await manualMgr.revokeActivation(act.invocationId, call);
      expect(await manualMgr.isActivationValid({ invocationId: act.invocationId, executionId: "exec-1", nodeId: "primary" }, call)).toBe(false);

      // 4. Workspace-private summaries + immediate revocation & multi-backend verified purge (T33, T40, T41)
      const sumMgr = new WorkspaceSkillSummaryManager(sqlite.stateStore);
      const authBody = "Line 1: Verify tenant_id check.\nLine 2: Skip pure comment edits.\n";
      // Manual-only skill rejected from summary publishing!
      await expect(
        sumMgr.publishSummary(
          { workspaceUid: "payments" as WorkspaceUid, scopeUid: "repo", skill: manualSkill, bodyMarkdown: "x", sourceGeneration: 1, locale: "en", hints: { summary: "x", applicableConditions: [], nonApplicableConditions: [], keywords: [], lineCitations: [], sourceVersion: "1" } },
          call,
        ),
      ).rejects.toThrow(ErrorCode.Denied);

      const idxKeys = new Set(["payments:repo:sk-auth:v1", "game:repo:sk-auth:v1"]);
      await sumMgr.publishSummary(
        {
          workspaceUid: "payments" as WorkspaceUid,
          scopeUid: "repo",
          skill: authSkill,
          bodyMarkdown: authBody,
          sourceGeneration: 1,
          locale: "en",
          hints: { summary: "Verify tenant_id", applicableConditions: ["auth"], nonApplicableConditions: ["comment only"], keywords: ["tenant_id"], lineCitations: [{ claim: "tenant_id", lineStart: 1, lineEnd: 1 }], sourceVersion: "1" },
        },
        call,
      );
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
      expect(await sumMgr.readActiveSummary({ workspaceUid: "payments" as WorkspaceUid, scopeUid: "repo", skillUid: "sk-auth", expectedSourceGen: 1 }, call)).toBeNull();
      expect(await sumMgr.readActiveSummary({ workspaceUid: "game" as WorkspaceUid, scopeUid: "repo", skillUid: "sk-auth", expectedSourceGen: 1 }, makeCall("game" as WorkspaceUid))).not.toBeNull();
      expect(idxKeys.has("game:repo:sk-auth:v1")).toBe(true);
      expect(idxKeys.has("payments:repo:sk-auth:v1")).toBe(false);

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
      expect(ablated.activeIds).toEqual(["sk-dep"]);
      expect(ablated.recallDrop).toBeCloseTo(0.6);

      // 6. Suggestion & Draft-Only Self-Improvement Engine (T57-T65)
      expect(() => validateSkillOptimizationPolicy({ auto_apply: true })).toThrow(ErrorCode.Denied);
      expect(() => validateSkillOptimizationPolicy({ auto_commit: true })).toThrow(ErrorCode.Denied);

      const splits = splitSamplesByFamily([
        { sampleId: "s1", familyId: "fam-a", isPositive: true },
        { sampleId: "s2", familyId: "fam-a", isPositive: true },
        { sampleId: "s3", familyId: "fam-b", isPositive: false },
        { sampleId: "s4", familyId: "fam-c", isPositive: true },
        { sampleId: "s5", familyId: "fam-d", isPositive: true },
        { sampleId: "s6", familyId: "fam-e", isPositive: false },
      ]);
      // Family fam-a NEVER split across optimize/validate/holdout!
      const famASets = [splits.optimize, splits.validate, splits.holdout].filter((arr) => arr.some((x) => x.familyId === "fam-a"));
      expect(famASets).toHaveLength(1);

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
