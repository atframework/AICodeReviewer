export function openAIReviewStream(model: string, content: string, promptTokens: number, completionTokens: number): string {
  const chunk = (choices: object[], usage?: object) => `data: ${JSON.stringify({
    id: "review-fixture", model, object: "chat.completion.chunk", choices, ...(usage ? { usage } : {}),
  })}\n\n`;
  return chunk([{ index: 0, delta: { role: "assistant", content }, finish_reason: null }])
    + chunk([{ index: 0, delta: {}, finish_reason: "stop" }])
    + chunk([], { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens })
    + "data: [DONE]\n\n";
}
