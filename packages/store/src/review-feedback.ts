import { contentHashOf } from "@aicr/core";
import type { StoreDb } from "./database.js";
import { qualityLedger } from "./review-quality.js";
import { imFeedbackReceipts } from "./im-feedback-receipts.js";

export const ISSUE_CLOSURE_SQL = `
  CREATE TABLE review_issue_closures (
    namespace TEXT NOT NULL, scope TEXT NOT NULL, issue_number BIGINT NOT NULL,
    receipt TEXT NOT NULL, PRIMARY KEY(namespace, scope)
  );
`;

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

export const FEEDBACK_OCCURRENCES_SQL = `
  ALTER TABLE review_feedback_reports ADD COLUMN occurrences_json TEXT;
`;

export const IM_MESSAGE_REVISIONS_SQL = `
  ALTER TABLE review_feedback_events ADD COLUMN im_source TEXT;
  ALTER TABLE review_feedback_events ADD COLUMN im_subject TEXT;
  ALTER TABLE review_feedback_events ADD COLUMN im_reply_source TEXT;
  ALTER TABLE review_feedback_events ADD COLUMN im_edit_date BIGINT;
  ALTER TABLE review_feedback_events ADD COLUMN im_edit_update BIGINT;
  CREATE UNIQUE INDEX idx_feedback_im_source ON review_feedback_events(namespace, im_source)
    WHERE im_source IS NOT NULL;
`;

export interface FindingOccurrence {
  readonly path: string;
  readonly anchor: string;
  readonly evidence?: string;
  readonly first: number;
  readonly last: number;
  readonly repeated: boolean;
}

export interface FindingSnapshot {
  readonly baseline: string;
  readonly head: string;
  /** Indexed by the immutable report order. Null denotes missing source evidence. */
  readonly rows: readonly (FindingOccurrence | null)[];
}

export interface ReviewFeedbackEntry {
  readonly findingId: string;
  readonly reference: string;
  readonly fingerprint: string;
}

export const feedbackLabels = ["false_positive", "confirmed", "fixed", "missed", "harmful_suggestion", "needs_review"] as const;
/** Only an exact, standalone label is a statement. Never infer one from prose. */
export function explicitFeedbackLabel(token: string | undefined) {
  if (token && /^(?:误判|误报|誤判|誤報)$/u.test(token)) return "false_positive";
  return feedbackLabels.find(label => label === token);
}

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

function encodeSnapshot(snapshot: FindingSnapshot | undefined, count: number) {
  if (!snapshot || !hash.test(snapshot.baseline) || !hash.test(snapshot.head) ||
      snapshot.rows.length !== count || count > 256) return null;
  const rows = snapshot.rows.map(row => {
    if (!row || !hash.test(row.path) || !hash.test(row.anchor) || typeof row.repeated !== "boolean" ||
        !Number.isSafeInteger(row.first) || !Number.isSafeInteger(row.last) || row.first < 1 || row.last < row.first) return null;
    const { path, anchor, first, last, repeated } = row;
    return { path, anchor, first, last, repeated, ...(row.evidence && hash.test(row.evidence) ? { evidence: row.evidence } : {}) };
  });
  return JSON.stringify({ baseline: snapshot.baseline, head: snapshot.head, rows });
}

function readSnapshot(raw: string | null, entries: ReviewFeedbackEntry[], version: string) {
  if (!raw) return;
  try {
    const snapshot = JSON.parse(raw) as FindingSnapshot;
    if (encodeSnapshot(snapshot, entries.length) === raw) return { ...snapshot, entries, version };
  } catch {
    // Optional, legacy comparison evidence must not break receipt and feedback reads.
  }
}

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

function imSubject(event: ReviewFeedbackEvent) {
  if (!event.imGrant || !hash.test(event.imGrant) || !event.principals || event.principals.length !== 2 ||
      !event.principals.every(key => hash.test(key)) || !ref.test(event.references[0] ?? "") ||
      !hash.test(event.messageKey) || !hash.test(event.scope) || event.references.length !== 1 ||
      !Number.isSafeInteger(event.version)) throw new Error("Invalid IM receipt");
  return JSON.stringify({ references: event.references, principals: event.principals, imGrant: event.imGrant });
}

