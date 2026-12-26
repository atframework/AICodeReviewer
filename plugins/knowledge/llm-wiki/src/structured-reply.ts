import { readFileSync } from "node:fs";

import { createSdkError, ErrorCode, type Call } from "@aicr/plugin-sdk";
import type { ModelProvider, ModelReply, ModelRequest } from "@aicr/plugin-sdk/contracts/model";

const correction = readFileSync(new URL("../templates/correction.system.md", import.meta.url), "utf8");

export function decodeObject(text: string, error: string): unknown {
  const trimmed = text.trim();
  // A fence is a transport wrapper only. Reject prose, multiple objects,
  // nested wrappers and unfinished fences instead of searching for braces.
  const wrapper = /^\x60{3}(?:json)?[ \t]*\r?\n([\s\S]+)\r?\n\x60{3}$/iu.exec(trimmed);
  try {
    return JSON.parse(wrapper ? wrapper[1]! : trimmed) as unknown;
  } catch (cause) {
    throw createSdkError(ErrorCode.InvalidContract, error, { cause });
  }
}

export async function structuredReply<T>(model: Pick<ModelProvider, "complete">, request: ModelRequest, call: Call,
  minimumReply: string, parse: (reply: ModelReply) => T): Promise<T> {
  let validated: { reply: ModelReply; result: T } | undefined;
  const reply = await model.complete(request, call, {
    minimumReply, correction,
    validate(value) { validated = { reply: value, result: parse(value) }; },
  });
  return validated?.reply === reply ? validated.result : parse(reply);
}
