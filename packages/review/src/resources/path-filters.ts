import { relative, resolve } from "node:path";

export function normalizePath(value: string): string {
  return value
    .replaceAll("\\", "/")
    .replace(/^\.\//u, "")
    .replace(/\/+/gu, "/")
    .replace(/^\/+|\/+$/gu, "");
}

export function normalizeChangedPath(sourceRoot: string, changedPath: string): string {
  const absolutePath = resolve(sourceRoot, changedPath);
  const relativePath = normalizePath(relative(sourceRoot, absolutePath));
  if (!relativePath || relativePath.startsWith("../") || relativePath === "..") {
    throw new RangeError(`Changed path ${changedPath} must stay within ${sourceRoot}`);
  }
  return relativePath;
}

export function filterFilesByWatchPath(
  files: readonly string[],
  watchPath: readonly string[] | undefined,
): string[] {
  if (!watchPath || watchPath.length === 0) return [...files];
  const normalizedWatchPath = watchPath.map((wp) => normalizePath(wp));
  return files.filter((file) =>
    normalizedWatchPath.some((wp) => file === wp || file.startsWith(`${wp}/`)),
  );
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replace(/\*\*/gu, "<<<GLOBSTAR>>>")
    .replace(/\*/gu, "<<<GLOB>>>")
    .replace(/\?/gu, "<<<QUESTION>>>");

  const withGlobstar = escaped
    .replace(/<<<GLOBSTAR>>>\//gu, "(?:.*/)?")
    .replace(/<<<GLOBSTAR>>>/gu, ".*")
    .replace(/<<<GLOB>>>/gu, "[^/]*")
    .replace(/<<<QUESTION>>>/gu, "[^/]");

  return new RegExp(`^${withGlobstar}$`, "u");
}

function createGlobMatcher(pattern: string): (file: string) => boolean {
  const normalizedPattern = normalizePath(pattern);
  const regex = globToRegex(normalizedPattern);
  const matchBasename = !normalizedPattern.includes("/");
  return (file: string) => {
    if (regex.test(file)) return true;
    if (!matchBasename) return false;
    return regex.test(file.split("/").at(-1) ?? file);
  };
}

export function filterFilesByPatterns(
  files: readonly string[],
  includePatterns: readonly string[] | undefined,
  excludePatterns: readonly string[] | undefined,
): string[] {
  let filtered = [...files];
  if (includePatterns && includePatterns.length > 0) {
    const includeMatchers = includePatterns.map((p) => createGlobMatcher(p));
    filtered = filtered.filter((file) => includeMatchers.some((matches) => matches(file)));
  }
  if (excludePatterns && excludePatterns.length > 0) {
    const excludeMatchers = excludePatterns.map((p) => createGlobMatcher(p));
    filtered = filtered.filter((file) => !excludeMatchers.some((matches) => matches(file)));
  }
  return filtered;
}
