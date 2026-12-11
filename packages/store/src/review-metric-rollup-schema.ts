export const REVIEW_METRIC_MINUTE_MS = 60_000;
export const REVIEW_METRIC_HOUR_MS = 3_600_000;

export function metricBucket(timestamp: string, width: number) {
  return `(${timestamp} - ((${timestamp} % ${width}) + ${width}) % ${width})`;
}

const table = `
  CREATE TABLE review_metric_rollups (
    namespace TEXT NOT NULL,
    family TEXT NOT NULL,
    hour_at BIGINT NOT NULL,
    revision TEXT NOT NULL,
    format INTEGER NOT NULL DEFAULT 0,
    hourly TEXT,
    minutely TEXT,
    PRIMARY KEY (namespace, family, hour_at)
  );`;

const watches = [
  { family: "search", source: "review_search_observations", key: ["namespace", "event_id"], at: "occurred_at" },
  { family: "routing", source: "review_route_decisions", key: ["namespace", "run_id"], at: "created_at",
    fields: ["workspace_id", "created_at", "decision_json", "inline_assessment_json"] },
  { family: "planning", source: "agent_orchestration_runs", key: ["namespace", "workspace_id", "operation_id"], at: "created_at",
    fields: ["workspace_id", "created_at", "planningStrategy"] },
  { family: "routing", source: "review_route_shadow_jobs", key: ["namespace", "run_id", "phase"],
    fields: ["assessment_json", "cost_micros", "reserved_micros", "settled"] },
] as const;

type Watch = typeof watches[number];
type Change = "INSERT" | "UPDATE" | "DELETE";
type Dialect = "sqlite" | "postgres";

function field(kind: Dialect, row: string, name: string) {
  if (name === "settled") return `(${row}.state = 'settled')`;
  if (name !== "planningStrategy") return `${row}.${name}`;
  return kind === "sqlite" ? `json_extract(${row}.payload_json, '$.planningStrategy')`
    : `(${row}.payload_json::jsonb ->> 'planningStrategy')`;
}

function stamp(watch: Watch, row: string) {
  if ("at" in watch) return `${row}.${watch.at}`;
  return `(SELECT created_at FROM review_route_decisions
    WHERE namespace = ${row}.namespace AND run_id = ${row}.run_id)`;
}

function invalidate(watch: Watch, kind: Dialect, sources: string) {
  const token = kind === "sqlite" ? "lower(hex(randomblob(16)))" : "gen_random_uuid()::text";
  return `INSERT INTO review_metric_rollups(namespace, family, hour_at, revision)
    SELECT namespace, '${watch.family}', hour_at, ${token}
    FROM (${sources}) AS changes WHERE hour_at IS NOT NULL ORDER BY namespace, hour_at
    ON CONFLICT (namespace, family, hour_at) DO UPDATE
      SET revision = excluded.revision, hourly = NULL, minutely = NULL;`;
}

function sqliteTrigger(watch: Watch, change: Change) {
  const affected = (row: string) => `SELECT ${row}.namespace AS namespace, ${metricBucket(stamp(watch, row), REVIEW_METRIC_HOUR_MS)} AS hour_at`;
  const changed = change === "UPDATE" && "fields" in watch
    ? ` WHEN ${[...watch.key, ...watch.fields].map(name => `${field("sqlite", "OLD", name)} IS NOT ${field("sqlite", "NEW", name)}`).join(" OR ")}` : "";
  const sources = [change !== "INSERT" ? affected("OLD") : "", change !== "DELETE" ? affected("NEW") : ""].filter(Boolean).join(" UNION ");
  return `CREATE TRIGGER metric_${watch.source}_${change.toLowerCase()}
    AFTER ${change} ON ${watch.source}${changed} BEGIN ${invalidate(watch, "sqlite", sources)} END;`;
}

function postgresTrigger(watch: Watch, change: Change) {
  const name = `metric_${watch.source}_${change.toLowerCase()}`;
  const hour = (row: string) => metricBucket(stamp(watch, row), REVIEW_METRIC_HOUR_MS);
  const changedRows = change === "UPDATE" && "fields" in watch
    ? `affected(namespace, hour_at) AS (
        SELECT point.namespace, point.hour_at FROM prior before_row FULL JOIN incoming after_row
        ON ${watch.key.map(column => `before_row.${column} = after_row.${column}`).join(" AND ")}
        CROSS JOIN LATERAL (VALUES (before_row.namespace, ${hour("before_row")}), (after_row.namespace, ${hour("after_row")})) point(namespace, hour_at)
        WHERE before_row.namespace IS NULL OR after_row.namespace IS NULL OR
          ${watch.fields.map(column => `${field("postgres", "before_row", column)} IS DISTINCT FROM ${field("postgres", "after_row", column)}`).join(" OR ")}
      )`
    : `affected(namespace, hour_at) AS (SELECT r.namespace, ${hour("r")} FROM ${change === "INSERT" ? "incoming" : "prior"} r)`;
  const sources = `WITH ${changedRows} SELECT DISTINCT namespace, hour_at FROM affected WHERE namespace IS NOT NULL`;
  return `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $metric$
    BEGIN ${invalidate(watch, "postgres", sources)} RETURN NULL; END;
    $metric$;
    CREATE TRIGGER ${name} AFTER ${change} ON ${watch.source}
    REFERENCING ${change === "INSERT" ? "NEW TABLE AS incoming" : change === "DELETE" ? "OLD TABLE AS prior" : "OLD TABLE AS prior NEW TABLE AS incoming"}
    FOR EACH STATEMENT EXECUTE FUNCTION ${name}();`;
}

export function reviewMetricRollupSql(kind: Dialect) {
  const trigger = kind === "sqlite" ? sqliteTrigger : postgresTrigger;
  return table + watches.flatMap(watch => {
    const changes: Change[] = "fields" in watch ? ["INSERT", "UPDATE", "DELETE"] : ["INSERT", "DELETE"];
    return changes.map(change => trigger(watch, change));
  }).join("\n");
}
