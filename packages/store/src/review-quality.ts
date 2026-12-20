import { contentHashOf } from "@aicr/core";
import type { FindingSnapshot, ReviewFeedbackEntry } from "./review-feedback.js";

export const REVIEW_QUALITY_SQL = `
  ALTER TABLE review_feedback_reports ADD COLUMN recorded_at BIGINT;
  ALTER TABLE review_feedback_reports ADD COLUMN pull_number BIGINT;
  ALTER TABLE review_feedback_reports ADD COLUMN run_id TEXT;
  ALTER TABLE review_feedback_events ADD COLUMN im_sequence BIGINT;
  CREATE UNIQUE INDEX idx_feedback_im_sequence ON review_feedback_events(namespace, scope, im_sequence)
    WHERE im_sequence IS NOT NULL;
  CREATE INDEX idx_feedback_recent ON review_feedback_reports(namespace, recorded_at, scope);
  CREATE INDEX idx_feedback_reference_scope ON review_feedback_references(namespace, project, scope, version);
  CREATE TABLE review_quality_pairs (
    namespace TEXT NOT NULL, scope TEXT NOT NULL, pair_key TEXT NOT NULL, revision INTEGER NOT NULL,
    operation_id TEXT NOT NULL, actor TEXT NOT NULL, verdict TEXT NOT NULL, recorded_at BIGINT NOT NULL,
    PRIMARY KEY(namespace, scope, pair_key, revision), UNIQUE(namespace, operation_id)
  );
  CREATE TABLE review_quality_decisions (
    namespace TEXT NOT NULL, scope TEXT NOT NULL, version TEXT NOT NULL, reference TEXT NOT NULL,
    revision INTEGER NOT NULL, operation_id TEXT NOT NULL, evidence TEXT NOT NULL,
    actor TEXT NOT NULL, verdict TEXT NOT NULL, suggestion TEXT NOT NULL, recorded_at BIGINT NOT NULL,
    PRIMARY KEY(namespace, scope, version, reference, revision),
    UNIQUE(namespace, operation_id),
    FOREIGN KEY(namespace, scope, version) REFERENCES review_feedback_reports(namespace, scope, version) ON DELETE CASCADE
  );
`;

export const RUN_AUDITS_SQL = `
  CREATE TABLE review_run_audits (
    namespace TEXT NOT NULL, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, actor TEXT NOT NULL, evidence TEXT NOT NULL, recorded_at BIGINT NOT NULL,
    confirmed INTEGER, false_positive INTEGER, missed INTEGER,
    PRIMARY KEY(namespace, workspace_id, run_id, revision)
  );
  CREATE INDEX idx_run_audit_source ON review_runs(workspace_id, finished_at DESC, id DESC) WHERE status='succeeded';
  CREATE INDEX idx_run_audit_cleanup ON review_run_audits(run_id);
`;

export interface AuditSource {
  id: string; finished: number; head: string | null; reported: number; revision: number;
}
export interface AuditCounts { confirmed: number; falsePositive: number; missed: number }

// A completed clean review skips publication. Other skips do not prove that any review took place.
const eligible = `(r.status='succeeded' OR (r.status='skipped' AND r.problem_count=0
    AND r.skip_reason IN ('lgtm','no_problems_suppressed'))) AND NOT r.history_pruned AND r.workspace_id=?
  AND EXISTS (SELECT 1 FROM projects p WHERE p.id=r.project_id AND p.workspace_id=r.workspace_id AND p.deleted_at IS NULL)`;

function auditEvidence(namespace: string, workspace: string, row: AuditSource) {
  return contentHashOf([namespace, workspace, row.id, row.finished, row.head, row.reported]);
}

// Older workers stored agent deadlines under "failed". Expose a category, never the error text.
function incidentReason(status: string, error: string | null) {
  if (status === "timeout" || /^(?:Built-in agent|Agent [\w.-]+) timed out after \d+ms\b/iu.test(error ?? "")) return "timeout";
  if (/^Agent [\w.-]+ exited with code \d+\b/iu.test(error ?? "")) return "agent_exit";
  return error === "interrupted by restart" ? "restart" : "other";
}

