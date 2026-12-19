# 评审提示词设计依据

本文保留当前默认 prompt 的设计取舍和验证入口。初始交付历史见
[M0.5](ai/milestones/M0.5.md)；运行时约定以代码及
[架构 §3.6](ai/architecture.md#36-prompt-manager-与-ai-资产装配) 为准。
阅读时选择对应章节，无需先通读里程碑或工具手册。

## 上下文分层

仓库维护入口是 `AGENTS.md`，任务流程由 `.agents/skills/` 提供，较长的约定按任务
进入专题引用。Agent Skills 标准将元数据、skill 正文和参考文件分层加载；官方
创作指南建议只保留 agent 缺少的项目知识，并写明每份引用的读取条件。[^1]

据此，根规则、技能索引、坑点导航和来源导航分别保留一个职责。删除近义约束、
通用教程和事故经过；保留会影响决策的条件、约定、代码与测试入口。单纯拆分文件
不能降低负担，入口还必须避免“读取所有引用”的指令。

维护 agent 与应用内评审 agent 的装配不同。`prompt-manager.ts` 发现并摘要规则，
`runtime-bundle.ts` 物化生效资产。应用 prompt 的安全和输出约束必须自包含，不能
依赖维护仓库中的相对链接。Claude 的维护入口继续通过 `@AGENTS.md` 引用共享规则。[^2]

## 默认评审策略

作者意图和工具正文只提供待核实信息。固定基线的路径规则补充审查重点。主审可按风险选择一个专项复核者，分别判断缺陷和建议，宿主再核对证据引用。见[评审流程与角色](ai/builtin-agent-whitepaper.md#普通评审的执行流程)。

[专项提示词](../prompts/system/specialists/base.system.md)（各角色专注规则见 `prompts/system/specialists/*.system.md`，加载逻辑在 [specialist-review.ts](../packages/server/src/specialist-review.ts)）按迁移、恢复、权限、部署、并发、兼容性、配置、性能或内存安全限定核查机制。宿主按 `specialist_max_roles`（默认 4，范围 1–9）选择角色。可选的 CI 状态仅帮助定位，不证明因果。[独立核验提示词](../prompts/system/candidate-verification.system.md)接收单一主张与编号证据，区分新增行和只读调用方，分别判定问题与修复。会话内受限核查子 Agent（`prompts/system/subagents/*.system.md`）、嵌入式 worker 默认提示、反馈分类、作者归属、Issue 分诊、问题解决复核、大差异摘要与 JSON/follow-up 契约也统一维护在 `prompts/system/` 下，不在源码中硬编码。变更提示词需更新输入摘要并复测跨角色标签、同根因归并、无效引用、部分失败和[配对得失](ai/review-quality-plan.md#离线配对回放)。

| 目标 | 当前约束 | 验证入口 |
| --- | --- | --- |
| 可行动、低噪音 | 当前变更引入或加重、真实触发、明确影响；默认优先 0–5 条 | `prompts/system/code-reviewer.system.md`、eval fixtures |
| 有源码依据 | 非平凡逻辑读取完整变更文件，再查相关接口、调用方、schema 和测试 | `buildJsonToolContract`、MCP context tests |
| 受限探索 | 本地只读检查；缺失文件用有路径/原因的上下文请求，避免整仓抓取 | VCS scoped fetch / extra-context tests |
| 索引优先搜索 | 使用已声明可用的 `aicr.search_code`，再读当前评审 revision 的相关源文件 | `packages/mcp-output/src/search-code.ts`、`packages/server/src/tgrep-index.ts` |
| 等待上下文后判断 | pending 输出是临时结果；取回源码后重新验证 | orchestrator follow-up tests |
| 结构化结果 | 问题逐条 report；有问题时一份 summary（附主要调用链路、接口关系与数据层影响简图，VCS PR/MR/Issue 用 `mermaid`，IM 用受限紧凑文本图）；无问题用 skip | MCP collector / output repair / `im-markdown.test.ts` / `prompt-assets.test.ts` |
| 指令隔离 | 保护规则优先，diff/提交/issue 内容是数据 | Prompt Manager precedence/conflict tests |
| 批次范围固定 | 评审 sealed batch 的固定净差异，不按通知拆分或扩大范围 | auto-commit runtime / scheduler tests |

2026-11 复核了 Codex 默认指令与 review rubric、Claude Code 官方提示词定制和
审查建议，以及 PR-Agent 的公开评审提示词。默认模板已经采用规则分层、按变更
定位、核验源码和允许无发现等做法。Codex review rubric 还要求缩小定位范围，
核验仓库规则确实适用后给出文件和行号。本轮把这两条补进评审提示词。[^4][^5][^6]

Gemini CLI 将安全与工具协议放在可独立维护的系统层，项目知识放在 `GEMINI.md`。
Kilo 按 provider 选择基础提示。OpenCode 和 pi 根据可用工具渲染指引，
oh-my-pi 将工具与项目上下文分别装配。AICR 在运行时声明当前路径可用的搜索
能力，外部 Agent 通过 MCP 获取结果，内置 LLM 通过 JSON 调用等待后续上下文。[^8][^9][^10]

tgrep 的 `--max-count` 按文件计算，AICR 另对整次查询限制结果条数和字节数。
磁盘索引记录绝对路径，容器需要匹配其挂载位置的元数据。搜索结果用于定位源码，
无法覆盖的路径交给 VCS 上下文工具。[^7]

工具描述应明确参数、输出和错误/截断含义，让 agent 能选择下一步，减少重复检索。[^3]
本文采用的实现保留工具协议所需的局部提示；不同调用路径的 triage、问题解决判定、
压缩与格式修复提示词各自承担独立任务，不能仅因词汇重复而删除。

## 不采用的做法

- 不把“发现了哪些正常代码”写入问题报告或总结；无问题的 skip 是完整输出。
- 不用行数代替实际大小：单行约定也可能占用大量上下文。
- 不把 provider、CLI flags、依赖版本、完整 config schema 复制进常驻提示词。
- 不把 schema 接受字段写成已经接线的功能；不将计划中的 MCP 工具当作可用工具。
- 不把未重新验证的来源日期整体刷新为今天；旧记录只保留其原始证据范围。
- 不用静态体积、占位符测试或离线 fixture 校验声称真实模型质量提升。

## 修改与验证

长任务的 v2 worker 接受带阶段和模板版本的启动帧，以独立 system 消息装配规则，工作单留在 user 消息。只有 planner 和 replan 能看见计划提交工具。节点返回 `assessment, conclusion, citations, gap`，宿主按当前会话实际读取的固定源码验证引用。[执行模板](../prompts/system/agent-node.system.md) · [复核模板](../prompts/system/long-task-verify.system.md) · [规划模板](../prompts/system/agent-planner.system.md)

修改前检查默认 prompt、Prompt Manager、runtime bundle、MCP registry，以及
server 的 JSON/修复/triage/resolution 提示词。调整影响到哪个约定，就验证其调用
路径；避免为了统一行文改动独立判断策略。

保留 `REPO_INSTRUCTION_SUMMARIES`、`ACTIVE_SKILL_SUMMARIES`、`MEMORY_HINTS`、
`TASK_CONTEXT` 四个占位符及保护规则。已有 assembly 测试验证实际签入模板没有未展开
占位符；其余适用门禁见 [仓库基线](ai/AGENTS.repository-baseline.md)。

用典型任务走查 skill 触发和引用路径；用本地字节测量记录输入规模。需要判断精确率、
召回率或 agent 行为时，应在固定 fixture、模型和配置下另做对照评测。

## 来源

[^1]: Agent Skills，[规范](https://agentskills.io/specification)与[创作最佳实践](https://agentskills.io/skill-creation/best-practices)，核验于 2026-09-12。
[^2]: Anthropic，[Claude 项目记忆与导入](https://code.claude.com/docs/en/memory)，核验于 2026-09-12。
[^3]: Anthropic，[工具设计](https://www.anthropic.com/engineering/writing-tools-for-agents)，核验于 2026-09-12。
[^4]: Anthropic，[Claude Code 最佳实践](https://code.claude.com/docs/en/best-practices)、[Agent SDK 系统提示词](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts)与[评审文档](https://code.claude.com/docs/en/code-review)。
[^5]: OpenAI，[Codex 默认提示词](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/prompts/base_instructions/default.md)与 [review rubric](https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/review/rubric.md)。
[^6]: PR-Agent，[公开评审提示词](https://github.com/The-PR-Agent/pr-agent/blob/main/pr_agent/settings/pr_reviewer_prompts.toml)。
[^7]: Microsoft，[tgrep v1.2.7](https://github.com/microsoft/tgrep/tree/v1.2.7)的 CLI 帮助及 `tgrep-cli/src/search.rs`。
[^8]: OpenCode，[系统提示词装配](https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/system-prompt.ts)，以及 Kilo，[v7.8.27 provider 提示词](https://github.com/Kilo-Org/kilocode/blob/v7.8.27/packages/opencode/src/session/system.ts)。
[^9]: pi，[系统提示词源码](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/system-prompt.ts)，以及 oh-my-pi，[系统提示词装配](https://github.com/can1357/oh-my-pi/blob/main/docs/system-prompt-customization.md)与[默认模板](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/prompts/system/system-prompt.md)。
[^10]: Gemini CLI，[系统层与项目指令](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/system-prompt.md)与 [Core Mandates 源码](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/prompts/snippets.ts)。

其他评审设计与适配器证据按 [来源导航](ai/source-index.md) 读取；各条记录保留独立核验日期。