export function createReviewFeedbackStore(store: StoreDb, namespace: string) {
  if (!namespace.trim()) throw new Error("Expected feedback namespace");
  async function query<Row extends object>(sql: string, params: readonly (string | number | null)[]): Promise<Row[]> {
    if (store.kind === "sqlite") return store.sqlite.prepare(sql).all(...params) as Row[];
    let index = 0;
    const request = { text: sql.replace(/\?/gu, () => `$${++index}`), values: [...params], query_timeout: 5000 };
    return (await store.pool.query<Row>(request)).rows;
  }

  return {
    namespace,
    ...qualityLedger(namespace, query, readSnapshot, store.kind === "postgres"),
    ...imFeedbackReceipts(namespace, query),
    issueClosures(scope: string, botId: string) {
      if (!hash.test(scope) || !remote.test(botId)) throw new Error("Invalid issue closure identity");
      return {
        botId,
        async remember(number: number, digest: string) {
          if (!Number.isSafeInteger(number) || number <= 0 || !hash.test(digest)) throw new Error("Invalid issue closure");
          await query(`INSERT INTO review_issue_closures(namespace,scope,issue_number,receipt)
            VALUES (?,?,?,?) ON CONFLICT(namespace,scope) DO UPDATE SET
            issue_number=excluded.issue_number,receipt=excluded.receipt RETURNING 1`, [namespace, scope, number, digest]);
        },
        async read() {
          const [row] = await query<{ issue_number: number | string; receipt: string }>(
            "SELECT issue_number,receipt FROM review_issue_closures WHERE namespace=? AND scope=?", [namespace, scope]);
          return row && { number: Number(row.issue_number), digest: row.receipt };
        },
        async forget(digest: string) {
          await query("DELETE FROM review_issue_closures WHERE namespace=? AND scope=? AND receipt=? RETURNING 1",
            [namespace, scope, digest]);
        },
      };
    },
    async reportState(scope: string, version: string) {
      const [row] = await query<{ remote_id: string | null; entries_json: string }>(
        "SELECT remote_id,entries_json FROM review_feedback_reports WHERE namespace=? AND scope=? AND version=?",
        [namespace, scope, version]);
      return row && { remoteId: row.remote_id, entries: JSON.parse(row.entries_json) as ReviewFeedbackEntry[] };
    },
    async issueTarget(address: string, reference?: string) {
      if (!hash.test(address) || (reference !== undefined && !ref.test(reference))) return;
      const rows = await query<{ scope: string; pull_number: string | number }>(
        `SELECT DISTINCT r.scope,r.pull_number FROM review_feedback_references f
         JOIN review_feedback_reports r USING(namespace,scope,version)
         WHERE f.namespace=? AND f.project=? AND r.remote_id IS NOT NULL AND r.pull_number IS NOT NULL
         ${reference ? "AND f.reference=?" : ""} LIMIT 2`, [namespace, address, ...(reference ? [reference] : [])]);
      if (rows.length === 1) return { scope: rows[0]!.scope, pull: Number(rows[0]!.pull_number) };
    },
    async reserve(scope: string, version: string, entries: readonly ReviewFeedbackEntry[], snapshot?: FindingSnapshot,
      report?: { pull: number; run?: string }) {
      if (!hash.test(scope) || !hash.test(version)) throw new Error("Invalid feedback report identity");
      const encoded = encodeEntries(entries);
      const key = [namespace, scope, version];
      // Freeze optional evidence on first reservation. Retries use the original publication identity.
      const inserted = await query(`INSERT INTO review_feedback_reports
        (namespace, scope, version, entries_json, occurrences_json, recorded_at, pull_number, run_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING version`,
      [...key, encoded, encodeSnapshot(snapshot, entries.length), Date.now(), report?.pull ?? null, report?.run ?? null]);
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
    // Reply addresses and message identities are opaque hashes. These receipts never participate
    // in the independently configured PR comparison or IM command namespaces.
    async rememberReply(scope: string, address: string, workspace: string, run: string, entries: readonly ReviewFeedbackEntry[]) {
      if (!hash.test(scope) || !hash.test(address) || !workspace || !run || !entries.length) return;
      const version = contentHashOf([scope, address, workspace, run, entries]);
      await query(`INSERT INTO review_feedback_reports
        (namespace,scope,version,entries_json,recorded_at,run_id,remote_id)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING version`,
      [namespace, scope, version, encodeEntries(entries), Date.now(), run, "reply:" + contentHashOf([workspace, run])]);
      const items = store.kind === "postgres"
        ? "jsonb_array_elements(r.entries_json::jsonb) AS e(value)" : "json_each(r.entries_json) AS e";
      await query(`INSERT INTO review_feedback_references(namespace, project, reference, scope, version)
        SELECT r.namespace, ?, e.value ->> 'reference', r.scope, r.version FROM review_feedback_reports r, ${items}
        WHERE r.namespace=? AND r.scope=? AND r.version=? ON CONFLICT DO NOTHING RETURNING reference`,
      [address, namespace, scope, version]);
    },
    async hasReplyMessage(scope: string, messageKey: string) {
      return !!(await query("SELECT 1 FROM review_feedback_events WHERE namespace=? AND scope=? AND message_key=?",
        [namespace, scope, messageKey])).length;
    },
    async resolveReply(scope: string, address: string, reference?: string, ordinal?: number) {
      const rows = await query<{ entries_json: string }>(
        `SELECT DISTINCT r.entries_json FROM review_feedback_references f
         JOIN review_feedback_reports r USING(namespace,scope,version)
         WHERE f.namespace=? AND f.scope=? AND f.project=? AND r.remote_id LIKE 'reply:%'
         ${reference ? "AND f.reference=?" : ""} LIMIT 2`,
      [namespace, scope, address, ...(reference ? [reference] : [])]);
      if (rows.length !== 1) return;
      const items = JSON.parse(rows[0]!.entries_json) as ReviewFeedbackEntry[];
      if (reference) return items.find(item => item.reference === reference)?.reference;
      return ordinal ? items[ordinal - 1]?.reference : items.length === 1 ? items[0]!.reference : undefined;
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
    async occurrences(scope: string, version: string) {
      const [row] = await query<{ entries_json: string; occurrences_json: string }>(
        `SELECT entries_json, occurrences_json FROM review_feedback_reports
         WHERE namespace=? AND scope=? AND version=? AND remote_id IS NOT NULL AND occurrences_json IS NOT NULL`,
        [namespace, scope, version]);
      if (!row) return;
      const entries = JSON.parse(row.entries_json) as ReviewFeedbackEntry[];
      return readSnapshot(row.occurrences_json, entries, version);
    },
    async imParent(key: string) {
      if (!hash.test(key)) return;
      const [row] = await query<{ scope: string; payload_json: string }>(
        "SELECT scope,payload_json FROM review_feedback_events WHERE namespace=? AND im_key=? AND operation='record'",
        [namespace, key]);
      if (!row) return;
      const event = JSON.parse(row.payload_json) as ReviewFeedbackEvent;
      return { scope: row.scope, grant: event.imGrant, reference: event.references[0] };
    },
    async imSource(source: string) {
      if (!hash.test(source)) return;
      const [row] = await query<{ scope: string; im_key: string; im_reply_source: string | null;
        operation: string; payload_json: string }>(`SELECT scope,im_key,im_reply_source,operation,payload_json
          FROM review_feedback_events WHERE namespace=? AND im_source=? AND operation IN ('record','delete')`,
      [namespace, source]);
      if (!row) return;
      const record = JSON.parse(row.payload_json) as ReviewFeedbackEvent;
      return { key: row.im_key, scope: row.scope, grant: record.imGrant, principals: record.principals, reference: record.references[0],
        replySource: row.im_reply_source, active: row.operation === "record" };
    },
    async reviseIm(event: ReviewFeedbackEvent, source: string, editDate: number, update: number) {
      const subject = imSubject(event);
      if (!hash.test(source) || !Number.isSafeInteger(editDate) || editDate < 1 ||
          !Number.isSafeInteger(update) || update < 0 || event.operation === "withdraw") throw new Error("Invalid IM edit");
      const payload = event.operation === "record" ? encodePayload(event) : subject;
      // An edit replaces only this claim, retaining the original sequence relative to explicit withdrawals.
      // Equal delivery order is a replay. An unchanged label must not invalidate a quality decision.
      const changed = await query(`UPDATE review_feedback_events SET im_edit_date=?, im_edit_update=?,
        version=CASE WHEN payload_json=? AND operation=? THEN version ELSE version+1 END,
        payload_json=?, operation=? WHERE namespace=? AND scope=? AND im_key=? AND im_source=?
        AND im_subject=? AND operation IN ('record','delete')
        AND (im_edit_date IS NULL OR (im_edit_date, im_edit_update)<(?,?))
        AND NOT EXISTS (SELECT 1 FROM review_feedback_events w
          WHERE w.namespace=review_feedback_events.namespace AND w.scope=review_feedback_events.scope
          AND w.operation='withdraw' AND COALESCE(w.im_sequence,0)>=COALESCE(review_feedback_events.im_sequence,0) AND w.payload_json=?)
        RETURNING version`, [editDate, update, payload, event.operation, payload, event.operation, namespace, event.scope,
        event.messageKey, source, contentHashOf(subject), editDate, update, subject]);
      return changed.length === 1;
    },
    async receiveIm(event: ReviewFeedbackEvent, parentKey?: string, message?: {
      source: string; replySource?: string; reportReply?: boolean;
      prior?: { date: number; update: number; statement?: ReviewFeedbackEvent["statement"] };
    }) {
      const withdrawal = imSubject(event);
      if (event.operation === "delete" || !event.principals || (message && (!hash.test(message.source) ||
            (message.replySource !== undefined && ((!parentKey && !message.reportReply) || !hash.test(message.replySource)))))) {
        throw new Error("Invalid IM receipt");
      }
      // An early edit is folded into the first visible row, never into a separate claim or withdrawal.
      const prior = event.operation === "record" ? message?.prior : undefined;
      const operation = prior && !prior.statement ? "delete" : event.operation;
      const payload = operation === "record" ? encodePayload(prior?.statement ? { ...event, statement: prior.statement } : event) : withdrawal;
      // Order by accepted delivery, even across replicas with skewed clocks. Retry sequence collisions only.
      for (let retry = 0; retry < 8; retry++) {
        let sequence: number | undefined;
        if (parentKey !== undefined) {
          if (!hash.test(parentKey) || parentKey === event.messageKey) return;
          // Before 041 both a parent and its withdrawal could have no sequence. Treat ties as withdrawn, like events().
          // Pin the scope sequence. A concurrent withdrawal wins the same next slot or forces a recheck.
          const [parent] = await query<{ payload_json: string; last_sequence: number | string }>(
            `SELECT p.payload_json, (SELECT MAX(im_sequence) FROM review_feedback_events
              WHERE namespace=p.namespace AND scope=p.scope) AS last_sequence
             FROM review_feedback_events p WHERE p.namespace=? AND p.scope=? AND p.im_key=? AND p.operation='record'
             AND NOT EXISTS (SELECT 1 FROM review_feedback_events w WHERE w.namespace=p.namespace AND w.scope=p.scope
               AND w.operation='withdraw' AND COALESCE(w.im_sequence,0)>=COALESCE(p.im_sequence,0) AND w.payload_json=?)`,
            [namespace, event.scope, parentKey, withdrawal]);
          if (!parent) return;
          const source = JSON.parse(parent.payload_json) as ReviewFeedbackEvent;
          if (source.imGrant !== event.imGrant || source.references[0] !== event.references[0] ||
              source.principals?.[0] !== event.principals[0] || source.principals?.[1] !== event.principals[1]) return;
          sequence = Number(parent.last_sequence) + 1;
        }
        const inserted = await query(`INSERT INTO review_feedback_events
          (namespace, scope, message_key, version, operation, payload_json, im_key, im_sequence, im_source, im_reply_source, im_subject,
           im_edit_date, im_edit_update)
          SELECT ?, ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT COALESCE(MAX(im_sequence),0)+1 FROM review_feedback_events
            WHERE namespace=? AND scope=?)), ?, ?, ?, ?, ?
          ${parentKey ? `WHERE EXISTS (SELECT 1 FROM review_feedback_events WHERE namespace=? AND scope=?
            AND im_key=? AND operation='record')` : ""}
          ON CONFLICT DO NOTHING RETURNING version`,
        [namespace, event.scope, event.messageKey, event.version, operation, payload,
          event.messageKey, sequence ?? null, namespace, event.scope, message?.source ?? null, message?.replySource ?? null,
          message ? contentHashOf(withdrawal) : null, prior?.date ?? null, prior?.update ?? null,
          ...(parentKey ? [namespace, event.scope, parentKey] : [])]);
        if (inserted.length || (await query(`SELECT 1 FROM review_feedback_events WHERE namespace=?
          AND (im_key=? OR im_source=?)`, [namespace, event.messageKey, message?.source ?? null])).length) return;
      }
      throw new Error("IM receipt contention");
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
      const rows = await query<{ message_key: string; version: string | number; im_sequence: string | number | null;
        operation: ReviewFeedbackEvent["operation"]; payload_json: string; analysis_digest: string | null }>(
        `SELECT message_key, version, operation, payload_json, analysis_digest, im_sequence FROM review_feedback_events
         WHERE namespace=? AND scope=? ORDER BY message_key`, [namespace, scope]);
      const events = rows.map((row): ReviewFeedbackEvent => ({
        scope, messageKey: row.message_key, version: Number(row.version), operation: row.operation,
        references: [], ...JSON.parse(row.payload_json) as Partial<ReviewFeedbackEvent>,
        ...(row.analysis_digest ? { analysisDigest: row.analysis_digest } : {}),
      }));
      const key = (event: ReviewFeedbackEvent) => JSON.stringify([event.imGrant, event.principals, event.references]);
      const withdrawn = new Map<string, number>();
      events.forEach((event, index) => {
        if (event.imGrant && event.operation === "withdraw") withdrawn.set(key(event),
          Math.max(withdrawn.get(key(event)) ?? 0, Number(rows[index]!.im_sequence)));
      });
      return events.filter((event, index) => !event.imGrant || (event.operation === "record" &&
        Number(rows[index]!.im_sequence) > (withdrawn.get(key(event)) ?? -1)));
    },
  };
}

export type ReviewFeedbackStore = ReturnType<typeof createReviewFeedbackStore>;
