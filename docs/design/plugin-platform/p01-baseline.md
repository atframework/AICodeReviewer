# P01 现行行为清单与性能基线

本记录为插件平台重构 **P01 批次**的可复核基线，采集于提交 `b68d2ffd`（Node `v26.14.0`，Windows `win32`，Vitest `5.1.2`，pnpm `10.20.0`）。所有数量、入口、行为和耗时均由现行源码及可重复回归套件直接验证：

- 固定回归样本：[p01-regression-suite.json](../../../eval/plugin-platform/p01-regression-suite.json)
- 自动化回归与基准测试：[p01-baseline-regression.test.ts](../../../packages/server/test/p01-baseline-regression.test.ts)
- 最近一次运行指标日志：`build/logs/p01-baseline-metrics.json`

## 改造前仓库基线门禁

| 门禁 | 执行命令 | 发现数量与结果 |
| --- | --- | --- |
| ESLint | `node node_modules/eslint/bin/eslint.js . --max-warnings=0` | 退出码 0，0 错误，0 警告 |
| TypeScript | `node node_modules/typescript/bin/tsc -b tsconfig.json --pretty false` | 退出码 0，11 个包全部通过 |
| 单元测试 | `node node_modules/vitest/vitest.mjs run --reporter=dot` | 314 个测试文件（292 通过 / 22 跳过），5,765 项用例（5,642 通过 / 123 跳过），耗时 78.22s |
| Markdown 检查 | `node node_modules/markdownlint-cli2/markdownlint-cli2-bin.mjs` | 253 个文件，0 问题 |
| 完整构建 | `cmd /c "pnpm build"` | 11 个运行时包全部构建成功 |
| Eval 结构校验 | `node packages/cli/dist/index.js eval --validate-only` | 7 个顶层回归样本校验通过 |
| P01 基线套件 | `node node_modules/vitest/vitest.mjs run packages/server/test/p01-baseline-regression.test.ts` | 6/6 通过，耗时 1.35s |

## 代码规模与包清单

| 包 | `src/` 文件数 | `test/` 文件数 | 核心职责（改造前） |
| --- | ---: | ---: | --- |
| `@aicr/agents` | 16 | 6 | Pi 1.9.0 内置 Worker、运行包生成、MCP/Lens/Subagents/WebSearch 桥接 |
| `@aicr/cli` | 6 | 13 | 10 个 CLI 命令（`serve`、`review`、`session`、`eval`、`replay`、`memory`、`migrate`、`lint`、`doctor`、`help`） |
| `@aicr/core` | 64 | 81 | 集中 Zod 配置 schema、`config-capabilities`、配置存储、队列、自动合批、Prompt 组装、脱敏、反思提取 |
| `@aicr/eval` | 3 | 1 | 离线评估校验、质量试点对照、路由留出集校准 |
| `@aicr/llm` | 10 | 13 | 8 种直连模型客户端、重试与回退网关、diff 压缩、models.dev 离线快照 |
| `@aicr/mcp-output` | 6 | 7 | 8 个 `aicr.*` MCP 工具（stdio / Streamable HTTP）与输出收集器 |
| `@aicr/outputs` | 17 | 26 | 15 种输出渠道、模板引擎、受管工单生命周期、图片/关系图、成员目录 |
| `@aicr/sandbox` | 10 | 4 | `native`、`docker`、`docker_socket`、`podman` 及 `k8s_pod`/`firecracker` 报错占位 |
| `@aicr/server` | 156 | 141 | 8,786 行 `bootstrap.ts`、HTTP 入口、Webhook、IM 回调与长连接、DAG 编排、专项、观测、Dashboard |
| `@aicr/store` | 40 | 24 | SQLite 与 PostgreSQL 业务库表、迁移、指标汇总、IM/反馈/质量/路由存储 |
| `@aicr/vcs` | 11 | 22 | Git、SVN、P4 适配器、多源辅助仓库 `context_repositories`、归因（blame） |

## 能力盘点与基线实测

### 1. 模型提供方（8 种）

