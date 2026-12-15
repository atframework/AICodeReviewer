import type { StoreDb } from "./database.js";

export const REVIEW_FEEDBACK_SQL = `
  CREATE TABLE review_feedback_reports (
    namespace TEXT NOT NULL, scope TEXT NOT NULL, version TEXT NOT NULL,
    entries_json TEXT NOT NULL, remote_id TEXT,
    PRIMARY KEY (namespace, scope, version)
  );
  CREATE TABLE review_feedback_events (
    namespace TEXT NOT NULL, scope TEXT NOT NULL, message_key TEXT NOT NULL,
    version BIGINT NOT NULL, operation TEXT NOT NULL, payload_json TEXT NOT NULL,
    PRIMARY KEY (namespace, scope, message_key),
    CHECK (operation IN ('record', 'withdraw', 'delete'))
  );
`;

export const IM_FEEDBACK_SQL = `
  CREATE TABLE review_feedback_references (
    namespace TEXT NOT NULL, project TEXT NOT NULL, reference TEXT NOT NULL,
    scope TEXT NOT NULL, version TEXT NOT NULL,
    PRIMARY KEY (namespace, project, reference, scope, version),
    FOREIGN KEY (namespace, scope, version) REFERENCES review_feedback_reports(namespace, scope, version) ON DELETE CASCADE
  );
  ALTER TABLE review_feedback_events ADD COLUMN im_key TEXT;
  CREATE UNIQUE INDEX review_feedback_im_key ON review_feedback_events(namespace, im_key) WHERE im_key IS NOT NULL;
`;

export interface ReviewFeedbackEntry {
  readonly findingId: string;
  readonly reference: string;
  readonly fingerprint: string;
}

export const feedbackLabels = ["false_positive", "confirmed", "fixed", "missed", "harmful_suggestion", "needs_review"] as const;
export interface ReviewFeedbackEvent {
  readonly scope: string;
  readonly messageKey: string;
  readonly version: number;
  readonly operation: "record" | "withdraw" | "delete";
  readonly statement?: typeof feedbackLabels[number];
  readonly references: readonly string[];
  readonly parent?: string;
  readonly principals?: readonly string[];
  readonly imGrant?: string;
  readonly analysisDigest?: string;
}

const hash = /^[a-f0-9]{64}$/u;
const remote = /^[1-9]\d{0,19}$/u;
const ref = /^F-[A-Z0-9]{6,16}$/u;

function encodeEntries(entries: readonly ReviewFeedbackEntry[]) {
  if (!entries.length || new Set(entries.map(entry => entry.reference)).size !== entries.length) {
    throw new Error("Expected distinct feedback references");
  }
  return JSON.stringify(entries.map(({ findingId, reference, fingerprint }) => {
    if (!hash.test(findingId) || !hash.test(fingerprint) || !ref.test(reference)) throw new Error("Invalid feedback entry");
    return { findingId, reference, fingerprint };
  }));
}

function encodePayload({ operation, statement, references, parent, principals, imGrant, analysisDigest }: ReviewFeedbackEvent) {
  if (operation !== "record") return "{}";
  if (!statement || !feedbackLabels.includes(statement) || references.some(value => !ref.test(value)) ||
      (principals && (principals.length !== 2 || principals.some(key => !hash.test(key)))) ||
      (parent !== undefined && !remote.test(parent))) throw new Error("Invalid feedback payload");
  if (analysisDigest !== undefined && (!hash.test(analysisDigest) || imGrant || statement !== "needs_review")) {
    throw new Error("Invalid feedback analysis digest");
  }
  return JSON.stringify({ statement, references: [...new Set(references)].sort(), parent, principals, imGrant });
}

