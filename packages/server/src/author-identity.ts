import { fileURLToPath } from "node:url";
import { loadSystemPromptTemplateSync } from "@aicr/core";
import type { ChatCompletionClient, ChatCompletionResult, ModelSpec } from "@aicr/llm";
import type { ChannelAuthorGuesser } from "@aicr/outputs";
import {
	classifyStructuredOutputFailure,
	logStructuredOutputFailure,
	providerHttpStatus,
} from "./structured-output-diagnostics.js";

export const AUTHOR_IDENTITY_SYSTEM_PROMPT = loadSystemPromptTemplateSync(fileURLToPath(
	new URL("../../../prompts/system/author-identity.system.md", import.meta.url),
));

/** A separate, bounded model call. Phone numbers/native IDs never enter its prompt. */
export function createAuthorIdentityGuesser(options: {
	readonly llm: ChatCompletionClient;
	readonly model: ModelSpec;
}): ChannelAuthorGuesser {
	return async (input, users) => {
		if (!users.length || users.length > 500) return undefined;
		const candidates = users.map((user, index) => ({ key: `u${index}`, names: user.names, aliases: user.aliases, emails: user.emails }));
		const content = JSON.stringify({
			submitter: {
				provider: input.provider, username: input.author?.username, display_name: input.author?.displayName,
				email: input.author?.email, p4_submitter_workspace: input.provider === "p4" ? input.submitterWorkspace : undefined,
			},
			candidates,
		});
		// Never truncate away competing candidates and then claim a unique match.
		if (content.length > 64_000) return undefined;
		const controller = new AbortController();
		let deadline: ReturnType<typeof setTimeout> | undefined;
		let timedOut = false;
		let result: ChatCompletionResult | undefined;
		try {
			result = await Promise.race([
				options.llm.complete({
					model: options.model, signal: controller.signal,
					messages: [{ role: "system", content: AUTHOR_IDENTITY_SYSTEM_PROMPT }, { role: "user", content }],
				}),
				new Promise<never>((_resolve, reject) => {
					deadline = setTimeout(() => { timedOut = true; controller.abort(); reject(new Error("Identity deadline exceeded")); }, 15_000);
				}),
			]);
			if (result.content.length > 4096) {
				const detail = classifyStructuredOutputFailure(result, "size", 4096);
				logStructuredOutputFailure({
					component: "author_identity", outcome: "invalid_output", detail,
					providerId: result.providerId, modelId: result.modelId,
					...(result.finishReason ? { finishReason: result.finishReason } : {}), reply: result,
				});
				return undefined;
			}
			const raw = result.content.trim().replace(/^```(?:json)?\s*/u, "").replace(/\s*```$/u, "");
			let answer: unknown;
			try {
				answer = JSON.parse(raw);
			} catch {
				const detail = classifyStructuredOutputFailure(result, "json", 4096);
				logStructuredOutputFailure({
					component: "author_identity", outcome: "invalid_output", detail,
					providerId: result.providerId, modelId: result.modelId,
					...(result.finishReason ? { finishReason: result.finishReason } : {}), reply: result,
				});
				return undefined;
			}
			if (!answer || typeof answer !== "object" || Array.isArray(answer)) {
				const detail = classifyStructuredOutputFailure(result, "schema", 4096);
				logStructuredOutputFailure({
					component: "author_identity", outcome: "invalid_output", detail,
					providerId: result.providerId, modelId: result.modelId,
					...(result.finishReason ? { finishReason: result.finishReason } : {}), reply: result,
				});
				return undefined;
			}
			const record = answer as Record<string, unknown>;
			if (Object.keys(record).some(key => key !== "candidate" && key !== "confidence")) {
				const detail = classifyStructuredOutputFailure(result, "schema", 4096);
				logStructuredOutputFailure({
					component: "author_identity", outcome: "invalid_output", detail,
					providerId: result.providerId, modelId: result.modelId,
					...(result.finishReason ? { finishReason: result.finishReason } : {}), reply: result,
				});
				return undefined;
			}
			if (record.candidate === null || record.confidence !== "high") return undefined;
			const index = candidates.findIndex(candidate => candidate.key === record.candidate);
			if (index < 0) {
				const detail = classifyStructuredOutputFailure(result, "reference", 4096);
				logStructuredOutputFailure({
					component: "author_identity", outcome: "invalid_output", detail,
					providerId: result.providerId, modelId: result.modelId,
					...(result.finishReason ? { finishReason: result.finishReason } : {}), reply: result,
				});
				return undefined;
			}
			return users[index]!.id;
		} catch (error) {
			const httpStatus = providerHttpStatus(error);
			logStructuredOutputFailure({
				component: "author_identity", outcome: timedOut ? "timeout" : "request_failed",
				providerId: options.model.providerId, modelId: options.model.modelId,
				...(httpStatus !== undefined ? { httpStatus } : {}),
			});
			return undefined;
		} finally {
			clearTimeout(deadline);
		}
	};
}