源码入口：`packages/llm/src/index.ts`、`gateway.ts`、`anthropic.ts`、`google-ai-studio.ts`、`vertex-gemini.ts`、`bedrock.ts`、`github-copilot.ts`、`model-catalog.ts`。

| 提供方 `kind` | 协议与认证 | 回放请求数 | 单次延迟（ms） | 输入 / 输出 / 缓存读 Token | 估算费用（micros USD） |
| --- | --- | ---: | ---: | --- | ---: |
| `openai_compatible` | Chat Completions / Bearer | 1 | 12.33 | 1200 / 180 / 800 | 2,760 |
| `ollama` | OpenAI 兼容 / 本地免密 | 1 | 2.17 | 640 / 42 / 0 | 1,364 |
| `azure_openai` | Azure Chat / `api-key` + `api-version` | 1 | 2.00 | 900 / 120 / 300 | 2,040 |
| `anthropic` | Messages API / `x-api-key` | 1 | 1.41 | 1700 / 150 / 1000（写 200） | 3,700 |
| `google_ai_studio` | GenerateContent / `x-goog-api-key` | 1 | 1.37 | 1100 / 95 / 500 | 2,390 |
| `vertex_ai` | Vertex Gemini SSE / ADC OAuth2 | 1 | 0.31 | 1500 / 80 / 600 | 3,160 |
| `bedrock` | Converse EventStream / AWS SigV4 | 1 | 0.21 | 1200 / 110 / 400（写 100） | 2,620 |
| `copilot` | Copilot Responses/Messages / OAuth | 1 | 0.05 | 950 / 130 / 450 | 2,160 |

错误分类基线：429 + `insufficient_quota` 正确归类为额度耗尽（`isLlmQuotaExhaustedError = true`），400 + `maximum context length exceeded` 正确归类为上下文溢出（`isContextOverflowError = true`）。

### 2. 输出渠道（15 种）与模板归属

源码入口：`packages/core/src/config-capabilities.ts`（`CHANNEL_KINDS`）、`packages/outputs/src/index.ts`、`social-im.ts`、`template-engine.ts`、`templates/builtin/*.hbs`。

| 渠道 `kind` | 目标插件归属 | 现行模板来源 | 回放请求数 | 渲染摘要字节 | 延迟（ms） |
| --- | --- | --- | ---: | ---: | ---: |
| `gitea_pr_review` | `plugins/integration/gitea` | `summary.hbs` | 2 | 465 | 13.60 |
| `github_pr_review` | `plugins/integration/github` | `summary.hbs` | 2 | 465 | 2.93 |
| `github_issue` | `plugins/integration/github` | 隐式回退 `gitea_pr_review` | 1 | 445 | 4.93 |
| `github_problem_issue` | `plugins/integration/github` | 隐式回退 `gitea_pr_review` | 2 | 445 | 5.16 |
| `gitlab_mr_review` | `plugins/integration/gitlab` | `summary.hbs` | 1 | 465 | 1.43 |
| `gitlab_problem_issue` | `plugins/integration/gitlab` | 隐式回退 `gitea_pr_review` | 2 | 445 | 2.20 |
| `gitea_issue` | `plugins/integration/gitea` | `gitea-issue-summary.hbs` | 1 | 447 | 2.15 |
| `gitea_problem_issue` | `plugins/integration/gitea` | `gitea-issue-summary.hbs` | 2 | 447 | 2.17 |
| `feishu_bot` | `plugins/integration/feishu` | `feishu-summary.hbs` | 1 | 209 | 4.08 |
| `feishu_app` | `plugins/integration/feishu` | `feishu-summary.hbs` | 2 | 209 | 1.16 |
| `wecom_bot` | `plugins/integration/wecom` | `wecom-summary.hbs` | 1 | 209 | 2.76 |
| `wecom_app` | `plugins/integration/wecom` | `wecom-summary.hbs` | 2 | 209 | 1.41 |
| `slack_app` | `plugins/integration/slack` | 复用 `wecom-summary.hbs`（迁入 `im-render`） | 3 | 209 | 1.60 |
| `discord_bot` | `plugins/integration/discord` | 复用 `wecom-summary.hbs`（迁入 `im-render`） | 3 | 209 | 0.69 |
| `telegram_bot` | `plugins/integration/telegram` | 复用 `wecom-summary.hbs`（迁入 `im-render`） | 3 | 209 | 0.75 |