export function createReviewFeedbackStore(store: StoreDb, namespace: string) {
  if (!namespace.trim()) throw new Error("Expected feedback namespace");
  async function query<Row extends object>(sql: string, params: readonly (string | number)[]): Promise<Row[]> {
    if (store.kind === "sqlite") return store.sqlite.prepare(sql).all(...params) as Row[];
    let index = 0;
    const request = { text: sql.replace(/\?/gu, () => `$${++index}`), values: [...params], query_timeout: 5000 };
    return (await store.pool.query<Row>(request)).rows;
  }

  return {
    namespace,
    async reserve(scope: string, version: string, entries: readonly ReviewFeedbackEntry[]) {
      if (!hash.test(scope) || !hash.test(version)) throw new Error("Invalid feedback report identity");
      const encoded = encodeEntries(entries);
      const key = [namespace, scope, version];
      const inserted = await query(`INSERT INTO review_feedback_reports (namespace, scope, version, entries_json)
        VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING version`, [...key, encoded]);
      if (inserted.length) return "reserved" as const;
      const [previous] = await query<{ entries_json: string; remote_id: string | null }>(
        "SELECT entries_json, remote_id FROM review_feedback_reports WHERE namespace=? AND scope=? AND version=?", key);
      if (previous?.entries_json !== encoded) throw new Error("Feedback report changed during retry");
      return previous.remote_id ? { remoteId: previous.remote_id } : "pending" as const;
    },
    async confirm(scope: string, version: string, remoteId: string, project?: string) {
      if (!remote.test(remoteId)) return false;
      if (project) {
        if (!hash.test(project)) throw new Error("Invalid feedback project");
        // Index only the immutable reserved entries. The lookup joins the confirmed receipt,
        // so a crash before the final UPDATE cannot make a pending report addressable.
        const entries = store.kind === "postgres"
          ? "jsonb_array_elements(r.entries_json::jsonb) AS e(value)"
          : "json_each(r.entries_json) AS e";
        await query(`INSERT INTO review_feedback_references(namespace, project, reference, scope, version)
          SELECT r.namespace, ?, e.value ->> 'reference', r.scope, r.version FROM review_feedback_reports r, ${entries}
          WHERE r.namespace=? AND r.scope=? AND r.version=? AND r.remote_id IS NULL
          ON CONFLICT DO NOTHING RETURNING reference`, [project, namespace, scope, version]);
      }
      const updated = await query(`UPDATE review_feedback_reports SET remote_id=?
        WHERE namespace=? AND scope=? AND version=? AND (remote_id IS NULL OR remote_id=?) RETURNING version`,
      [remoteId, namespace, scope, version, remoteId]);
      return updated.length === 1;
    },
    async lookup(projects: readonly string[], reference: string) {
      if (!projects.length || projects.length > 32 || !ref.test(reference)) return;
      const rows = await query<{ scope: string; version: string }>(
        `SELECT r.scope, r.version FROM review_feedback_references f
         JOIN review_feedback_reports r USING(namespace, scope, version)
         WHERE f.namespace=? AND f.reference=? AND f.project IN (${projects.map(() => "?").join(",")})
         AND r.remote_id IS NOT NULL LIMIT 2`, [namespace, reference, ...projects]);
      return rows.length === 1 ? rows[0] : undefined;
    },
    async receiveIm(event: ReviewFeedbackEvent) {
      if (event.operation !== "record" || !event.imGrant || !hash.test(event.imGrant) || !event.principals ||
          !hash.test(event.messageKey) || !hash.test(event.scope) || event.references.length !== 1 ||
          !Number.isSafeInteger(event.version)) throw new Error("Invalid IM receipt");
      // One authenticated platform delivery cannot be replayed against a different PR.
      await query(`INSERT INTO review_feedback_events (namespace, scope, message_key, version, operation, payload_json, im_key)
        VALUES (?, ?, ?, ?, 'record', ?, ?) ON CONFLICT DO NOTHING RETURNING version`,
      [namespace, event.scope, event.messageKey, event.version, encodePayload(event), event.messageKey]);
    },
    async reports(scope: string) {
      const rows = await query<{ version: string; entries_json: string; remote_id: string }>(
        `SELECT version, entries_json, remote_id FROM review_feedback_reports
         WHERE namespace=? AND scope=? AND remote_id IS NOT NULL ORDER BY version`, [namespace, scope]);
      return rows.flatMap(row => (JSON.parse(row.entries_json) as ReviewFeedbackEntry[]).map(entry => ({
        ...entry, scope, version: row.version, remoteId: row.remote_id, confirmed: true,
      })));
    },
    async receive(event: ReviewFeedbackEvent) {
      const { scope, messageKey, version, operation } = event;
      if (event.imGrant !== undefined || !hash.test(scope) || !hash.test(messageKey) || !Number.isSafeInteger(version)) {
        throw new Error("Invalid feedback identity");
      }
      // A conflicting edit in the same timestamp bucket withdraws the claim until a newer revision arrives.
      // A mode change alone must not turn a duplicate delivery into a conflicting edit.
      const changed = await query(`INSERT INTO review_feedback_events (namespace, scope, message_key, version, operation, payload_json, analysis_digest)
        VALUES (?, ?, ?, ?, ?, ?, NULLIF(?, '')) ON CONFLICT (namespace, scope, message_key) DO UPDATE SET
        version=excluded.version,
        analysis_digest=CASE WHEN excluded.version=review_feedback_events.version THEN NULL ELSE excluded.analysis_digest END,
        operation=CASE WHEN excluded.operation='delete' THEN 'delete'
          WHEN excluded.version=review_feedback_events.version THEN 'withdraw' ELSE excluded.operation END,
        payload_json=CASE WHEN excluded.version=review_feedback_events.version THEN '{}' ELSE excluded.payload_json END
        WHERE review_feedback_events.im_key IS NULL AND review_feedback_events.operation <> 'delete' AND (excluded.operation='delete'
          OR excluded.version > review_feedback_events.version OR (excluded.version=review_feedback_events.version
          AND (excluded.payload_json <> review_feedback_events.payload_json
            OR excluded.analysis_digest <> review_feedback_events.analysis_digest))) RETURNING version`,
      [namespace, scope, messageKey, version, operation, encodePayload(event), operation === "record" ? event.analysisDigest ?? "" : ""]);
      return changed.length === 1;
    },
    async events(scope: string): Promise<ReviewFeedbackEvent[]> {
      const rows = await query<{ message_key: string; version: string | number;
        operation: ReviewFeedbackEvent["operation"]; payload_json: string; analysis_digest: string | null }>(
        `SELECT message_key, version, operation, payload_json, analysis_digest FROM review_feedback_events
         WHERE namespace=? AND scope=? ORDER BY message_key`, [namespace, scope]);
      return rows.map(row => ({
        scope, messageKey: row.message_key, version: Number(row.version), operation: row.operation,
        references: [], ...JSON.parse(row.payload_json) as Partial<ReviewFeedbackEvent>,
        ...(row.analysis_digest ? { analysisDigest: row.analysis_digest } : {}),
      }));
    },
  };
}

export type ReviewFeedbackStore = ReturnType<typeof createReviewFeedbackStore>;
