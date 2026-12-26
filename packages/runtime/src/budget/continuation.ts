import type { ModelMessage } from "@aicr/plugin-sdk/contracts/model";

// Limit the number of extra decisions as well as observing the session's
// own call count, deadline and budget. Each goes through the normal broker.
export const MAX_CONTINUATIONS = 2;

export function nextOutputPrompt(partial: string, availableTokens?: number): ModelMessage[] | undefined {
  const instruction = "The preceding report was truncated. Continue from its end, preserving the format. Return only the remaining text. Do not call tools.";
  // Keep the original evidence. When a full report cannot be inserted back into
  // the transcript, hand off its suffix without splitting a surrogate pair.
  const allowance = availableTokens === undefined ? Buffer.byteLength(partial) : (availableTokens - 64) * 3 - Buffer.byteLength(instruction);
  if (allowance < 1) return;
  const bytes = Buffer.from(partial);
  let start = Math.max(0, bytes.length - allowance);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  const tail = bytes.subarray(start).toString();
  return tail ? [{ role: "assistant", content: tail }, { role: "user", content: instruction }] : undefined;
}

/** Longest suffix/prefix match, linear even on repeated large Markdown blocks. */
export function mergeOutput(partial: string, next: string): string {
  if (!next || !partial) return partial || next;
  const length = Math.min(partial.length, next.length);
  const failure = new Uint32Array(length);
  for (let i = 1, matched = 0; i < length; i++) {
    while (matched && next[i] !== next[matched]) matched = failure[matched - 1]!;
    if (next[i] === next[matched]) matched++;
    failure[i] = matched;
  }
  let overlap = 0;
  for (let i = partial.length - length; i < partial.length; i++) {
    while (overlap && partial[i] !== next[overlap]) overlap = failure[overlap - 1]!;
    if (partial[i] === next[overlap]) overlap++;
  }
  return partial + next.slice(overlap);
}
