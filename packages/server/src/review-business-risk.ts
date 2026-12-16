import { DEFAULT_SPECIALIST_MAX_ROLES } from "@aicr/core";
import type { ParsedDiff } from "@aicr/vcs";
import { touchesMemorySafety } from "./memory-safety.js";
import { changedLines } from "./review-task-classifier.js";

const additional = ["access", "deployment", "memory_safety", "concurrency", "compatibility", "configuration", "performance"] as const;
type Extra = typeof additional[number];
type Risk = Extra | "migration" | "destructive" | "transaction" | "configured_data_path";
export type Specialist = "migration" | "recovery" | Extra;

const accessPath = /(?:^|[/._-])(?:authz?|permissions?|access|policies|rbac)(?:[/._-]|$)/iu;
const dataPath = /(?:^|[/._-])(?:migrations?|schemas?|ddl)(?:[/._-]|$)/iu;
const recoveryPath = /(?:^|[/._-])(?:transactions?|rollback|recovery|outbox)(?:[/._-]|$)/iu;
const deploy = /\b(?:kubectl\s+(?:apply|delete|rollout)|terraform\s+(?:apply|destroy)|helm\s+(?:upgrade|uninstall|install)|chmod\s+0?777)\b/iu;
const access = /(?:\b(?:GRANT|REVOKE)\s+\w|(?:default|allow|require|enable|disable|skip)[._ -]?(?:access|admin|auth|guest|public|permission|anonymous)|\b(?:permissions?|isAdmin|isPublic)\b)/iu;
const destructive = /\b(?:DROP\s+(?:TABLE|DATABASE|COLUMN|SCHEMA)|TRUNCATE(?:\s+TABLE)?|DELETE\s+FROM)\b/iu;
const migration = /\b(?:(?:ALTER|CREATE)\s+(?:TABLE|INDEX|SCHEMA)|migrations?|addColumn|dropColumn|dropTable|renameColumn)\b/iu;
const transaction = /(?:transaction|rollback|beginTx|commitTx|savepoint|idempoten|outbox|\bCOMMIT\s*;)/iu;

/** Host rules inspect both sides. No task tier, model label or instructions from the repository. */
export function assessBusinessRisk(diff: ParsedDiff, dataPaths: readonly string[] = [], extended = false, maxRoles = DEFAULT_SPECIALIST_MAX_ROLES) {
  const signals = new Set<Risk>();
  let incomplete = !diff.files.length;
  for (const file of diff.files) {
    const paths = [file.oldPath, file.newPath].filter((path): path is string => Boolean(path));
    if (paths.some(path => dataPaths.some(prefix => path === prefix || path.startsWith(prefix + "/")))) {
      signals.add("configured_data_path");
    }
    const docs = paths.length && paths.every(path => /\.(?:md|mdx|rst|adoc)$/iu.test(path));
    if (!docs) {
      if (paths.some(path => accessPath.test(path))) signals.add("access");
      if (paths.some(path => dataPath.test(path))) signals.add("migration");
      if (paths.some(path => recoveryPath.test(path))) signals.add("transaction");
      if (extended && touchesMemorySafety(file)) signals.add("memory_safety");
      if (extended && paths.some(path => /\.(?:proto|thrift|avsc|graphql|fbs)$/iu.test(path))) signals.add("compatibility");
      if (extended && paths.some(path => /(?:^|\/)(?:config|settings|defaults?)\.(?:json|toml|ya?ml|ini)$/iu.test(path))) {
        signals.add("configuration");
      }
    }
    if (!paths.length || file.rawHeaders.some(row => /^(?:Binary files|GIT binary patch|old mode|new mode|Property changes)/u.test(row)) ||
        (!file.hunks.length && !(file.status === "renamed" && file.rawHeaders.includes("similarity index 100%")))) incomplete = true;
    const lines = changedLines(file);
    for (let item = lines.next(); ; item = lines.next()) {
      if (item.done) {
        if (!item.value) incomplete = true;
        break;
      }
      const text = item.value.content;
      if (deploy.test(text)) signals.add("deployment");
      if (destructive.test(text)) signals.add("destructive");
      if (docs) continue;
      if (access.test(text)) signals.add("access");
      if (migration.test(text)) signals.add("migration");
      if (transaction.test(text)) signals.add("transaction");
      if (extended) {
        if (/\b(?:mutex|semaphore|atomic|lock|unlock|compareExchange|Promise\.all|sync\.WaitGroup)\b/iu.test(text)) {
          signals.add("concurrency");
        }
        if (/\b(?:process\.env|os\.getenv|getenv|featureFlag|loadConfig)\b/iu.test(text)) signals.add("configuration");
        if (/\b(?:SELECT\s+\*\s+FROM|readFileSync|fetchAll|findMany|collectAll|loadAll)\b/iu.test(text)) {
          signals.add("performance");
        }
      }
    }
  }
  const matched: Specialist[] = [];
  if (signals.has("migration") || signals.has("destructive")) matched.push("migration");
  if (matched.length || signals.has("transaction") || signals.has("configured_data_path")) matched.push("recovery");
  const extra = additional.filter(role => signals.has(role));
  if (extended) matched.push(...extra);
  const roles = matched.slice(0, maxRoles);
  return {
    rules: extended ? "host-extended-v3" : "host-integrity-v2", maxRoles,
    level: signals.size ? "high" : incomplete ? "unknown" : "unflagged",
    signals: [...signals].sort(), incomplete, roles,
    uncovered: [...matched.slice(maxRoles), ...(extended ? [] : extra)],
  };
}