// Keep model text, source paths and arbitrary stored errors out of the quality API.
function blindResult(state: string, raw: string | null) {
  if (["queued", "claimed", "started"].includes(state)) return { state: "pending" };
  try {
    const data = JSON.parse(raw ?? "null");
    const detail = {
      ...(typeof data?.sampleRate === "number" && data.sampleRate >= 0 && data.sampleRate <= 1 ? { sampleRate: data.sampleRate } : {}),
      ...(Number.isSafeInteger(data?.durationMs) && data.durationMs >= 0 ? { durationMs: data.durationMs } : {}),
      ...(Number.isSafeInteger(data?.rows) && data.rows > 0 ? { rows: data.rows } : {}),
      ...(typeof data?.modelChain === "string" && /^[^\p{Cc}]{1,256}$/u.test(data.modelChain) ? { modelChain: data.modelChain } : {}),
      ...(typeof data?.model === "string" && /^[\w.\-:/]{1,256}$/u.test(data.model) ? { model: data.model } : {}),
    };
    const reason = data?.assessment?.reason ?? data?.reason;
    if (["unavailable_rows", "insufficient", "invalid_output", "request_failed", "timeout", "cancelled", "disabled",
      "unavailable_source", "unpriced_model", "shadow_budget", "shadow_timeout", "shadow_interrupted", "shadow_expired",
      "shadow_failure"].includes(reason)) return { ...detail, state: "unknown", reason: String(reason) };
    if (data?.state === "reviewed" && Array.isArray(data.locations) && data.locations.length <= 8) {
      const locations: { fileNumber: number; line: number; category: string; additional: boolean }[] = [];
      for (const item of data.locations) {
        if (!Number.isSafeInteger(item.fileNumber) || item.fileNumber <= 0 || !Number.isSafeInteger(item.line) || item.line <= 0 ||
            !["correctness", "security", "performance", "reliability"].includes(item.category) ||
            typeof item.additional !== "boolean") return { state: "unknown" };
        locations.push({ fileNumber: item.fileNumber, line: item.line, category: item.category, additional: item.additional });
      }
      return { ...detail, state: "reviewed", locations, findings: locations.length, additional: locations.filter(v => v.additional).length };
    }
  } catch { /* Missing or corrupt records are never treated as clean. */ }
  return { state: "unknown" };
}

