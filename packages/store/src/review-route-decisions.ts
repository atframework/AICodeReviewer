import type { StoreDb } from "./database.js";

export const REVIEW_ROUTE_DECISIONS_SQL = `
  CREATE TABLE review_route_decisions (
    namespace TEXT NOT NULL,
    run_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    input_identity TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    claims_until BIGINT NOT NULL,
    decision_json TEXT,
    PRIMARY KEY (namespace, run_id)
  );
  CREATE INDEX idx_review_route_decisions_scope ON review_route_decisions(namespace, workspace_id, created_at);
`;

export const REVIEW_ROUTE_PROMOTIONS_SQL = "ALTER TABLE review_route_decisions ADD COLUMN promotion_json TEXT;";
export const REVIEW_ROUTE_INLINE_ASSESSMENTS_SQL = "ALTER TABLE review_route_decisions ADD COLUMN inline_assessment_json TEXT;";

export interface ReviewRouteDecisionKey {
  readonly runId: string;
  readonly workspaceId: string;
  readonly identity: string;
}

type Row = { readonly workspace_id: string; readonly input_identity: string; readonly decision_json: string | null;
  readonly promotion_json: string | null };

/** One initial classification per stable run. An interrupted claim is settled conservatively on recovery. */
export function createReviewRouteDecisionStore(store: StoreDb, namespace: string) {
  const now = store.kind === "sqlite" ? "CAST(unixepoch('subsec') * 1000 AS INTEGER)"
    : "FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT";
  async function query(sql: string, ...params: (string | number)[]): Promise<Row[]> {
    if (store.kind === "sqlite") return store.sqlite.prepare(sql).all(...params) as Row[];
    let i = 0;
    return (await store.pool.query<Row>(sql.replace(/\?/gu, () => `$${++i}`), params)).rows;
  }
  const serialize = (decision: object): string => {
    const json = JSON.stringify(decision);
    if (Buffer.byteLength(json) > 4_096) throw new RangeError("Review route decision exceeds its storage bound.");
    return json;
  };
  return {
    async claim(key: ReviewRouteDecisionKey, interruption: object, ttlMs = 45_000): Promise<"claimed" | "busy" | { readonly decision: unknown; readonly promotion?: unknown }> {
      const [inserted] = await query(`INSERT INTO review_route_decisions
        (namespace, run_id, workspace_id, input_identity, created_at, claims_until)
        VALUES (?, ?, ?, ?, ${now}, ${now} + ?) ON CONFLICT (namespace, run_id) DO NOTHING RETURNING workspace_id`,
      namespace, key.runId, key.workspaceId, key.identity, ttlMs);
      if (inserted) return "claimed";
      // A previous classifier may already have incurred a charge. On expiry
      // prefer complex over calling it again with an unknown receipt.
      const [interrupted] = await query(`UPDATE review_route_decisions SET decision_json = ?
        WHERE namespace = ? AND run_id = ? AND workspace_id = ? AND input_identity = ?
        AND claims_until <= ${now} AND decision_json IS NULL RETURNING decision_json`,
      serialize(interruption), namespace, key.runId, key.workspaceId, key.identity);
      if (interrupted) return { decision: JSON.parse(interrupted.decision_json!) as unknown };
      const [record] = await query("SELECT workspace_id, input_identity, decision_json, promotion_json FROM review_route_decisions WHERE namespace = ? AND run_id = ?",
        namespace, key.runId);
      if (record?.workspace_id !== key.workspaceId || record.input_identity !== key.identity) {
        throw new Error("Review route decision does not match the fixed source and configuration.");
      }
      return record.decision_json === null ? "busy" : { decision: JSON.parse(record.decision_json) as unknown,
        ...(record.promotion_json === null ? {} : { promotion: JSON.parse(record.promotion_json) as unknown }) };
    },
    async settle(key: ReviewRouteDecisionKey, decision: object): Promise<void> {
      const [record] = await query(`UPDATE review_route_decisions SET decision_json = ?
        WHERE namespace = ? AND run_id = ? AND workspace_id = ? AND input_identity = ?
        AND claims_until > ${now} AND decision_json IS NULL RETURNING decision_json`,
      serialize(decision), namespace, key.runId, key.workspaceId, key.identity);
      if (!record) throw new Error("Review classification claim expired before the decision was stored.");
    },
    async recordInlineAssessment(key: ReviewRouteDecisionKey, assessment: object): Promise<void> {
      await query(`UPDATE review_route_decisions SET inline_assessment_json = ?
        WHERE namespace = ? AND run_id = ? AND workspace_id = ? AND input_identity = ?
        AND decision_json IS NOT NULL AND inline_assessment_json IS NULL RETURNING workspace_id`,
      serialize(assessment), namespace, key.runId, key.workspaceId, key.identity);
    },
    async promote(key: ReviewRouteDecisionKey, promotion: object): Promise<boolean> {
      const [record] = await query(`UPDATE review_route_decisions SET promotion_json = ?
        WHERE namespace = ? AND run_id = ? AND workspace_id = ? AND input_identity = ?
        AND decision_json IS NOT NULL AND promotion_json IS NULL RETURNING workspace_id`,
      serialize(promotion), namespace, key.runId, key.workspaceId, key.identity);
      return record !== undefined;
    },
  };
}
