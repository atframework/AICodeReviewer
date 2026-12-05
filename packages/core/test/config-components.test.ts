import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  CONFIG_FIELD_INVENTORY,
  CONFIG_FIELD_INVENTORY_BY_PATH,
  appConfigSchema,
  collectSchemaFieldPaths,
  stableSerialize,
  valueKindFromSchemaType,
} from "../src/index.js";

/**
 * U24 consistency gate (architecture §3.16): the permanent field inventory must cover
 * exactly the schema-accepted leaves, with matching value kinds and defaults.
 * A schema change without an inventory update fails here, and so does an
 * inventory row pointing at a field the schema no longer accepts.
 */
describe("config field inventory gate (U24)", () => {
  const leaves = new Map(collectSchemaFieldPaths(appConfigSchema).map((leaf) => [leaf.path, leaf]));

  it("every schema leaf has exactly one declared inventory row with matching kind and default", () => {
    const problems: string[] = [];
    const declared = new Map<string, (typeof CONFIG_FIELD_INVENTORY)[number]>();
    for (const row of CONFIG_FIELD_INVENTORY) {
      if (row.schemaStatus === "passthrough") {
        if (leaves.has(row.path)) {
          problems.push(`passthrough row shadows a schema leaf: ${row.path}`);
        }
        continue;
      }
      if (declared.has(row.path)) {
        problems.push(`duplicate inventory row: ${row.path}`);
      }
      declared.set(row.path, row);
      const leaf = leaves.get(row.path);
      if (leaf === undefined) {
        problems.push(`inventory row has no schema leaf: ${row.path}`);
        continue;
      }
      if (row.schemaStatus === "removed" && leaf.typeName !== "ZodNever") {
        problems.push(`removed row is not a ZodNever leaf: ${row.path} (${leaf.typeName})`);
      }
      const kind = valueKindFromSchemaType(leaf.typeName);
      if (row.valueKind !== kind) {
        problems.push(`value kind mismatch at ${row.path}: inventory=${row.valueKind} schema=${kind}`);
      }
      if (row.hasDefault !== leaf.hasDefault) {
        problems.push(`default presence mismatch at ${row.path}: inventory=${row.hasDefault} schema=${leaf.hasDefault}`);
      } else if (row.hasDefault && stableSerialize(row.defaultValue) !== stableSerialize(leaf.defaultValue)) {
        problems.push(`default value mismatch at ${row.path}`);
      }
    }
    for (const path of leaves.keys()) {
      if (!declared.has(path)) {
        problems.push(`schema leaf has no inventory row: ${path}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("inventory rows are well-formed: ownership, entity kind, and UI control", () => {
    const controls = new Set(["text", "document", "number", "toggle", "select", "multiselect", "ordered-list", "map", "secret-ref", "secret-value", "matcher", "path-template"]);
    for (const row of CONFIG_FIELD_INVENTORY) {
      expect(controls.has(row.uiControl), `ui control for ${row.path}`).toBe(true);
      expect(["bootstrap", "business", "entity"]).toContain(row.ownership);
      if (row.ownership === "entity") {
        expect(row.entityKind, `entity kind for ${row.path}`).toBeDefined();
      }
      if (row.schemaStatus === "removed") {
        expect(row.valueKind, `removed row kind for ${row.path}`).toBe("never");
        expect(row.wired, `removed row wiring for ${row.path}`).toBe(false);
      }
      if (!row.wired) {
        expect(row.status, `unwired row must explain itself: ${row.path}`).toBeDefined();
      }
    }
  });

  it("all manageable review fields have a declared runtime consumer", () => {
    const unwiredGlobals = CONFIG_FIELD_INVENTORY.filter(
      (row) => row.path.startsWith("review.") && !row.path.startsWith("review.auto_commit") && !row.wired,
    ).map((row) => row.path);
    expect(unwiredGlobals).toEqual([]);
    for (const field of CONFIG_FIELD_INVENTORY.filter(row => row.path.startsWith("review.") && row.wired)) {
      expect(field.consumer, field.path).toBeTruthy();
    }
  });

  it("CONFIG_FIELD_INVENTORY_BY_PATH mirrors the inventory", () => {
    expect(CONFIG_FIELD_INVENTORY_BY_PATH.size).toBe(CONFIG_FIELD_INVENTORY.length);
    for (const row of CONFIG_FIELD_INVENTORY) {
      expect(CONFIG_FIELD_INVENTORY_BY_PATH.get(row.path)).toBe(row);
    }
  });

  it("all workspace instance fields belong to the locked workspace entity", () => {
    const fields = CONFIG_FIELD_INVENTORY.filter((field) => field.path.startsWith("workspaces.instances.*."));
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      expect(field, field.path).toMatchObject({ ownership: "entity", entityKind: "workspace" });
    }
  });

  it("workspace-layer sandbox fields are wired to their runtime consumer", () => {
    // H04: workspaces.defaults/instances.* sandbox merges into the analysis
    // selection consumed by the sandbox factory (regression guard).
    const fields = CONFIG_FIELD_INVENTORY.filter(
      (field) => (field.path.startsWith("workspaces.instances.*.sandbox.") || field.path.startsWith("workspaces.defaults.sandbox.")),
    );
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      expect(field.wired, field.path).toBe(true);
      expect(field.consumer, field.path).toContain("sandboxFactory");
    }
  });
});

describe("collectSchemaFieldPaths", () => {
  it("is deterministic across runs", () => {
    const first = collectSchemaFieldPaths(appConfigSchema);
    const second = collectSchemaFieldPaths(appConfigSchema);
    expect(stableSerialize(first)).toBe(stableSerialize(second));
  });

  it("fails closed on structural union options that disagree on a leaf's type", () => {
    const conflicting = z.object({
      u: z.union([
        z.object({ a: z.object({ b: z.string() }).strict() }).strict(),
        z.object({ a: z.object({ b: z.number() }).strict() }).strict(),
      ]),
    });
    expect(() => collectSchemaFieldPaths(conflicting)).toThrow(TypeError);
  });

  it("merges structural union and discriminated-union options under the union path", () => {
    // Primitive-only strict options stay value leaves (matcher precedent),
    // including discriminated unions and single-option degenerates.
    const primitiveOnly = z.object({ u: z.discriminatedUnion("kind", [z.object({ kind: z.literal("a") })]) });
    expect(collectSchemaFieldPaths(primitiveOnly).map((leaf) => leaf.path)).toEqual(["u"]);
    const nestedUnion = z.object({
      u: z.union([z.object({ a: z.object({ b: z.string() }).strict() }).strict(), z.object({ c: z.string() }).strict()]),
    });
    expect(collectSchemaFieldPaths(nestedUnion).map((leaf) => leaf.path)).toEqual(["u.a.b", "u.c"]);
    const shared = z.object({
      u: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("a"), nested: z.object({ value: z.string() }).strict() }).strict(),
        z.object({ kind: z.literal("b"), nested: z.object({ value: z.string() }).strict() }).strict(),
      ]),
    });
    const leaves = collectSchemaFieldPaths(shared);
    expect(leaves.map((leaf) => leaf.path)).toEqual(["u.kind", "u.nested.value"]);
    expect(leaves[0]?.enumValues).toEqual(["a", "b"]);
  });

  it("classifies unions of primitive-only strict objects as value leaves", () => {
    const matcherLike = z.object({
      u: z.union([
        z.object({ exact: z.string() }).strict(),
        z.object({ glob: z.string(), ignore_case: z.boolean().optional() }).strict(),
      ]),
    });
    const leaves = collectSchemaFieldPaths(matcherLike);
    expect(leaves.map((leaf) => leaf.path)).toEqual(["u"]);
    expect(leaves[0]?.typeName).toBe("union");
  });

  it("captures enum options and inherited object-level defaults", () => {
    const leaves = new Map(collectSchemaFieldPaths(appConfigSchema).map((leaf) => [leaf.path, leaf]));
    expect(leaves.get("agent.default")?.enumValues).toEqual(["builtin"]);
    expect(leaves.get("review.include")?.defaultValue).toEqual(["**/*"]);
    expect(leaves.get("agent.sandbox.kind")?.defaultValue).toBeUndefined();
  });

  it("matches parsing when a parent default supplies a value overriding a child default", () => {
    const schema = z.object({ choice: z.string().default("child") }).default({ choice: "parent" });
    expect(collectSchemaFieldPaths(schema)[0]?.defaultValue).toBe(schema.parse(undefined).choice);
  });

  it("tracks prefault defaults through Zod 4 pipe, lazy, refinement, and brand nodes", () => {
    const schema = z.object({
      defaulted: z.object({ choice: z.string().default("child") }).prefault({}),
      route: z.preprocess((value) => value, z.object({ kind: z.enum(["a", "b"]) }).strict()),
      lazy: z.lazy(() => z.object({ value: z.string() }).strict()),
      id: z.string().brand("ConfigId").superRefine(() => {}),
    });
    const parsed = schema.parse({ route: { kind: "a" }, lazy: { value: "x" }, id: "id" });
    const leaves = new Map(collectSchemaFieldPaths(schema).map((leaf) => [leaf.path, leaf]));
    expect(parsed.defaulted.choice).toBe("child");
    expect(leaves.get("defaulted.choice")?.defaultValue).toBe("child");
    expect(leaves.get("route.kind")?.enumValues).toEqual(["a", "b"]);
    expect(leaves.get("lazy.value")?.typeName).toBe("ZodString");
    expect(leaves.get("id")?.typeName).toBe("ZodString");
  });

  it("walks Zod 4 record values and keeps passthrough union options opaque", () => {
    const schema = z.object({
      mapping: z.record(z.string(), z.object({ value: z.string() }).strict()),
      choice: z.union([
        z.object({ known: z.string() }).passthrough(),
        z.object({ other: z.number() }).strict(),
      ]),
    });
    const leaves = collectSchemaFieldPaths(schema);
    expect(leaves.map((leaf) => leaf.path)).toEqual(["mapping.*.value", "choice"]);
    expect(leaves[1]?.typeName).toBe("union");
  });
});
