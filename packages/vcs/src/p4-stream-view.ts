import { P4ReviewTargetError } from "./contracts.js";

export interface FixedP4StreamView {
  readonly name: string;
  readonly client: string;
  readonly insensitive: boolean;
  readonly mappings: readonly string[];
  readonly limits: readonly {
    readonly pattern: string;
    readonly change: string;
    readonly labelView?: readonly string[];
  }[];
}

function invalidView(): never {
  throw new P4ReviewTargetError("source_unavailable", "The P4 stream view cannot be represented safely.");
}

export function p4SpecLines(record: Readonly<Record<string, unknown>>, field: string): string[] {
  const key = new RegExp(`^${field}(\\d+)$`, "u");
  const lines: string[] = [];
  for (const [name, value] of Object.entries(record)) {
    const match = key.exec(name);
    if (!match) continue;
    const index = Number(match[1]);
    if (index >= 256 || typeof value !== "string" || value.length > 4096 || lines[index] !== undefined) invalidView();
    lines[index] = value;
  }
  if (Array.from(lines).some(value => value === undefined)) invalidView();
  return lines;
}

function rowTokens(row: string): string[] {
  const line = row.trim();
  const tokens: string[] = [];
  let end = 0;
  for (const match of line.matchAll(/[+&-]?"[^"]*"|[^\s"]+/gu)) {
    if (tokens.length === 0 ? match.index !== 0 : !/^[ \t]+$/u.test(line.slice(end, match.index))) invalidView();
    tokens.push(match[0].replaceAll('"', ""));
    end = match.index + match[0].length;
  }
  if (end !== line.length) invalidView();
  return tokens;
}

export function p4ChangeViewRow(row: string): { pattern: string; limit: string } {
  const tokens = rowTokens(row);
  const match = tokens.length === 1 ? /^(\/\/[^@]+)@([^@]+)$/u.exec(tokens[0]!) : null;
  if (!match) invalidView();
  return { pattern: match[1]!, limit: match[2]! };
}

function compilePattern(pattern: string, insensitive: boolean) {
  if (!pattern.startsWith("//") || /[\\@#\p{Cc}\uFFFD]|%(?!25|2a|23|40)/iu.test(pattern) ||
      pattern.slice(2).split("/").some(part => part === "" || part === "." || part === "..")) invalidView();
  const parts = pattern.split(/(\.\.\.|\*)/u);
  const wildcards = parts.filter((_, index) => index % 2 === 1).join(" ");
  // Stream-generated Ignored entries can have a recursive wildcard on either side of a name.
  if (parts.length > 9 || (wildcards.match(/\.\.\./gu) ?? []).length > 2) invalidView();
  const expression = new RegExp(`^${parts.map((part, index) => index % 2 === 0
    ? part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
    : part === "..." ? "(.*)" : "([^/]*)").join("")}$`, insensitive ? "iu" : "u");
  return {
    wildcards, expression,
    expand: (captures: readonly string[]) => parts.map((part, index) => index % 2 === 0 ? part : captures[(index - 1) / 2]).join(""),
  };
}

export function intersectP4Pattern(pattern: string, scope: string): string | undefined {
  const prefix = pattern.split(/\.\.\.|\*/u, 1)[0]!;
  if (prefix.startsWith(`${scope}/`)) return pattern;
  if (`${scope}/`.startsWith(prefix)) return `${scope}/...`;
  return undefined;
}

/**
 * Translate the server-generated client view without creating a P4 client.
 * Keep overlay candidates in precedence order. Only the caller can determine
 * which depot revisions existed and which source paths it may read.
 */
export function compileP4StreamView(view: FixedP4StreamView) {
  const clientPrefix = `//${view.client}/`;
  if (!/^aicr-fixed-[a-z0-9]+$/u.test(view.client) || !view.mappings.length || view.mappings.length > 256 ||
      view.limits.length > 256) invalidView();
  const mappings = view.mappings.map(row => {
    const [left, right, extra] = rowTokens(row);
    if (!left || !right?.startsWith(clientPrefix) || extra !== undefined) invalidView();
    const op = /^[+&-]/u.exec(left)?.[0] ?? "";
    const depot = op ? left.slice(1) : left;
    const source = compilePattern(depot, view.insensitive);
    const destination = compilePattern(right, view.insensitive);
    if (source.wildcards !== destination.wildcards) invalidView();
    return { op, depot, source, destination };
  });
  const limits = view.limits.map(({ pattern, change, labelView }) => {
    if (!/^[1-9]\d{0,9}$/u.test(change) || Number(change) > 2147483647) invalidView();
    const label = labelView?.map(row => {
      const [path, extra] = rowTokens(row);
      if (!path || extra !== undefined) invalidView();
      const excluded = path.startsWith("-");
      return { excluded, expression: compilePattern(excluded ? path.slice(1) : path, view.insensitive).expression };
    });
    return { change: Number(change), expression: compilePattern(pattern, view.insensitive).expression, label };
  });
  const key = (path: string) => view.insensitive ? path.toLowerCase() : path;
  const sourcePaths = (path: string) => {
    const localPaths = new Map<string, string>();
    for (const { op, source, destination } of mappings) {
      const match = source.expression.exec(path);
      if (!match) continue;
      const local = destination.expand(match.slice(1)).slice(clientPrefix.length);
      if (op === "-") localPaths.delete(key(local));
      else {
        if (op !== "&") localPaths.clear();
        localPaths.set(key(local), local);
      }
    }
    return localPaths;
  };
  const candidates = (path: string): string[] => {
    const sources = new Map<string, string>();
    for (const { op, source, destination } of mappings) {
      const match = destination.expression.exec(clientPrefix + path);
      if (!match) continue;
      const depot = source.expand(match.slice(1));
      const id = key(depot);
      if (op === "-") sources.delete(id);
      else {
        if (op === "") sources.clear();
        if (sourcePaths(depot).has(key(path))) {
          sources.delete(id);
          sources.set(id, depot);
        }
      }
    }
    return [...sources.values()].reverse();
  };
  return {
    candidates,
    pathsFor: (source: string) => [...sourcePaths(source).values()]
      .filter(path => candidates(path).some(depot => key(depot) === key(source))),
    samePath: (first: string, second: string) => key(first) === key(second),
    sourceSpecs: mappings.filter(mapping => mapping.op !== "-").map(mapping => mapping.depot),
    changeLimit: (path: string, head: number): number | undefined => {
      let result = head;
      for (const { change, expression, label } of limits) {
        if (!expression.test(path)) continue;
        if (label?.length && label.findLast(rule => rule.expression.test(path))?.excluded !== false) return undefined;
        result = Math.min(result, change);
      }
      return result;
    },
  };
}
