# AICodeReviewer 完整生产管理端补齐方案（方案 A）

本文档用于承接 `v1.0.0` 上线后暴露的管理端缺口，将当前精简原型页（[packages/dashboard](../../../packages/dashboard/src/renderer.ts)）升级为**带登录门禁、多标签运维视图、完整配置/模板/路由管理**的生产级管理端，作为后续 `/goal` 实施的精简设计依据。

> 架构与接口基线以 `spec.md`、`sdd.md`、`operations.md`、`packages.md` 及四张设计稿（`figures/{review-live,review-replay,skill-comparison,knowledge-comparison}.svg`）为准；不用考虑旧版单体兼容。

---

## 1. 当前缺口清单（v1.0.0 实测）

| 编号 | 现象 / 缺口 | 根因位置 |
| --- | --- | --- |
| D1 | 未登录打开 `/admin` 直接暴露插件列表、模板表与页面骨架，无独立登录页与会话管理 | `packages/dashboard/src/admin-api.ts` 未对 `GET /admin` 校验登录态；`@aicr/plugin-auth-local` 的 `authenticator` 未接入 Cookie 会话 |
| D2 | 每次需手填工作区名与粘贴原始 Token，无法在 29 个工作区间下拉切换 | `packages/dashboard/src/renderer.ts` 仅提供手填表单，未提供 `/api/admin/session` 与已授权工作区列表接口 |
| D3 | 「插件声明的动态 HTTP 路由」误显示为空（后端实际已挂载 39 条） | `admin-api.ts` 渲染 HTML 时未传入 `mountedRoutes`，前端也未渲染 `/api/admin/routes` 结果 |
| D4 | 右上角持续显示 `uninitialized`，且缺少配置查看/预览/发布/回滚界面 | 文件配置启动时 `configStore` 尚无 DB 世代；前端未接通 `/api/admin/effective-config` 与 `/api/admin/config/{preview,publish,rollback}` |
| D5 | 「模板与双语资源」中 `llm-wiki`、`specialists`、`skills` 多行显示 `en / MISMATCH` | `packages/server/src/bootstrap/platform-bootstrap.ts` 硬编码了 `locales: ["en"], parityOk: false`，且对应插件目录缺少 `zh-CN` 模板资源 |
| D6 | 缺少旧版完整运维标签页（概览、工作区/项目、模型提供方与模型链、事件与任务队列、配置编辑） | `packages/dashboard` 仅落地了实时详情、技能/知识对比与插件卸载面板，未补齐日常运维总览与只读观测视图 |

---

## 2. 目标认证与会话设计（登录门禁）

### 2.1 访问门禁原则

- **未登录访问 `GET /` 或 `GET /admin`**：服务端**仅返回**精简双语登录页（`#login-view`：用户名、密码、语言切换），**严禁在 HTML 或内联脚本中输出任何插件清单、动态路由、模板名、工作区名、配置世代或运行统计**。
- **已登录访问**：服务端检测到有效会话 Cookie 后渲染完整管理端，前端通过 `/api/admin/session` 获取当前身份与已授权工作区列表，默认选中首个可用工作区（或 URL/本地偏好的工作区）。
- **双模式鉴权兼容**：所有 `/api/admin/*` 接口（含 `admin-api.ts` 与 `live-details.ts` 的运行列表、详情与 SSE 流）同时支持：
  1. **浏览器会话 Cookie**（`aicr_admin_session`，`HttpOnly; SameSite=Lax; Path=/`，在 HTTPS 或 `X-Forwarded-Proto: https` 下自动加 `Secure`）；对 Cookie 鉴权的写请求（`POST`/`PUT`/`DELETE`）执行同源校验（`Origin`/`Referer` 或自定义防 CSRF Header）。
  2. **API Bearer Token**（`Authorization: Bearer <token>`），保持自动化脚本与无 Cookie 客户端可用。

### 2.2 会话接口与持久化

- `POST /api/admin/login`：复用 `@aicr/plugin-auth-local` 的 `authenticator.begin` → `respond` 校验 `AICR_ADMIN_USERNAME` / `AICR_ADMIN_PASSWORD`（或 `AICR_ADMIN_PASSWORD_HASH`）以及配置的本地用户；校验通过后生成高熵随机 Session ID，仅将 SHA-256 摘要与主体/工作区/过期时间写入 `StateStore`（集合 `admin_sessions`，重启后有效），默认 TTL 取 `session_ttl_seconds`（默认 `28800` 秒 / 8 小时），失败按固定节流保护防爆破并写入审计日志（不记录密码原文）。
- `POST /api/admin/logout`：立即删除/吊销 `StateStore` 中的会话记录并下发 `Max-Age=0` 清除 Cookie。
- `GET /api/admin/session`：返回 `{ authenticated: true, principal, role, workspaces, expiresAt }`；未登录返回 `401`。
- 撤销/停用用户或密码变更后，对应会话立即失效。

---

## 3. 完整管理端信息架构（多标签页）