function runAudits(namespace: string, query: Query, postgres: boolean) {
  return {
    async auditWindow(workspace: string, now: number) {
      const since = now - 30 * 86400_000;
      const result = await query<{ id: string; finished_at: number | string; head_sha: string | null; problem_count: number;
        revision: number | null; evidence: string | null; confirmed: number | null; false_positive: number; missed: number;
        provider_model: string | null; specialist: string | null;
        blind: string | null; blind_result: string | null; blind_cost: number | string | null }>(
        `SELECT r.id,r.finished_at,r.head_sha,r.problem_count,r.provider_model,j.run_id AS specialist,
           ai.state AS blind,ai.assessment_json AS blind_result,ai.cost_micros AS blind_cost,
           a.revision,a.evidence,a.confirmed,a.false_positive,a.missed
         FROM review_runs r LEFT JOIN review_run_audits a ON a.namespace=? AND a.workspace_id=r.workspace_id AND a.run_id=r.id
           AND a.revision=(SELECT MAX(b.revision) FROM review_run_audits b
             WHERE b.namespace=a.namespace AND b.workspace_id=a.workspace_id AND b.run_id=a.run_id)
         LEFT JOIN specialist_shadow_jobs j ON j.namespace=? AND j.workspace_id=r.workspace_id AND j.run_id=r.id
         LEFT JOIN blind_audit_jobs ai ON ai.namespace=? AND ai.workspace_id=r.workspace_id AND ai.run_id=r.id
         WHERE ${eligible} AND r.finished_at BETWEEN ? AND ? ORDER BY r.finished_at DESC,r.id DESC LIMIT 101`,
        [namespace, namespace, namespace, workspace, since, now]);
      const rows = result.slice(0, 100).map(row => {
        const source = { id: row.id, finished: Number(row.finished_at), head: row.head_sha, reported: row.problem_count,
          revision: row.revision ?? 0 };
        const evidence = auditEvidence(namespace, workspace, source);
        const counts = row.evidence === evidence && row.confirmed !== null
          ? { confirmed: row.confirmed, falsePositive: row.false_positive, missed: row.missed } : null;
        return { ...source, evidence, counts, model: row.provider_model, specialist: row.specialist !== null,
          ...(row.blind ? { blindAudit: { ...blindResult(row.blind, row.blind_result),
            costMicros: row.blind_cost == null ? null : Number(row.blind_cost) } } : {}) };
      });
      // A finding mirrored to several destinations counts once. Only current, explicit replies count.
      const feedback = new Map<string, { received: Set<string>; incorrect: Set<string> }>();
      if (rows.length) {
        const payload = postgres ? "e.payload_json::jsonb" : "e.payload_json";
        const reference = `(${payload} ->> 'statement')='false_positive' AND (${payload} -> 'references' ->> 0)=f.reference`;
        const claims = await query<{ run_id: string; remote_id: string; reference: string; flagged: number }>(
          `SELECT DISTINCT r.run_id,r.remote_id,f.reference,CASE WHEN e.operation IS NULL THEN 0 ELSE 1 END AS flagged FROM review_feedback_reports r
           JOIN review_feedback_references f USING(namespace,scope,version)
           LEFT JOIN review_feedback_events e ON e.namespace=r.namespace AND e.scope=r.scope
             AND e.operation='record' AND ${reference}
           WHERE r.namespace=? AND r.run_id IN (${rows.map(() => "?").join(",")}) AND r.remote_id LIKE 'reply:%'`, [namespace, ...rows.map(row => row.id)]);
        for (const claim of claims) {
          if (claim.remote_id !== "reply:" + contentHashOf([workspace, claim.run_id])) continue;
          const set = feedback.get(claim.run_id) ?? { received: new Set<string>(), incorrect: new Set<string>() };
          set.received.add(claim.reference);
          if (claim.flagged) set.incorrect.add(claim.reference);
          feedback.set(claim.run_id, set);
        }
      }
      // Failures are investigation leads. Never allow a failed run to enter a recall denominator.
      const incidents = await query<{ id: string; status: string; error_prefix: string | null; finished_at: number | string; provider_model: string | null }>(
        `SELECT r.id,r.status,r.finished_at,r.provider_model,substr(r.error,1,128) AS error_prefix FROM review_runs r JOIN projects p
           ON p.id=r.project_id AND p.workspace_id=r.workspace_id AND p.deleted_at IS NULL
         WHERE r.status IN ('failed','timeout') AND NOT r.history_pruned AND r.workspace_id=?
           AND r.finished_at BETWEEN ? AND ? ORDER BY r.finished_at DESC,r.id DESC LIMIT 21`, [workspace, since, now]);
      return { since, until: now, truncated: result.length > rows.length,
        rows: rows.map(row => ({ ...row, userFalsePositive: feedback.get(row.id)?.incorrect.size ?? 0,
          replyFindings: feedback.get(row.id)?.received.size ?? 0 })), incidentsTruncated: incidents.length > 20,
        incidents: incidents.slice(0, 20).map(r => ({ id: r.id, status: r.status,
          reason: incidentReason(r.status, r.error_prefix), finished: Number(r.finished_at), model: r.provider_model })) };
    },
    async recordAudit(workspace: string, row: AuditSource, actor: string, counts: AuditCounts | null) {
      if (counts && (Object.values(counts).some(n => !Number.isSafeInteger(n) || n < 0 || n > 2147483647) ||
        counts.confirmed + counts.falsePositive > row.reported)) return false;
      const inserted = await query<{ revision: number }>(`INSERT INTO review_run_audits
        (namespace,workspace_id,run_id,revision,actor,evidence,recorded_at,confirmed,false_positive,missed)
        SELECT ?,r.workspace_id,r.id,?,?,?,?,?,?,? FROM review_runs r WHERE ${eligible} AND r.id=? AND r.finished_at=?
          AND COALESCE(r.head_sha,'')=? AND r.problem_count=? AND COALESCE((SELECT MAX(revision) FROM review_run_audits
            WHERE namespace=? AND workspace_id=r.workspace_id AND run_id=r.id),0)=?
        ON CONFLICT DO NOTHING RETURNING revision`,
      [namespace, row.revision + 1, actor, auditEvidence(namespace, workspace, row), Date.now(), counts?.confirmed ?? null,
        counts?.falsePositive ?? null, counts?.missed ?? null, workspace, row.id, row.finished, row.head ?? "", row.reported,
        namespace, row.revision]);
      return inserted.length === 1;
    },
  };
}

