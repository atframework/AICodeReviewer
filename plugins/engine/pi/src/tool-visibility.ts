import { BuiltinTool } from "@aicr/plugin-sdk/contracts/tool";

export function clipToolNotice(notice: string, maxBytes: number): string {
  if (Buffer.byteLength(notice) <= maxBytes) return notice;
  const fallback = '{"code":"tool_result_unavailable"}';
  return Buffer.byteLength(fallback) <= maxBytes ? fallback : "";
}

/** Recover source coordinates when only part of a pinned read fits in the next input. */
export function previewPinnedRead(toolName: string, result: string, maxBytes: number): string | undefined {
  if (toolName !== BuiltinTool.GetReviewContext && toolName !== BuiltinTool.FetchMoreContext) return undefined;
  let decoded: Record<string, unknown>;
  try {
    decoded = JSON.parse(result) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof decoded?.["revision"] !== "string") return undefined;
  const revision = decoded["revision"];
  function fit(data: object) {
    const text = JSON.stringify(data);
    return Buffer.byteLength(text) <= maxBytes ? text : undefined;
  }
  if (toolName === BuiltinTool.GetReviewContext) {
    const files = decoded["changedFiles"];
    if (!Array.isArray(files)) return undefined;
    const paths: string[] = [];
    const base = decoded["baseRevision"];
    const view = { revision, ...(typeof base === "string" ? { baseRevision: base } : {}), truncated: true, changedPaths: paths, omittedPaths: files.length };
    let bytes = Buffer.byteLength(JSON.stringify(view));
    if (bytes > maxBytes) return undefined;
    for (const file of files) {
      if (typeof file?.path !== "string") continue;
      bytes += Buffer.byteLength(JSON.stringify(file.path)) + (paths.length ? 1 : 0);
      if (bytes > maxBytes) break;
      paths.push(file.path);
      view.omittedPaths--;
    }
    return JSON.stringify(view);
  }

  const path = decoded["path"];
  const first = decoded["startLine"];
  const content = decoded["content"];
  if (typeof path !== "string" || typeof first !== "number" || !Number.isSafeInteger(first) || first < 1 || typeof content !== "string") return undefined;
  const view = { revision, path, startLine: first, endLine: first - 1, content: "", truncated: true, nextLine: first };
  if (!fit(view)) return undefined;
  let bytes = Buffer.byteLength(JSON.stringify(view));
  const lines: string[] = [];
  // A bounded scan counts complete source lines. Partial lines never become evidence.
  const bounded = content.slice(0, maxBytes + 1);
  const pattern = bounded.length === content.length ? /[^\n]*\n|[^\n]+$/gu : /[^\n]*\n/gu;
  for (const [line] of bounded.matchAll(pattern)) {
    bytes += Buffer.byteLength(JSON.stringify(line)) - 2;
    if (bytes + 16 > maxBytes) break;
    lines.push(line);
    view.endLine = view.nextLine++;
  }
  view.content = lines.join("");
  return fit(view);
}
