import { contentHashOf } from "@aicr/core";
import type { ReviewFeedbackEntry, ReviewFeedbackEvent } from "./review-feedback.js";

export const IM_FEEDBACK_RECEIPTS_SQL = `
  CREATE TABLE review_feedback_im_edits (
    namespace TEXT NOT NULL, identity_key TEXT NOT NULL, edit_date BIGINT NOT NULL,
    update_id BIGINT NOT NULL, target_hash TEXT NOT NULL, statement TEXT, expires_at BIGINT NOT NULL,
    PRIMARY KEY(namespace, identity_key)
  );
  CREATE INDEX idx_feedback_edit_expiry ON review_feedback_im_edits(namespace, expires_at);
  CREATE TABLE review_feedback_im_reports (
    namespace TEXT NOT NULL, receipt TEXT NOT NULL, project TEXT NOT NULL, scope TEXT NOT NULL,
    run_id TEXT NOT NULL, fingerprint TEXT NOT NULL, ambiguous INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(namespace, receipt)
  );
  CREATE INDEX idx_feedback_report_run ON review_feedback_reports(namespace, scope, run_id);
  CREATE TABLE review_feedback_cursors (
    namespace TEXT NOT NULL, stream_key TEXT NOT NULL, position BIGINT NOT NULL,
    PRIMARY KEY(namespace, stream_key)
  );
`;

type Query = <T extends object>(sql: string, params: readonly (string | number | null)[]) => Promise<T[]>;
type EditRow = { edit_date: number | string; update_id: number | string; target_hash: string;
  statement: ReviewFeedbackEvent["statement"] | null };
const digest = /^[a-f0-9]{64}$/u;
const emptyTarget = contentHashOf("");

