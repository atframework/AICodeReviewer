// Validate the docs-site configuration field reference against the plugin-platform
// Zod schema source of truth (`packages/runtime/src/config/platform-config.ts`).
//
// Checks, for both locales (en + zh-cn) of reference/config-fields.md:
//   1. Schema -> docs: every settable leaf field in `pluginPlatformConfigSchema`
//      must be documented.
//   2. Docs -> schema: every field path listed in the reference must exist in
//      the schema.
//   3. Locale parity: en and zh-cn must list the exact same field-path set.
//   4. Enum reference table: each row's values must equal the schema enum
//      options (order included), in both locales.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import { relative } from "node:path";

import { isSchemaLeafDocumented } from "./validation-helpers.mjs";

if (!process.features.typescript) {
  console.error(
    "validate-config-reference requires Node >= 23.6 with native TypeScript type stripping.",
  );
  process.exit(1);
}

register(new URL("./ts-source-hooks.mjs", import.meta.url));

const { pluginPlatformConfigSchema } = await import(
  new URL("../../../packages/runtime/src/config/platform-config.ts", import.meta.url)
);

const docsRoot = fileURLToPath(new URL("../src/content/docs/", import.meta.url));
const referencePages = ["en/reference/config-fields.md", "zh-cn/reference/config-fields.md"];

const PRIMITIVE_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "date",
  "literal",
  "enum",
  "any",
  "unknown",
  "null",
  "undefined",
  "void",
]);

const WRAPPER_INNER_KEYS = new Set([
  "optional",
  "default",
  "prefault",
  "nullable",
  "readonly",
  "catch",
  "nonoptional",
  "success",
]);

function unwrap(schema) {
  let current = schema;
  while (current?.def) {
    const { type } = current.def;
    if (WRAPPER_INNER_KEYS.has(type) && current.def.innerType) {
      current = current.def.innerType;
      continue;
    }
    if (type === "lazy") {
      current = current.def.getter();
      continue;
    }
    if (type === "pipe") {
      current = current.def.out;
      continue;
    }
    return current;
  }
  return current;
}

function isPrimitiveLike(schema) {
  const inner = unwrap(schema);
  const { type } = inner.def;
  if (type === "union" || type === "intersection") {
    const options = type === "intersection" ? [inner.def.left, inner.def.right] : inner.options;
    return options.every(isPrimitiveLike);
  }
  return PRIMITIVE_TYPES.has(type);
}

function enumOptions(schema) {
  const inner = unwrap(schema);
  return inner.def.type === "enum" ? [...inner.options] : undefined;
}

function recordValueSchema(schema) {
  return unwrap(schema).valueType;
}

function collectSchemaPaths(schema, path, nodes, enums) {
  const inner = unwrap(schema);
  const { type } = inner.def;

  if (type === "never") return;
  if (type === "object") {
    if (path) nodes.add(path);
    for (const [key, child] of Object.entries(inner.shape)) {
      collectSchemaPaths(child, path ? `${path}.${key}` : key, nodes, enums);
    }
    return;
  }
  if (type === "array") {
    if (isPrimitiveLike(inner.element)) {
      nodes.add(path);
      const itemEnum = enumOptions(inner.element);
      if (itemEnum) enums.set(`${path}[]`, itemEnum);
      return;
    }
    collectSchemaPaths(inner.element, `${path}[]`, nodes, enums);
    return;
  }
  if (type === "record") {
    nodes.add(path);
    collectSchemaPaths(recordValueSchema(inner), `${path}.<id>`, nodes, enums);
    return;
  }
  if (type === "union" || type === "intersection") {
    if (isPrimitiveLike(inner)) {
      nodes.add(path);
      return;
    }
    const options = type === "intersection" ? [inner.def.left, inner.def.right] : inner.options;
    for (const option of options) {
      if (!isPrimitiveLike(option)) collectSchemaPaths(option, path, nodes, enums);
    }
    return;
  }

  nodes.add(path);
  const options = enumOptions(inner);
  if (options) enums.set(path, options);
}

const schemaNodes = new Set();
const schemaEnums = new Map();
collectSchemaPaths(pluginPlatformConfigSchema, "", schemaNodes, schemaEnums);

const DOCUMENTED_SUBTREE_SUMMARIES = new Set([
  "plugin_platform.workspaces.<id>.model_chain",
  "plugin_platform.workspaces.<id>.loop_guard",
  "plugin_platform.workspaces.<id>.git_repositories",
  "plugin_platform.workspaces.<id>.svn_repositories",
  "plugin_platform.workspaces.<id>.p4_repositories",
  "plugin_platform.workspaces.<id>.specialists",
  "plugin_platform.workspaces.<id>.skills",
  "plugin_platform.workspaces.<id>.knowledge",
  "plugin_platform.workspaces.<id>.background_budget",
  "plugin_platform.workspaces.<id>.retention",
]);

function normalizeDocPath(value) {
  return value.replaceAll(/<[^>]+>/gu, "<id>").trim();
}

const schemaNodePrefixes = new Set();
for (const node of schemaNodes) {
  const segments = node.split(".");
  for (let i = 1; i <= segments.length; i += 1) {
    schemaNodePrefixes.add(segments.slice(0, i).join("."));
  }
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/u, "")
    .replace(/\|$/u, "")
    .split(/(?<!\\)\|/u)
    .map((cell) => cell.replaceAll("\\|", "|").trim());
}