export const REVIEW_PUBLICATIONS_SQL = `
  CREATE TABLE review_quality_publications (
    namespace TEXT NOT NULL, scope TEXT NOT NULL, version TEXT NOT NULL, reference TEXT NOT NULL,
    revision INTEGER NOT NULL, operation_id TEXT NOT NULL, actor TEXT NOT NULL, recorded_at BIGINT NOT NULL,
    kind TEXT NOT NULL, previous_version TEXT NOT NULL, previous_ref TEXT NOT NULL,
    pair_key TEXT NOT NULL, pair_revision INTEGER NOT NULL,
    PRIMARY KEY(namespace, scope, version, reference, revision),
    UNIQUE(namespace, operation_id),
    FOREIGN KEY(namespace, scope, version) REFERENCES review_feedback_reports(namespace, scope, version) ON DELETE CASCADE
  );
  CREATE INDEX idx_quality_publication_version ON review_quality_publications(namespace, version);
`;

export const publicationKinds = ["new", "duplicate", "recurrence", "retained", "mirror", "withdraw"] as const;
export interface PublicationDecision {
  scope: string; version: string; reference: string; revision: number; actor: string;
  operationId: string; kind: typeof publicationKinds[number];
  link?: { version: string; reference: string; revision: number };
}

export function findingPairKey(a: { version: string; reference: string }, b: { version: string; reference: string }) {
  const first = [a.version, a.reference];
  const second = [b.version, b.reference];
  return contentHashOf(a.version < b.version ? [first, second] : [second, first]);
}

export const qualityVerdicts = ["confirmed", "false_positive", "by_design", "accepted_risk", "unknown", "withdraw"] as const;
export const qualitySuggestions = ["supported", "harmful", "unverified"] as const;
export interface QualityDecision {
  scope: string; version: string; reference: string; revision: number; evidence: string; actor: string;
  operationId: string; verdict: typeof qualityVerdicts[number]; suggestion: typeof qualitySuggestions[number];
}

type Query = <T extends object>(sql: string, params: readonly (string | number | null)[]) => Promise<T[]>;
type DecisionRow = Pick<QualityDecision, "reference" | "revision" | "evidence" | "verdict" | "suggestion" | "version"> & {
  recorded_at: number | string;
};

type ReadSnapshot = (raw: string | null, entries: ReviewFeedbackEntry[], version: string) =>
  (FindingSnapshot & { entries: ReviewFeedbackEntry[]; version: string }) | undefined;