保持 `packages/dashboard` 浏览器端代码**零 `node:*` 依赖**（仅依赖 `@aicr/plugin-sdk/browser`），完整支持 `zh-CN` / `en` 双语切换与桌面/窄屏响应式布局，绝不出现横向滚动溢出。

### 3.1 顶部全局栏

- 应用标题（`AICodeReviewer 管理端` / `AICodeReviewer Admin`）
- **工作区下拉选择器**：自动列出当前登录主体获授权的全部工作区（含 `default` 及所有配置的 GitHub / Gitea / GitLab / P4 / SVN 工作区），切换后同步刷新各标签页数据。
- **配置版本徽章**：有 DB 发布世代显示 `rev:<id>`；仅文件基线启动时显示可读标签 `文件配置基线 (v1.0.0)` / `File baseline (v1.0.0)`，不再显示 `uninitialized`。
- 语言切换（`中文 | English`）、当前登录用户名与 **退出登录** 按钮。

### 3.2 标签页清单与数据接口

| 标签页 | 核心展示与交互能力 | 对应后端只读/写接口（脱敏、零凭据原文） |
| --- | --- | --- |
| **概览（Overview）** | 单工作区显示评审、Worker、模型槽位、今日费用、后台预算与服务健康。全部工作区复用授权范围内的 7 天正式评审摘要，单次分组查询队列，批读当日账单与 P4 轮询状态。死信、待核价和轮询告警可按来源进入工作区 | `GET /api/admin/overview`，跨工作区使用 `?scope=all`。汇总分别校验评审、队列、运维和路由权限，验证见[概览回归](../../../packages/server/test/admin-global-overview.test.ts) |
| **工作区与项目（Projects）** | 全部已授权工作区列表（仓库来源 GitHub/Gitea/P4/SVN、报告语言、主模型与专项模型链、启用知识库、输出渠道数、最近一次评审状态），点击行一键切换当前工作区 | `GET /api/admin/workspaces` |
| **实时评审与回放（Live）** | 延续现有三栏实时详情与历史回放（DAG 任务图、计划版本 v1/v2 切换与复用跳转、影子任务、事件流筛选/跟随/暂停/断线续传、原始/可见/送模正文检查器、人工纠偏与 `manualSkill` 二次确认、7 天到期保留摘要） | 复用既有 `/api/admin/runs*` + SSE 流 |
| **事件与队列（Events & Queue）** | 分列展示入口受理、任务状态、评审结论与报告投递。按工作区和 `runId` 关联，入口和队列分别筛选、排序、分页。全部工作区视图只读，重试死信与取消任务须在所属工作区授权 | `GET /api/admin/events`、`GET /api/admin/queue`、`POST /api/admin/queue/:jobId/retry` |
| **模型与模型链（Models）** | 只读脱敏展示部署级 `model_bindings`（提供方、Endpoint、模型 ID、限流池、参考费率、环境变量名及已注入状态 boolean，**不返回 API Key**）以及当前工作区各槽位模型链分配表（主审 / 专项 / 技能路由 / 技能核查 / 知识提取 / 知识裁决，标注复杂/简单模型） | `GET /api/admin/models` |
| **插件与动态路由（Plugins & Routes）** | 已安装内置与托管插件列表（版本、状态、配置字段、安全卸载预览与执行）；完整列出当前工作区及全局共享的动态挂载 HTTP 路由（方法、路径、所属插件、鉴权方式，修复 39 条路由展示） | 复用 `GET /api/admin/plugins`、`GET /api/admin/routes`（支持 `scope=all\|workspace`）与 `plugin-data` 接口 |
| **技能评估（Skills）** | 完整保留并衔接 `skill-comparison.svg` 面板（正式分流、选择对照、完整评审、消融实验、修改建议与缺失草稿导出、人工修改后复核），保持禁止自动应用（`/apply` 返回 `405`） | 复用既有 `/api/admin/workspaces/:ws/skills/*` 与 `/api/admin/skills/optimizations*` |
| **知识库（Knowledge）** | 完整保留并衔接 `knowledge-comparison.svg` 六视图（实例概览、评审展开、四方案对比、作业管理、学习效果、自动优化策略灰度）及定期分区轮检进度与版本恢复 | 复用既有 `/api/admin/workspaces/:ws/knowledge/*` |
| **配置管理（Config）** | 查看当前工作区生效配置与逐字段继承来源（`default`/`workspace`/`db`）；支持结构化草稿编辑、差异预览、CAS 冲突校验发布与历史世代回滚 | 复用 `GET /api/admin/effective-config`、`GET /api/admin/config/history`、`POST /api/admin/config/{preview,publish,rollback}` |
| **模板资源（Templates）** | 统一查看公共与各插件模板清单、双语覆盖状态、单模板安全预览；补齐 `llm-wiki`、`specialists`、`skills` 的 `zh-CN` 模板资源，消除所有 `MISMATCH` | 复用并增强 `GET /api/admin/templates`（由实际磁盘/插件资源清单动态扫描，替代硬编码） |
| **预算与清理（Budget & Retention）** | 正式评审费用、30% 后台预算限额/预留/结算、25% 并发槽位、7 天执行详情到期清理与 7 天插件卸载清理进度 | 复用 `GET /api/admin/operations` |