function isTableDelimiterRow(cells) {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

function parseReferencePage(relativePath) {
  const absolutePath = `${docsRoot}${relativePath}`;
  const lines = readFileSync(absolutePath, "utf8").split(/\r?\n/u);
  const fieldPaths = new Set();
  const enumRows = [];

  let tableKind = null;
  for (const line of lines) {
    if (!line.trimStart().startsWith("|")) {
      tableKind = null;
      continue;
    }
    const cells = splitTableRow(line);
    if (isTableDelimiterRow(cells)) continue;
    if (tableKind === null) {
      const header = cells[0];
      if (header === "Field" || header === "字段") tableKind = "field";
      else if (header === "Concept" || header === "概念") tableKind = "enum";
      else tableKind = "other";
      continue;
    }
    if (tableKind === "field") {
      for (const match of cells[0].matchAll(/`([^`]+)`/gu)) fieldPaths.add(normalizeDocPath(match[1]));
    } else if (tableKind === "enum") {
      enumRows.push({
        concept: cells[0],
        values: [...cells[1].matchAll(/`([^`]+)`/gu)].map((m) => m[1]),
      });
    }
  }

  return { fieldPaths, enumRows, absolutePath };
}

const enumConceptPaths = [
  "plugin_platform.host.allow_in_process_trust[]",
  "plugin_platform.defaults.language",
  "plugin_platform.defaults.knowledge.fusion.strategy",
  "plugin_platform.workspaces.<id>.outputs.channels[].no_problem_policy",
  "plugin_platform.workspaces.<id>.outputs.channels[].diagram.mode",
  "plugin_platform.workspaces.<id>.outputs.channels[].diagram.labels",
  "plugin_platform.workspaces.<id>.outputs.channels[].diagram.feishu_upload.scope",
];

const violations = [];
function violation(relativePath, message) {
  violations.push(`${relativePath}: ${message}`);
}

const pages = new Map();
for (const relativePath of referencePages) {
  pages.set(relativePath, parseReferencePage(relativePath));
}

for (const summaryPath of DOCUMENTED_SUBTREE_SUMMARIES) {
  if (!schemaNodePrefixes.has(summaryPath)) {
    throw new Error(`DOCUMENTED_SUBTREE_SUMMARIES entry \`${summaryPath}\` no longer exists in the schema`);
  }
  for (const [relativePath, page] of pages) {
    if (!page.fieldPaths.has(summaryPath)) {
      violation(relativePath, `subtree summary \`${summaryPath}\` is missing from the reference`);
    }
  }
}

for (const [relativePath, page] of pages) {
  for (const node of schemaNodes) {
    const isLeaf =
      !schemaNodes.has(`${node}[]`) &&
      !schemaNodes.has(`${node}.<id>`) &&
      ![...schemaNodes].some((other) => other.startsWith(`${node}.`));
    if (isLeaf && !isSchemaLeafDocumented(node, page.fieldPaths, DOCUMENTED_SUBTREE_SUMMARIES)) {
      violation(relativePath, `schema field \`${node}\` is not documented`);
    }
  }

  for (const fieldPath of page.fieldPaths) {
    const candidates = [fieldPath, fieldPath.replace(/\[\]$/u, "")];
    if (!candidates.some((candidate) => schemaNodePrefixes.has(candidate))) {
      violation(relativePath, `documented field \`${fieldPath}\` does not exist in the schema`);
    }
  }

  if (page.enumRows.length !== enumConceptPaths.length) {
    violation(
      relativePath,
      `enum reference table has ${page.enumRows.length} rows, expected ${enumConceptPaths.length}`,
    );
  } else {
    for (const [index, row] of page.enumRows.entries()) {
      const schemaPath = enumConceptPaths[index];
      const options = schemaEnums.get(schemaPath);
      if (!options) {
        throw new Error(`enumConceptPaths entry \`${schemaPath}\` did not resolve to a schema enum`);
      }
      if (row.values.join(",") !== options.join(",")) {
        violation(
          relativePath,
          `enum row "${row.concept}" lists [${row.values.join(", ")}] but schema \`${schemaPath}\` is [${options.join(", ")}]`,
        );
      }
    }
  }
}

const [enPage, zhPage] = referencePages.map((path) => pages.get(path));
for (const fieldPath of enPage.fieldPaths) {
  if (!zhPage.fieldPaths.has(fieldPath)) {
    violation("zh-cn/reference/config-fields.md", `field \`${fieldPath}\` is documented in en but missing in zh-cn`);
  }
}
for (const fieldPath of zhPage.fieldPaths) {
  if (!enPage.fieldPaths.has(fieldPath)) {
    violation("en/reference/config-fields.md", `field \`${fieldPath}\` is documented in zh-cn but missing in en`);
  }
}

if (violations.length > 0) {
  console.error("Configuration field reference validation failed:");
  for (const message of violations) {
    console.error(`- ${message}`);
  }
  console.error(
    `\nSchema source of truth: ${relative(process.cwd(), fileURLToPath(new URL("../../../packages/runtime/src/config/platform-config.ts", import.meta.url)))}`,
  );
  process.exit(1);
}

console.log(
  `Configuration field reference OK: ${schemaNodes.size} schema paths covered by en + zh-cn reference pages, ${enumConceptPaths.length} enum rows verified.`,
);