/** The key includes the grant, authorized projects, actor, chat and message. No message text or platform IDs. */
export function imFeedbackReceipts(namespace: string, query: Query) {
  return {
    async feedbackCursor(key: string) {
      const [row] = await query<{ position: string | number }>(
        "SELECT position FROM review_feedback_cursors WHERE namespace=? AND stream_key=?", [namespace, key]);
      return Number(row?.position ?? 0);
    },
    async advanceFeedbackCursor(key: string, from: number, to: number) {
      if (!digest.test(key) || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) {
        throw new Error("Invalid feedback position");
      }
      const rows = from === 0
        ? await query(`INSERT INTO review_feedback_cursors(namespace,stream_key,position)
           VALUES(?,?,?) ON CONFLICT DO NOTHING RETURNING position`, [namespace, key, to])
        : await query(`UPDATE review_feedback_cursors SET position=? WHERE namespace=? AND stream_key=?
           AND position=? RETURNING position`, [to, namespace, key, from]);
      return rows.length === 1;
    },
    async deferImEdit(key: string, edit: { date: number; update: number; target: string;
      statement?: ReviewFeedbackEvent["statement"] }, now = Date.now()) {
      if (!digest.test(key) || !digest.test(edit.target) || !Number.isSafeInteger(edit.date) || edit.date <= 0 ||
          !Number.isSafeInteger(edit.update) || edit.update < 0) throw new Error("Invalid deferred edit");
      await query("DELETE FROM review_feedback_im_edits WHERE namespace=? AND expires_at<=? RETURNING 1", [namespace, now]);
      // Telegram cannot tell an ordinary edit from a removal that overtook its feedback message.
      // Keep a small set of such markers. An identified correction can reclaim a marker at capacity.
      const removal = edit.target === emptyTarget && !edit.statement;
      if (!removal) {
        await query(`DELETE FROM review_feedback_im_edits WHERE namespace=? AND identity_key=(
          SELECT identity_key FROM review_feedback_im_edits WHERE namespace=? AND target_hash=? AND statement IS NULL
          ORDER BY expires_at,identity_key LIMIT 1)
          AND target_hash=? AND statement IS NULL
          AND NOT EXISTS (SELECT 1 FROM review_feedback_im_edits WHERE namespace=? AND identity_key=?)
          AND (SELECT COUNT(*) FROM review_feedback_im_edits WHERE namespace=?)>=1024 RETURNING 1`,
        [namespace, namespace, emptyTarget, emptyTarget, namespace, key, namespace]);
      }
      // Preserve the first expiry on duplicate or newer updates. Limit outstanding, unpaired messages.
      await query(`INSERT INTO review_feedback_im_edits
        (namespace,identity_key,edit_date,update_id,target_hash,statement,expires_at)
        SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM review_feedback_im_edits WHERE namespace=? AND identity_key=?)
          OR ((SELECT COUNT(*) FROM review_feedback_im_edits WHERE namespace=?)<1024
            ${removal ? "AND (SELECT COUNT(*) FROM review_feedback_im_edits WHERE namespace=? AND target_hash=? AND statement IS NULL)<64" : ""})
        ON CONFLICT(namespace,identity_key) DO UPDATE SET edit_date=excluded.edit_date,update_id=excluded.update_id,
          target_hash=excluded.target_hash,statement=excluded.statement
        WHERE (review_feedback_im_edits.edit_date,review_feedback_im_edits.update_id)<(excluded.edit_date,excluded.update_id)
        RETURNING 1`,
      [namespace, key, edit.date, edit.update, edit.target, edit.statement ?? null, now + 86400000, namespace, key, namespace,
        ...(removal ? [namespace, emptyTarget] : [])]);
    },
    async deferredImEdit(key: string, now = Date.now()) {
      const [row] = await query<EditRow>(`SELECT edit_date, update_id, target_hash, statement FROM review_feedback_im_edits
        WHERE namespace=? AND identity_key=? AND expires_at>?`, [namespace, key, now]);
      return row && { date: Number(row.edit_date), update: Number(row.update_id), target: row.target_hash,
        statement: row.statement ?? undefined };
    },
    async clearImEdit(key: string, date: number, update: number) {
      await query(`DELETE FROM review_feedback_im_edits WHERE namespace=? AND identity_key=?
        AND (edit_date,update_id)<=(?,?) RETURNING 1`, [namespace, key, date, update]);
    },
    async confirmImReport(receipt: string, project: string, scope: string, runId: string, fingerprint: string) {
      if (![receipt, project, scope, fingerprint].every(value => digest.test(value)) || !runId) throw new Error("Invalid IM report");
      // A reused external id with different evidence is permanently ambiguous.
      await query(`INSERT INTO review_feedback_im_reports(namespace,receipt,project,scope,run_id,fingerprint)
        VALUES (?,?,?,?,?,?) ON CONFLICT(namespace,receipt) DO UPDATE SET ambiguous=1
        WHERE (review_feedback_im_reports.project,review_feedback_im_reports.scope,review_feedback_im_reports.run_id,
          review_feedback_im_reports.fingerprint)<>(excluded.project,excluded.scope,excluded.run_id,excluded.fingerprint) RETURNING 1`,
      [namespace, receipt, project, scope, runId, fingerprint]);
    },
    async imReport(receipt: string, projects: readonly string[]) {
      if (!digest.test(receipt) || !projects.length || projects.length > 32) return;
      // Resolve at receive time so IM and the managed review may be delivered in either order.
      const rows = await query<{ scope: string; version: string; entries_json: string; fingerprint: string }>(
        `SELECT r.scope,r.version,r.entries_json,m.fingerprint FROM review_feedback_im_reports m
         JOIN review_feedback_reports r ON r.namespace=m.namespace AND r.scope=m.scope AND r.run_id=m.run_id
         WHERE m.namespace=? AND m.receipt=? AND m.ambiguous=0 AND r.remote_id IS NOT NULL
         AND m.project IN (${projects.map(() => "?").join(",")}) LIMIT 2`, [namespace, receipt, ...projects]);
      if (rows.length !== 1) return;
      const row = rows[0]!;
      const entries = JSON.parse(row.entries_json) as ReviewFeedbackEntry[];
      if (entries.length !== 1 || entries[0]!.fingerprint !== row.fingerprint) return;
      return { scope: row.scope, version: row.version, reference: entries[0]!.reference };
    },
  };
}
