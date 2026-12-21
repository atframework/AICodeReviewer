export class DuplicateJsonField extends Error {}

/** Reject duplicate keys including escaped spellings, without changing signed bytes. JSON.parse validates syntax. */
export function parseUniqueJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const tokens =
    text.match(
      /"(?:[^"\\]|\\.)*"|[{}[\]:,]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/gu,
    ) ?? [];
  const stack: (
    { object: true; keys: Set<string>; key: boolean } | { object: false }
  )[] = [];
  for (const token of tokens) {
    const parent = stack.at(-1);
    if (token === "{") {
      stack.push({ object: true, keys: new Set(), key: true });
      continue;
    }
    if (token === "[") {
      stack.push({ object: false });
      continue;
    }
    if (token === "}" || token === "]") {
      stack.pop();
      continue;
    }
    if (parent?.object === true) {
      if (token === ",") {
        parent.key = true;
        continue;
      }
      if (token === ":") {
        parent.key = false;
        continue;
      }
      if (parent.key && token.startsWith('"')) {
        const key = JSON.parse(token) as string;
        if (parent.keys.has(key)) throw new DuplicateJsonField("Duplicate JSON field.");
        parent.keys.add(key);
        parent.key = false;
      }
    }
  }
  return value;
}
