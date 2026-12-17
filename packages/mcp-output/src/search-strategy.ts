import type { SearchCodeInput } from "./search-code.js";

// These are navigation hints, not a parser. Only specialize a single unambiguous identifier.
export function focusedSearch(input: SearchCodeInput): SearchCodeInput {
  const name = input.pattern;
  if (!input.intent || !/[A-Za-z0-9]/u.test(name) || !/^[A-Za-z_][A-Za-z_0-9]{0,127}$/u.test(name)) return input;
  const word = "\\b" + name + "\\b";
  const expressions = {
    definition: "(?:(?:\\b(?:class|struct|enum|interface|trait|type|function|def|fn|const|let|var|namespace|record|module|macro_rules!)\\s+|\\bfunc\\s+(?:\\([^)]*\\)\\s*)?|^\\s*#\\s*define\\s+)" +
      word + "|^\\s*(?:[\\w:<>,~*&]+\\s+)+(?:\\w+::)*" + word + "\\s*\\([^;]*\\)\\s*(?:const\\s*)?(?:\\{|$))",
    call: word + "\\s*(?:<[^;(){}]+>)?\\s*\\(",
    reference: word,
    config: "(?:[\"']?" + word + "[\"']?\\s*[:=]|\\b(?:getenv|Getenv|GetEnvironmentVariable)\\s*\\(\\s*[\"']" + name + "[\"'])",
    similar: "(?i)" + name.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").replace(/_+/gu, "[-_]?"),
  };
  return { ...input, pattern: expressions[input.intent], literal: false };
}

export function formatSearchPage(input: SearchCodeInput, source: string, changed?: ReadonlySet<string>): string {
  if (!input.compact && !input.intent) return source;
  const lines = source.split("\n");
  const rows: { file: string; suffix: string; score: number }[] = [];
  // Do not reinterpret colon-containing paths, warnings or an incomplete record.
  for (const line of new Set(lines)) {
    const m = /^([^:\r\n]+)(:[1-9]\d*:.*)$/u.exec(line);
    if (!m) return source;
    const path = m[1]!.replace(/^\.\//u, "");
    let score = 0;
    if (input.intent) {
      if (changed?.has(path)) score += 4;
      if (input.intent === "config" && /\.(?:yaml|yml|toml|ini|json|conf|env)$/iu.test(path)) score += 2;
      if (input.intent !== "similar" && /(?:^|\/)(?:tests?|docs?|examples?|fixtures?)\//iu.test(path)) score--;
      if (input.intent === "call" && /\b(?:function|func|def|fn)\s/u.test(m[2]!)) score--;
    }
    rows.push({ file: m[1]!, suffix: m[2]!, score });
  }
  rows.sort((a, b) => b.score - a.score);
  let previous = "";
  return rows.map(({ file, suffix }) => {
    const omit = input.compact && previous === file;
    previous = file;
    return (omit ? "" : file) + suffix;
  }).join("\n");
}
