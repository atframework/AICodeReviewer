import type { ReviewFeedbackEntry } from "./review-feedback.js";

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

export function qualityLedger(namespace: string, query: Query) {
  return {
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
        candidate_result: string | null; specialist_result: string | null;
      }>(`SELECT r.scope,r.version,r.entries_json,r.recorded_at,r.pull_number,r.run_id,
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
      return { truncated: rows.length > 100, reports: rows.slice(0, 100).map(row => ({
        scope: row.scope, version: row.version, at: Number(row.recorded_at), pull: Number(row.pull_number), run: row.run_id,
        entries: JSON.parse(row.entries_json) as ReviewFeedbackEntry[],
        candidate: { state: row.candidate_state, cost: row.candidate_cost, result: row.candidate_result },
        specialist: { state: row.specialist_state, cost: row.specialist_cost, result: row.specialist_result },
      })) };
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
