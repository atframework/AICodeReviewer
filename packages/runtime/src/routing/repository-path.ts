import { Minimatch } from "minimatch";

import { createSdkError, ErrorCode } from "@aicr/plugin-sdk";

function hasControlCharacters(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}
const invalidSegment = (segment: string) => segment === "" || segment === "." || segment === "..";
const isRelative = (path: string) => !/^[A-Za-z]:/u.test(path) && !path.split("/").some(invalidSegment);

/** Match normalized repository-relative paths and include dotfiles on every platform. */
export function compileRepositoryPathRule(rule: string): (path: string) => boolean {
  if (!rule || Buffer.byteLength(rule, "utf8") > 4096) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_path_rule_size", { args: { rule } });
  }
  if (rule.includes("\\") || rule.startsWith("!") || /[[\]{}]/u.test(rule) || hasControlCharacters(rule)) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_path_rule_syntax_forbidden", { args: { rule } });
  }
  if (!isRelative(rule) || rule.split("/").some((segment) => segment !== "**" && segment.includes("**"))) {
    throw createSdkError(ErrorCode.InvalidContract, "errors.skill_path_rule_segment_invalid", { args: { rule } });
  }
  const matcher = new Minimatch(rule, {
    platform: "linux", dot: true, nobrace: true, noext: true, nocomment: true, nonegate: true, optimizationLevel: 0,
  });
  return (path) => {
    const relative = path.replaceAll("\\", "/");
    return isRelative(relative) && !hasControlCharacters(relative) && matcher.match(relative);
  };
}
