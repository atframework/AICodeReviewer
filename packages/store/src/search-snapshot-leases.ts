import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";

import type { StoreDb } from "./database.js";

export const SEARCH_SNAPSHOT_LEASES_SQL = `
  CREATE TABLE review_search_snapshot_readers (
    namespace TEXT NOT NULL,
    root_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    reader_id TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    PRIMARY KEY (namespace, root_id, snapshot_id, reader_id)
  );
  CREATE INDEX idx_search_snapshot_readers_expiry ON review_search_snapshot_readers(namespace, expires_at);
`;

export interface SearchSnapshotKey {
  readonly root: string;
  readonly snapshot: string;
}

export interface SearchSnapshotLease {
  renew(): Promise<boolean>;
  release(): Promise<void>;
}

export interface SearchSnapshotLeases {
  acquire(key: SearchSnapshotKey): Promise<SearchSnapshotLease>;
  retire(key: SearchSnapshotKey, move: () => boolean): Promise<boolean>;
  prune(): Promise<void>;
}

const leaseMs = 60 * 60 * 1000;
const snapshotKey = "namespace = ? AND root_id = ? AND snapshot_id = ?";
const readerKey = `${snapshotKey} AND reader_id = ?`;

function toPostgres(sql: string): string {
  let parameter = 0;
  return sql.replace(/\?/gu, () => `$${++parameter}`);
}

export function createSearchSnapshotLeaseStore(store: StoreDb, namespace: string): SearchSnapshotLeases {
  const now = store.kind === "postgres" ? "CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT)"
    : "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
  const insert = `INSERT INTO review_search_snapshot_readers (namespace, root_id, snapshot_id, reader_id, expires_at)
    VALUES (?, ?, ?, ?, ${now} + ?)`;
  const extend = `UPDATE review_search_snapshot_readers SET expires_at = ${now} + ?
    WHERE ${readerKey} AND expires_at > ${now}`;
  const drop = `DELETE FROM review_search_snapshot_readers WHERE ${readerKey}`;
  const active = `SELECT 1 FROM review_search_snapshot_readers WHERE ${snapshotKey} AND expires_at > ${now} LIMIT 1`;
  const purge = `DELETE FROM review_search_snapshot_readers WHERE (namespace, root_id, snapshot_id, reader_id) IN (
    SELECT namespace, root_id, snapshot_id, reader_id FROM review_search_snapshot_readers
    WHERE namespace = ? AND expires_at <= ${now} ORDER BY expires_at LIMIT 1024) AND expires_at <= ${now}`;
  const params = (key: SearchSnapshotKey) => [namespace, key.root, key.snapshot];

  async function lockPostgres<T>(key: SearchSnapshotKey, action: (client: PoolClient) => Promise<T>): Promise<T> {
    if (store.kind !== "postgres") throw new Error("Search snapshot lease store is not PostgreSQL.");
    const client = await store.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '500ms'; SET LOCAL statement_timeout = '2500ms'");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(params(key))]);
      const result = await action(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    async acquire(key) {
      const reader = [...params(key), randomUUID()];
      if (store.kind === "sqlite") store.sqlite.prepare(insert).run(...reader, leaseMs);
      else await lockPostgres(key, async client => { await client.query(toPostgres(insert), [...reader, leaseMs]); });
      return {
        async renew() {
          const values = [leaseMs, ...reader];
          if (store.kind === "sqlite") return store.sqlite.prepare(extend).run(...values).changes > 0;
          return lockPostgres(key, async client => (await client.query(toPostgres(extend), values)).rowCount === 1);
        },
        async release() {
          if (store.kind === "sqlite") store.sqlite.prepare(drop).run(...reader);
          else await store.pool.query(toPostgres(drop), reader);
        },
      };
    },
    async retire(key, move) {
      const values = params(key);
      // The callback only renames within the cache root. Recursive removal happens after unlock.
      if (store.kind === "sqlite") {
        const sqlite = store.sqlite;
        return sqlite.transaction(() => sqlite.prepare(active).get(...values) === undefined && move()).immediate();
      }
      return lockPostgres(key, async client => (await client.query(toPostgres(active), values)).rows.length === 0 && move());
    },
    async prune() {
      if (store.kind === "sqlite") store.sqlite.prepare(purge).run(namespace);
      else await store.pool.query(toPostgres(purge), [namespace]);
    },
  };
}