权限与安全守卫基线已验证：

- `FeishuAppClient` 拒绝非 `https://open.feishu.cn` / `https://open.larksuite.com` 端点。
- `SocialImClient` 拒绝未经 `refreshReadiness()` 核验的目的地发送（返回 `rejected / destination_not_ready`），并在响应缺少精确 `channel`/`chat.id` 匹配时归类为 `unknown`。
- `WeComAppClient` 拒绝空的 `users/parties/tags` 收件人列表。

### 3. 评审工具（8 个内置 MCP 工具）与 Pi 扩展

源码入口：`packages/mcp-output/src/server.ts`、`packages/agents/package.json`。

| 工具名 | 目标插件归属 | 副作用类型 | 输出字节 | 延迟（ms） | 权限/边界验证 |
| --- | --- | --- | ---: | ---: | --- |
| `aicr.get_review_commits` | `plugins/tools/review-data` | read | 153 | 1.36 | 严格 schema，返回挂起补拉指示 |
| `aicr.get_review_context` | `plugins/tools/review-data` | read | 153 | 0.34 | 严格空对象 schema |
| `aicr.report_problem` | `plugins/tools/review` | stage | 34 | 0.39 | 仅写暂存状态，不直接对外发布 |
| `aicr.publish_summary` | `plugins/tools/review` | stage | 34 | 0.36 | 仅写暂存状态 |
| `aicr.skip` | `plugins/tools/review` | stage | 71 | 0.30 | 记录跳过原因 |
| `aicr.fetch_more_context` | `plugins/tools/review-data` | read | 113 | 1.43 | 拒绝 `../../etc/passwd` 路径越界 |
| `aicr.search_code` | `plugins/tools/search` | read | 129 | 0.13 | 严格 schema，未配置索引时明确提示降级 |
| `aicr.try_blame` | `plugins/tools/review-data` | read | 179 | 0.32 | 仅返回只读归因请求 |

锁定的 Pi 运行时依赖：`@earendil-works/pi-ai@1.9.0`、`@earendil-works/pi-coding-agent@1.9.0`、`pi-lens@4.7.0`、`pi-mcp-adapter@7.0.1`、`pi-subagents@0.90.0`、`pi-web-access@0.49.0`。

### 4. 专项 Agent（9 类）与系统提示词（39 份）

源码入口：`packages/server/src/specialist-review.ts`、`review-business-risk.ts`、`candidate-verification.ts`、`prompts/system/`（22 份顶层提示词 + 12 份 `specialists/` + 5 份 `subagents/`）。

| 专项角色 | 允许机制 | 触发信号 | 回放请求数 | 延迟（ms） | 验证结论 |
| --- | --- | --- | ---: | ---: | --- |
| `access` | `wrong_scope` | `access` | 2 | 6.30 | `completed`（独立核验确认） |
| `deployment` | `unsafe_rollout` | `deployment` | 2 | 0.53 | `completed` |
| `concurrency` | `race` | `concurrency` | 2 | 0.40 | `completed` |
| `compatibility` | `contract_break` | `compatibility` | 2 | 0.35 | `completed` |
| `configuration` | `wrong_default` | `configuration` | 2 | 0.33 | `completed` |
| `performance` | `resource_regression` | `performance` | 2 | 0.32 | `completed` |
| `migration` | 5 项数据完整性机制 | `migration` | 3 | 0.27 | `completed`（连带触发 `recovery` 并按根因去重，仅核验 1 次） |
| `recovery` | 5 项数据完整性机制 | `transaction` | 2 | 0.26 | `completed` |
| `memory_safety` | 5 项内存安全机制 | `memory_safety` | 2 | 0.57 | `completed`（校验 `touchesMemorySafety` 与 `cause` 证据） |

### 5. 触发入口、认证、VCS、存储、管理端与部署