---

## 4. 关键缺陷定点修复要求

1. **消除硬编码模板列表与 `MISMATCH`**：
   - 在 `plugins/knowledge/llm-wiki`、`plugins/policy/specialists`、`plugins/policy/skills` 内补齐对应 `zh-CN` 模板/提示词资源（与现有 `en` 保持语义一致、单一事实源），导出统一模板清单供 `platform-bootstrap.ts` 动态汇总，确保所有内置模板 `locales: ["zh-CN", "en"]` 且 `parityOk: true`。
2. **补齐动态路由展示与全局共享路由聚合**：
   - `GET /api/admin/routes` 支持返回当前工作区专属路由 + 全局共享路由（如 `/webhooks/github`、`/webhooks/gitea`、`/triggers/p4`），并标明作用域（`shared` vs `workspace`）。
3. **补齐事件受理记录持久化**：
   - 在 `pluginRouter` / `ReviewPipeline` 受理路径记录脱敏后的入站事件摘要（不包含原始签名、Headers 或请求体敏感字段），供 `GET /api/admin/events` 分页查询并按 7 天保留策略自动清理。
   - 对允许读取评审的工作区，[结果摘要](../../../packages/server/src/bootstrap/review-verdict.ts)读取最终报告的去重结果。仅完整、未跳过且有效问题为零的正式评审可显示 LGTM。任务状态与投递回执互不推导。跨轮比较沿用合并请求的工作区、来源、仓库、目标和打开序号，以相邻完整报告中的问题标识计算差集。
   - 列表仅缓存行版本及派生摘要，按批读取变更行。工作区权限、结论、问题数和严重程度筛选均在分页前执行。两表的筛选与页码按工作区范围在页面内存中保存，返回时重新鉴权读取数据。完整报告按需请求，见[双表回归](../../../packages/server/test/admin-review-verdict.test.ts)。
4. **保持既有架构红线不变**：
   - `packages/server` 保持薄宿主，零平台 URL 硬编码。
   - `packages/dashboard` 浏览器打包/导出代码零 `node:*` 导入，仅引用 `@aicr/plugin-sdk/browser`。
   - 所有只读与写接口均经 `Authorizer` 按工作区权限校验，越权返回 `403`，日志与响应严格脱敏。

---

## 5. 实施批次与验收标准

- **阶段 A1（登录门禁与会话层）**：实现 `POST /api/admin/login`、`POST /api/admin/logout`、`GET /api/admin/session`、持久化 `admin_sessions`、`GET /admin` 未登录门禁（零信息泄露）、Cookie + Bearer 双鉴权与写操作 CSRF 防护；覆盖单元与集成测试（含重启会话保留、退出即失效、错误密码拒绝、跨工作区 `403`）。
- **阶段 A2（后端运维观测 API 与双语模板补齐）**：新增 `/api/admin/overview`、`/api/admin/workspaces`、`/api/admin/models`、`/api/admin/events`、`/api/admin/queue`、`/api/admin/config/history`；修复 `/api/admin/routes` 共享+工作区聚合；补齐 `llm-wiki` / `specialists` / `skills` 的 `zh-CN` 模板并动态扫描，使所有内置模板 `parityOk: true`。
- **阶段 A3（多标签完整管理端 UI 与双语资源）**：升级 `packages/dashboard` 前端为完整的登录页 + 顶部工作区下拉栏 + 11 标签运维台，接入所有后端接口，补齐 `locales.ts` 中英文词条，消除 `uninitialized` 字面量与空路由显示。
- **阶段 A4（Playwright 浏览器门禁、文档同步与生产发布）**：
  - 扩展 `tests/browser/plugin-platform-dashboard.spec.ts`：覆盖未登录门禁零泄露、用户名/密码登录与退出、刷新会话保持、工作区下拉切换、11 个标签页桌面（`1440x900`）与窄屏（`390x844`）零横向溢出、中英文切换、动态路由展示、配置预览/发布/回滚、模板全 `OK` 无 `MISMATCH`、技能建议禁止自动应用。
  - 同步更新中英文公开文档（`docs/site/src/content/docs/{zh-cn,en}/`）与 `docs/design/plugin-platform/acceptance-report.md`。
  - 全量通过仓库基线门禁（ESLint、TypeScript、Vitest + 覆盖率、Markdownlint、`pnpm build`、`eval --validate-only`、`pnpm docs:check` & `docs:build`、`pnpm test:browser`、`git diff --check`）。
  - 升级版本号（`1.0.1` 或 `1.1.0`）、更新 `CHANGELOG.md`、提交推送，并按 `.agents/skills/remote-deployment/SKILL.md` 滚动部署至 `aicr.x-ha.com` 验证公网登录门禁、所有标签页只读接口与私有目录权限。
