import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const FRONTMATTER_RE = /^---(?:\r?\n)[\s\S]*?(?:\r?\n)---(?:\r?\n|$)/u;

/**
 * Load a bundled system prompt Markdown file from `prompts/system/`,
 * stripping optional YAML frontmatter and normalizing CRLF line endings.
 */
export async function loadAgentSystemPrompt(relativePath: string): Promise<string> {
  const filePath = fileURLToPath(new URL(`../../../prompts/system/${relativePath}`, import.meta.url));
  const raw = await readFile(filePath, "utf8");
  return raw.replace(FRONTMATTER_RE, "").replace(/\r\n/gu, "\n").trim();
}

/** Single-pass placeholder substitution without `$` replacement expansion. */
export function renderAgentPromptTemplate(
  template: string,
  variables: Readonly<Record<string, string>>,
): string {
  return template.replace(/\{\{([^{}]+)\}\}/gu, (match, key: string) =>
    Object.hasOwn(variables, key) ? variables[key]! : match);
}