- **触发入口**：Webhook（`/webhooks/gitea`、`/webhooks/forgejo`、`/webhooks/github`、`/webhooks/gitlab`）、提交钩子（`/triggers/p4`、`/triggers/svn`）、机器 API（`POST/GET/cancel /api/v1/reviews`）、IM 回调与长连接（`/callbacks/im/:connection`、飞书/企微/Slack Socket Mode）、Admin 重评/长任务、CLI `review`、自动提交调度器与 PR 延期器。`scheduled`/`manual` 在 `config.ts` 中为 schema-only。
- **认证与授权**：Admin 本地口令会话（`admin-auth.ts`）、机器 API 作用域令牌与限流（`review-api-auth.ts`、`review-api-rate-limit.ts`）、Webhook 原始字节验签（`webhook-common.ts`）、GitHub App RS256 JWT + Installation Token（`github-app-token.ts`）、IM 操作者授权目录（`im/authorization-directory.ts`）。
- **VCS 与冷/热缓存基线**：
  - 本地 Git（3 个变更文件）：冷启动 `68.17 ms`，热重跑 `65.91 ms`。
  - 本地 SVN（`svnadmin` 真实仓库，1 个变更文件）：冷启动 `125.83 ms`，热重跑 `40.84 ms`。
  - P4 统一差异解析样本：`0.015 ms`（本机无 `p4d`，仅安装 `p4` 客户端）。
  - 进程内存基线：VCS 与全套回放基准期间堆增量 `+2.35 MiB`，峰值 RSS `185.96 MiB`。
- **存储、队列、缓存与沙箱**：SQLite（`better-sqlite3@13.2.0`）、PostgreSQL（27+ 业务表 + 配置表）、Redis（配置/队列/自动合批/目录）、Memory、本地文件系统；沙箱支持 `native`、`docker`、`docker_socket`、`podman`。
- **管理端与可观测性**：12 个 Dashboard 页签（`overview`、`live`、`projects`、`providers`、`routing`、`search`、`quality`、`improvement`、`runs`、`events`、`queue`、`config`），`/api/admin/*` 与 `/api/config/*` 接口，Prometheus `/metrics` 与 OTLP 推送。
- **部署能力**：多阶段 `deploy/Dockerfile`（含 `git`、`svn`、`p4-cli`、`podman`、`tgrep@v1.2.7`、`jaq@v3.1.2` 等）、`deploy/deploy.sh`、`deploy/Caddyfile.example`。

## 已核实的改造前缺口与不一致

1. **配置与启动强耦合**：`packages/server/src/bootstrap.ts` 达 8,786 行，新增任意渠道、模型或触发器需同步改动 `core/config.ts`、`config-capabilities.ts`、`config-ui-spec.ts`、`outputs` 与 `bootstrap.ts`。
2. **模板映射遗漏与跨渠道耦合**：`packages/outputs/src/template-engine.ts` 的 `BUILTIN_TEMPLATE_FILE_NAMES` 缺少 `github_issue`、`github_problem_issue`、`gitlab_problem_issue`（静默回退到 `gitea_pr_review`），且 `slack_app`/`discord_bot`/`telegram_bot` 硬编码复用 `wecom-summary.hbs`。
3. **Anthropic 用量字段不一致**：直接调用 `createAnthropicChatClient()` 时若上游响应无 `total_tokens` 则 `usage.totalTokens` 为 `undefined`，而 SSE 流解析器 `createBuiltinModelUsageReader()` 会补算 `promptTokens + completionTokens`。
4. **评审前资源发现不完整**：当前仅按变更文件拉取源码再扫描本地目录，无法对未改动祖先规则与技能做固定版本增量快照，且允许 `disable-model-invocation: true` 技能进入自动发现结果。
5. **实时详情无法跨进程持久回放**：`live-runs.ts` 仅存于进程内 `Map` 且运行结束即删除，缺少事件顺序日志、内容对象引用、7 天自动清理和访问审计。
6. **占位与未实现项**：`k8s_pod`、`firecracker`、`rabbitmq` 与 `storage.object.kind = s3` 在现行代码中仅为 schema 声明或报错占位；`scheduled`/`manual` trigger 无运行时解析器。
