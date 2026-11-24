# Model, Quota and Usage Sources

Read only the record for the external contract being changed. Dates describe the
last evidence check, not guaranteed current behavior. Retained records were not
revalidated by the 2026-09-12 layout change unless explicitly marked below.

## Completed-turn usage for the Live dashboard

- Sources:
  - <https://github.com/anomalyco/opencode/blob/v2.4.0/packages/cli/src/run/noninteractive.ts>
  - <https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/cli/cmd/run.ts>
  - <https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/json.md>
  - <https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/modes/print-mode.ts>
- Evidence: Completed CLI steps/messages are authoritative for usage; ignore cumulative deltas and replace the live preview on final accounting. OpenCode v2.4.0 still emits one `step_finish` per model turn with `part.tokens` (`input`, `output`, `reasoning`, `cache.{read,write}`) and `part.cost` (exercised 2026-11-23); Kilo upstream and pi-family sources were not refreshed in that pass.
- `last_checked`: 2026-11-23
- `next_review`: 2027-02-23
- `update_trigger`: Agent CLI output-mode changes or live usage parser changes.

## LLM quota exhaustion and transient throttling

- Sources:
  - <https://developers.openai.com/api/docs/guides/error-codes>
  - <https://platform.claude.com/docs/en/api/errors>
  - <https://platform.claude.com/docs/en/api/rate-limits>
  - <https://ai.google.dev/gemini-api/docs/api-errors>
  - <https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/quota>
  - <https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/deploy/error-code-429>
  - <https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InvokeModel.html>
  - <https://docs.bigmodel.cn/cn/api/api-code>
  - <https://api-docs.deepseek.com/zh-cn/quick_start/error_codes/>
  - <https://help.aliyun.com/en/model-studio/coding-plan-faq>
  - <https://docs.github.com/en/copilot/concepts/usage-limits>
- Evidence: Quota exhaustion needs durable provider codes/messages; HTTP 429 alone also means transient pressure. Agent stream/process errors require classification outside the direct gateway.
- `last_checked`: 2026-09-03
- `next_review`: 2026-12-03
- `update_trigger`: Re-check when a provider changes quota error codes/messages, when
  adding a provider kind, or before broadening `isLlmQuotaExhaustedError` to match a
  generic status or phrase.

## models.dev model metadata catalog

- Sources:
  - <https://models.dev/>
  - <https://github.com/anomalyco/models.dev>
  - <https://opencode.ai/docs/providers/>
  - <https://github.com/Zoo-Code-Org/Zoo-Code/blob/8d4ed32f0606a4c7f45aac959540508aeac0b0e2/packages/types/src/provider-settings.ts>
