import { expect, it } from "vitest";
import { compactBuiltinReads } from "../src/builtin.js";

it("keeps one full read per argument and value in the current context without touching outputs or errors", () => {
  const text = "pinned source".repeat(100);
  const read = (id: string, name: string, path: string, value = text, isError = false) => [
    { role: "assistant", content: [{ type: "toolCall", id, name, arguments: { path } }] },
    { role: "toolResult", toolCallId: id, toolName: name, isError, content: [{ type: "text", text: value }] },
  ] as Parameters<typeof compactBuiltinReads>[0];
  const tool = "aicr_fetch_more_context";
  const first = read("one", tool, "src");
  const second = read("two", tool, "src");
  const other = [...read("three", tool, "other"), ...read("four", tool, "src", text + "new"),
    ...read("five", tool, "src", text, true), ...read("six", "aicr_report_problem", "src"),
    ...read("seven", "aicr_report_problem", "src")];
  const messages = [...first, ...second, ...other];
  const result = compactBuiltinReads(messages);
  expect(result.slice(0, 3)).toEqual(messages.slice(0, 3));
  expect(result[3]).toMatchObject({ toolCallId: "two", content: [{ text: expect.stringContaining("Identical read.") }] });
  expect(result.slice(4)).toEqual(other);
  expect(compactBuiltinReads(second)).toEqual(second);
  expect(messages[3]).toMatchObject({ content: [{ text }] });
  expect(JSON.stringify(result).length).toBeLessThan(JSON.stringify(messages).length - 1000);
});