export function qualityLedger(namespace: string, query: Query, readSnapshot: ReadSnapshot, postgres: boolean) {
  return {
    ...runAudits(namespace, query, postgres),
    async pair(scope: string, pairKey: string) {
      const [row] = await query<{ revision: number; verdict: string }>(
        `SELECT revision,verdict FROM review_quality_pairs WHERE namespace=? AND scope=? AND pair_key=?
         ORDER BY revision DESC LIMIT 1`, [namespace, scope, pairKey]);
      return row ?? { revision: 0, verdict: "unknown" };
    },
    async judgePair(scope: string, pairKey: string, actor: string,
      input: { revision: number; operationId: string; relation: "same" | "different" | "unknown" }) {
      const { revision, operationId, relation } = input;
      const params = [namespace, scope, pairKey, revision + 1, operationId, actor, relation];
      const inserted = await query(`INSERT INTO review_quality_pairs
        (namespace,scope,pair_key,revision,operation_id,actor,verdict,recorded_at) SELECT ?,?,?,?,?,?,?,?
        WHERE (SELECT COALESCE(MAX(revision),0) FROM review_quality_pairs WHERE namespace=? AND scope=? AND pair_key=?)=?
        ON CONFLICT DO NOTHING RETURNING revision`, [...params, Date.now(), namespace, scope, pairKey, revision]);
      if (inserted.length) return true;
      return !!(await query(`SELECT revision FROM review_quality_pairs WHERE namespace=? AND scope=? AND pair_key=?
        AND revision=? AND operation_id=? AND actor=? AND verdict=?`, params)).length;
    },
    async qualityReports(project: string, workspace: string, since: number, scope?: string) {
      const rows = await query<{
        scope: string; version: string; entries_json: string; recorded_at: number | string; pull_number: number | string;
        run_id: string; candidate_cost: number | string | null; candidate_state: string | null;
        specialist_cost: number | string | null; specialist_state: string | null;
        candidate_result: string | null; specialist_result: string | null; occurrences_json: string | null;
      }>(`SELECT r.scope,r.version,r.entries_json,r.recorded_at,r.pull_number,r.run_id,r.occurrences_json,
        c.cost_micros AS candidate_cost,c.state AS candidate_state,c.assessment_json AS candidate_result,
        s.cost_micros AS specialist_cost,s.state AS specialist_state,s.assessment_json AS specialist_result
        FROM review_feedback_reports r
        LEFT JOIN candidate_shadow_jobs c ON c.namespace=r.namespace AND c.run_id=r.run_id AND c.workspace_id=?
        LEFT JOIN specialist_shadow_jobs s ON s.namespace=r.namespace AND s.run_id=r.run_id AND s.workspace_id=?
        WHERE r.namespace=? AND r.remote_id IS NOT NULL AND r.recorded_at>=? AND r.pull_number IS NOT NULL
        ${scope ? "AND r.scope=?" : ""}
        AND EXISTS (SELECT 1 FROM review_feedback_references f WHERE f.namespace=r.namespace AND f.project=?
          AND f.scope=r.scope AND f.version=r.version)
        ORDER BY r.recorded_at DESC,r.version DESC LIMIT 101`,
      [workspace, workspace, namespace, since, ...(scope ? [scope] : []), project]);
      return { truncated: rows.length > 100, reports: rows.slice(0, 100).map(row => {
        const entries = JSON.parse(row.entries_json) as ReviewFeedbackEntry[];
        return {
          scope: row.scope, version: row.version, at: Number(row.recorded_at), pull: Number(row.pull_number), run: row.run_id,
          entries, snapshot: readSnapshot(row.occurrences_json, entries, row.version),
          candidate: { state: row.candidate_state, cost: row.candidate_cost, result: row.candidate_result },
          specialist: { state: row.specialist_state, cost: row.specialist_cost, result: row.specialist_result },
        };
      }) };
    },
    async classifyPublication(project: string, input: PublicationDecision) {
      const { scope, version, reference, revision, operationId, actor, kind, link } = input;
      const linked = kind === "duplicate" || kind === "recurrence" || kind === "retained";
      if (!publicationKinds.includes(kind) || linked !== !!link || !Number.isSafeInteger(revision) ||
          revision < 0 || revision >= 2147483647 || (link && (link.version === version || link.reference === reference ||
          !Number.isSafeInteger(link.revision) || link.revision < 1))) return false;
      const key = link ? findingPairKey(input, link) : "";
      const params = [namespace, scope, version, reference, revision + 1, operationId, actor, kind,
        link?.version ?? "", link?.reference ?? "", key, link?.revision ?? 0];
      // Fence both the publication and the exact human identity decision in the INSERT.
      const inserted = await query(`INSERT INTO review_quality_publications
        (namespace,scope,version,reference,revision,operation_id,actor,kind,previous_version,previous_ref,pair_key,pair_revision,recorded_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (
          SELECT 1 FROM review_feedback_reports r JOIN review_feedback_references f USING(namespace,scope,version)
          WHERE r.namespace=? AND r.scope=? AND r.version=? AND f.project=? AND f.reference=?
          AND r.remote_id IS NOT NULL AND r.recorded_at IS NOT NULL AND r.pull_number IS NOT NULL
          ${link ? `AND EXISTS (
            SELECT 1 FROM review_feedback_reports old JOIN review_feedback_references prev USING(namespace,scope,version)
            WHERE old.namespace=r.namespace AND old.scope=r.scope AND old.version=? AND prev.project=f.project
            AND prev.reference=? AND old.remote_id IS NOT NULL AND old.pull_number=r.pull_number AND old.recorded_at<r.recorded_at)
          AND (SELECT CASE WHEN verdict='same' THEN revision ELSE 0 END FROM review_quality_pairs
            WHERE namespace=r.namespace AND scope=r.scope AND pair_key=? ORDER BY revision DESC LIMIT 1)=?` : ""})
        AND (SELECT COALESCE(MAX(revision),0) FROM review_quality_publications
          WHERE namespace=? AND scope=? AND version=? AND reference=?)=?
        ON CONFLICT DO NOTHING RETURNING revision`,
      [...params, Date.now(), namespace, scope, version, project, reference,
        ...(link ? [link.version, link.reference, key, link.revision] : []), namespace, scope, version, reference, revision]);
      if (inserted.length) return true;
      return !!(await query(`SELECT revision FROM review_quality_publications WHERE namespace=? AND scope=? AND version=?
        AND reference=? AND revision=? AND operation_id=? AND actor=? AND kind=? AND previous_version=? AND previous_ref=?
        AND pair_key=? AND pair_revision=?`, params)).length;
    },
    async publications(versions: readonly string[]) {
      if (!versions.length) return [];
      return query<Pick<PublicationDecision, "scope" | "version" | "reference" | "revision" | "kind"> &
        { previous_ref: string; stale: number }>(`SELECT scope,version,reference,revision,kind,previous_ref,
        CASE WHEN pair_revision=0 THEN 0 WHEN
          (SELECT CASE WHEN verdict='same' THEN revision ELSE 0 END FROM review_quality_pairs p
            WHERE p.namespace=d.namespace AND p.scope=d.scope AND p.pair_key=d.pair_key ORDER BY revision DESC LIMIT 1)=pair_revision
          AND EXISTS (SELECT 1 FROM review_feedback_reports r WHERE r.namespace=d.namespace AND r.scope=d.scope
            AND r.version=d.previous_version AND r.remote_id IS NOT NULL) THEN 0 ELSE 1 END AS stale
        FROM (SELECT *, ROW_NUMBER() OVER(PARTITION BY scope,version,reference ORDER BY revision DESC) AS rank_no
          FROM review_quality_publications WHERE namespace=? AND version IN (${versions.map(() => "?").join(",")})
        ) d WHERE rank_no=1`, [namespace, ...versions]);
    },
    async decisions(versions: readonly string[]) {
      if (!versions.length) return [];
      return query<DecisionRow & { scope: string }>(`SELECT scope, version, reference, revision, evidence, verdict, suggestion, recorded_at FROM (
        SELECT *, ROW_NUMBER() OVER(PARTITION BY scope,version,reference ORDER BY revision DESC) AS rank_no
        FROM review_quality_decisions WHERE namespace=? AND version IN (${versions.map(() => "?").join(",")})
      ) d WHERE rank_no=1`, [namespace, ...versions]);
    },
    async decide(input: QualityDecision) {
      const { scope, version, reference, revision, operationId, evidence, actor, verdict, suggestion } = input;
      if (![scope, version, evidence, actor].every(value => /^[0-9a-f]{64}$/u.test(value)) ||
          !/^F-[0-9A-F]{16}$/u.test(reference) || !/^[0-9a-f-]{36}$/u.test(operationId) ||
          !Number.isSafeInteger(revision) || revision < 0 || revision >= 2147483647 ||
          !qualityVerdicts.includes(verdict) || !qualitySuggestions.includes(suggestion) ||
          (verdict === "withdraw" && suggestion !== "unverified")) throw new Error("Invalid quality decision");
      const params = [namespace, scope, version, reference, revision + 1, operationId, evidence, actor, verdict, suggestion];
      // The unique revision fences concurrent writers. Replaying a completed operation is idempotent.
      const rows = await query(`INSERT INTO review_quality_decisions
        (namespace,scope,version,reference,revision,operation_id,evidence,actor,verdict,suggestion,recorded_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (
          SELECT 1 FROM review_feedback_reports r JOIN review_feedback_references f
          USING(namespace,scope,version) WHERE r.namespace=? AND r.scope=? AND r.version=? AND f.reference=?
          AND r.remote_id IS NOT NULL)
        AND (SELECT COALESCE(MAX(revision),0) FROM review_quality_decisions
          WHERE namespace=? AND scope=? AND version=? AND reference=?)=?
        ON CONFLICT DO NOTHING RETURNING revision`,
      [...params, Date.now(), namespace, scope, version, reference, namespace, scope, version, reference, revision]);
      if (rows.length) return true;
      const replay = await query(`SELECT revision FROM review_quality_decisions WHERE namespace=? AND scope=? AND version=?
        AND reference=? AND revision=? AND operation_id=? AND evidence=? AND actor=? AND verdict=? AND suggestion=?`, params);
      return replay.length === 1;
    },
  };
}
