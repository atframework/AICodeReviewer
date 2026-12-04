/** Append-only, shared schema for SQLite and PostgreSQL business storage. */
export const REVIEW_API_REQUEST_SQL = `
  CREATE TABLE review_api_requests (
    namespace TEXT NOT NULL,
    request_id TEXT NOT NULL,
    definition_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    key_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    input_json TEXT NOT NULL,
    resolution_json TEXT,
    snapshot_id TEXT,
    state TEXT NOT NULL CHECK (state IN (
      'resolving', 'queued', 'running', 'publishing', 'succeeded', 'skipped',
      'failed', 'rejected', 'cancelled', 'publication_unknown'
    )),
    run_id TEXT,
    error_code TEXT,
    rejection_status INTEGER,
    accepted_at BIGINT,
    updated_at BIGINT NOT NULL,
    next_attempt_at BIGINT NOT NULL,
    expires_at BIGINT,
    cancel_requested_at BIGINT,
    execution_attempts INTEGER NOT NULL DEFAULT 0 CHECK (execution_attempts >= 0),
    lease_owner TEXT,
    lease_until BIGINT,
    fence INTEGER NOT NULL,
    PRIMARY KEY (namespace, request_id),
    UNIQUE (namespace, principal_id, definition_id, idempotency_key),
    CHECK (fence >= 1),
    CHECK ((lease_owner IS NULL AND lease_until IS NULL) OR (lease_owner IS NOT NULL AND lease_until IS NOT NULL)),
    CHECK (accepted_at IS NULL OR resolution_json IS NOT NULL)
  );
  CREATE INDEX idx_review_api_requests_due ON review_api_requests(namespace, state, next_attempt_at, request_id);
  CREATE INDEX idx_review_api_requests_expiry ON review_api_requests(namespace, expires_at, request_id)
    WHERE expires_at IS NOT NULL;
`;
export const REVIEW_API_EXECUTION_SQL = `
  ALTER TABLE review_api_requests ADD COLUMN publication_json TEXT;
  ALTER TABLE review_api_requests ADD COLUMN execution_key TEXT;
  CREATE UNIQUE INDEX uq_review_api_active_target ON review_api_requests(namespace, execution_key)
    WHERE execution_key IS NOT NULL AND state IN ('running', 'publishing');
`;