- Evidence: models.dev supplies provider/model metadata. Verify schema and provider IDs on refresh; do not infer stable search capabilities or current endpoint availability from a catalog row. Adapter injection must honor complete native model shapes and explicit user overrides.
  The 2026-11-24 snapshot contains 326 providers and 10182 models. Kimi Coding metadata is split into `kimi-code-plan-cn` and `kimi-code-plan-global`. The `https://api.kimi.com/coding/v1` preset uses the CN provider ID and preserves existing model IDs. GLM-5.4 is listed under `zhipuai-coding-plan` and `zai-coding-plan` (1M context, 131072 output). The [GLM-5.4 model guide](https://docs.z.ai/guides/llm/glm-5.4) confirms Coding Plan availability and lists the Model API as pending.
- `last_checked`: 2026-11-24
- `next_review`: 2027-02-23
- `update_trigger`: Re-check before changing the model-catalog fetch URL, the api.json field mapping into `ModelSpec`, the per-tool config-injection strategy, or the build-time fallback snapshot source.

## China platform endpoints (config UI provider presets)

- Sources:
  - <https://www.kimi.com/code/docs/> (Coding dual-protocol endpoints and current model IDs)
  - <https://platform.kimi.com/docs/api/overview> and <https://platform.kimi.ai/docs/api/overview> (China/global Open Platform)
  - <https://docs.bigmodel.cn/cn/guide/develop/claude/introduction> (Anthropic root and x-api-key)
  - <https://zcode.z.ai/en/docs/configuration> (BigModel/Z.AI general versus Coding endpoints; prepaid Anthropic account allowlisting)
  - <https://docs.z.ai/devpack/tool/claude> and <https://docs.z.ai/devpack/overview> (Coding endpoint and current GLM models)
  - <https://help.aliyun.com/zh/model-studio/base-url> (regional shared/workspace URLs, protocol roots and workload restrictions)
  - <https://help.aliyun.com/zh/model-studio/token-plan-overview> and <https://www.alibabacloud.com/help/en/model-studio/token-plan-overview> (Token Plan replaces new Coding Plan recommendations)
  - <https://help.aliyun.com/zh/model-studio/token-plan-personal-quick-start> and <https://www.alibabacloud.com/help/en/model-studio/token-plan-personal-quick-start> (Beijing/Singapore Token Plan protocols and isolated credentials)
  - <https://cloud.tencent.com/document/product/1823/130092> (Coding endpoint; only Auto remains a recommendation after excluding GLM-5 scheduled retirement)
  - <https://cloud.tencent.cn/document/product/1823/130060> (Token Plan dual-protocol endpoints)
  - <https://cloud.tencent.com/document/product/1823/135874> (TokenHub /v1/messages and x-api-key)
  - <https://api-docs.deepseek.com/guides/anthropic_api/> (Anthropic root and supported headers)
- Evidence: Official platform docs determine preset endpoints and account eligibility. models.dev validates catalog IDs and metadata, not current availability or billing. BigModel/Z.AI general prepaid accounts use OpenAI; Anthropic balance use needs a never-subscribed allowlisted account. Alibaba Coding Plan is omitted from new presets. Tencent Coding Plan omits retired models and GLM-5 scheduled to retire on 2026-10-09. Alibaba/Tencent Token Plan and TokenHub have Anthropic variants. Subscription compatibility does not authorize automated backend use; check the account's workload terms.
- Local contract: AICR Anthropic roots omit /v1. Direct/Claude/pi-family use that root; OpenCode/Kilo add /v1 for AI SDK. Protocol choice wins over catalog npm. Tests in llm/agents provider-presets and the browser suite exercise these paths without contacting providers. No live credential/billing acceptance is implied.
- `last_checked`: 2026-11-23
- `next_review`: 2027-02-23
- `update_trigger`: Endpoint, region, account restrictions, model retirement, catalog changes or SDK URL/auth behavior changes.

## China platform suggested model lists (2026-11-23)

- `last_checked`: 2026-11-23
- Sources: [Z.AI GLM Coding Plan overview](https://docs.z.ai/devpack/overview),
  [BigModel GLM Coding Plan overview](https://docs.bigmodel.cn/cn/coding-plan/overview),
  [Kimi Code docs](https://www.kimi.com/code/docs/),
  [Kimi Open Platform](https://platform.kimi.com/docs/api/overview),
  [Alibaba Cloud Model Studio](https://help.aliyun.com/zh/model-studio/base-url),
  [Alibaba Token Plan](https://help.aliyun.com/zh/model-studio/token-plan-personal-quick-start),
  [Tencent TokenHub / Token Plan](https://cloud.tencent.com/document/product/1823/130079),
  [DeepSeek API docs](https://api-docs.deepseek.com/guides/anthropic_api/).
- Evidence:
  - GLM Coding Plan overviews list `glm-5.4`, `glm-5.3` and `glm-5.3-flash` for every
    tier (1M context for GLM-5.4); models.dev lists `glm-5.4` under the Coding Plan
    providers only, so pay-as-you-go `zhipuai`/`zai` presets stay on `glm-5.3`/`glm-5.3-flash`.
  - Kimi Code lists six IDs (`k3.1-pro`, `k3.1-pro-highspeed`, `k3`, `k3-256k`,
    `kimi-for-coding`, `kimi-for-coding-highspeed`); Kimi Open Platform (`moonshotai*`)
    adds `kimi-k3.1-pro` and `kimi-k3.1-pro-highspeed`.
  - Alibaba Model Studio (`alibaba*`) leads with `qwen3.8-max`, `qwen3.8-flash`,
    `qwen3.7-plus` and `qwen3-coder-plus`; Alibaba Token Plan (`alibaba-token-plan*`)
    adds `qwen3.8-max`, `qwen3.8-flash`, `qwen3.7-plus`, `kimi-k2.7-code`, `glm-5.3`,
    `deepseek-v4-pro` and `deepseek-v4.1-flash`.
  - Tencent Token Plan & TokenHub promote GA `hy4` ahead of `hy3` (dropping `hy4-preview`).
  - DeepSeek primary IDs are `deepseek-v4-pro` and `deepseek-flash` (V4.1-Flash).
  - Endpoints were not re-verified and no live request was made.
- `update_trigger`: Model additions or retirements on these platforms, or a change to
  `suggestedModels`.

## Opt-in coding endpoint acceptance

- `last_checked`: 2026-09-22
- Sources: [Kimi endpoints](https://www.kimi.com/code/docs/),
  [Kimi thinking mode](https://www.kimi.com/code/docs/kimi-code/models.html),
  [BigModel Anthropic](https://docs.bigmodel.cn/cn/guide/develop/claude/introduction),
  [BigModel thinking mode](https://docs.bigmodel.cn/cn/guide/capabilities/thinking-mode).
  The BigModel HTML was read directly when the web reader timed out; it specifies
  `/api/anthropic/v1/messages` and `x-api-key`. Kimi documents both protocols and
  `thinking.type: disabled`, and requires the client's real identity.
- `providers-live.test.ts` verifies actual direct-client authentication, a bounded
  synthetic code response and usage for the two supplied accounts; details in
  [M30](../milestones/M30.md). It does not establish billing-pool accounting,
  retry behavior, CLI compatibility or review quality. Helpers never print raw
  upstream errors and only load local YAML when explicitly invoked.
- `update_trigger`: Protocol, model, auth or request-parameter changes; rerun only
  the affected account/protocol with an explicit bounded test invocation.
