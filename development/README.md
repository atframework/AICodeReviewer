# AICR 开发指导手册与任务提示

本文件是面向本仓库维护者的**任务与部署备忘**，不是仓库全局常驻指令。

AI agent 开始工作时仍应优先遵守 `AGENTS.md`，并按任务类型读取相关 `.agents/skills/*/SKILL.md`。

**要求所有的任务都要深度调研后制定方案，不要瞎猜，按需更新文档、AI agent提示词、skill、example和 docs/ai/index.md 的路线图节，保持最佳实践。**

## 1. 使用原则

- 所有任务先深度调研再制定方案：读取 `AGENTS.md`、相关 skill、相关源码/测试/文档，必要时查官方资料；不要凭记忆猜实现、配置或环境状态。
- 方案中显式写清目标、约束、假设、验收方式，以及是否需要同步文档、AI agent 提示词、skill、example 和 `docs/ai/index.md` 的前瞻扩展；如果无需同步，也要说明原因。
- 输出给人或写入文档时按主题分段；不要把历史背景、secret、部署步骤混进同一段自由文本。
- 路线图入口是 `docs/ai/index.md`（前瞻扩展与里程碑归档）；需要稳定设计或历史阶段信息时，先读它，再按需打开对应文档。
- 修改代码时优先补测试；修改配置、输出通道、部署行为或公开工作流时，同步更新 `docs/ai/index.md` 前瞻扩展摘要、相关 `docs/`、`example/config.yaml` 与 `example/README.md`，或明确说明无需更新。
- 临时脚本、调试日志和一次性报告放在 `build/` 子目录下（如 `build/tmp/`、`build/logs/`），不放仓库根目录。运行前确保子目录存在。
- 只验证本轮新增或修复的能力；测试验收环境按第 8 节选择，生产签收仍以 Kilo Code 端到端验收为准。

## 2. 常用任务提示

### CodeReview

请分析当前路线图、相关架构文档和当前阶段代码实现，定位问题并修复；尽可能补齐单元测试。

执行顺序：

1. 读取 `AGENTS.md`、相关 skill，以及 `docs/ai/index.md`。
2. 读取 `docs/ai/index.md` 的前瞻扩展与里程碑归档，确认当前状态和下一步。
3. 按需读取 `docs/ai/architecture.md`、专题文档和相关源码/测试。
4. 制定小步可验证方案。
5. 修改代码、测试、文档和示例。
6. 最后一次修改后，按仓库验证顺序运行全部适用检查，并确认工具实际发现了预期文件或测试。

### 文档或 AI 资产维护

当任务涉及 prompt、skill、bridge 文件、`AGENTS.md`、`docs/ai/*` 或类似 AI-facing 资产时：

1. 先读取 `AGENTS.md` 与 `.agents/skills/ai-agent-maintenance/SKILL.md`。
2. 保持常驻指令短小，长篇稳定细节放入 `docs/ai/index.md` 可导航的文档。
3. 已完成阶段写入 `docs/ai/milestones/*.md`，不要回填到 `docs/ai/index.md` 前瞻扩展或 skill 正文。
4. 最后一次修改后至少运行真实的仓库 Markdown 门禁；若同时改到代码或配置，按完整验证链执行。静默或未扫描到预期文件的 `exit 0` 不算通过。

## 3. Secret 与凭据安全

- 永远不要打印 `development/secret/*`、、`.env` 或任何完整 secret 文件或配置文件中的secret信息。
- 只用 `yq -r '<json-path>' development/secret/secret.yaml` 提取当前步骤需要的单个值，并直接赋给变量或环境变量。
- 不要把 token、签名密钥、API key 发送给 LLM、日志系统、issue、PR 评论或 IM 输出。
- 如果终端输出、debug log 或报告中可能包含 secret，只说明风险和清理/轮换建议，不复述 secret 原文。
- 命令示例必须使用占位变量；不要把真实值写进文档、脚本或 prompt。

示例模式：

```bash
LLM_BASE_URL="$(yq -r '.llm.provider.xiaomimimo_token_plan.baseURL' development/secret/secret.json)"
LLM_TOKEN="$(yq -r '.llm.provider.xiaomimimo_token_plan.token' development/secret/secret.json)"
```

## 4. Secret selector 速查

### LLM 默认 selector

| 用途    | selector                            |
| ------- | ----------------------------------- |
| baseURL | `.llm.provider.kimi_coding.baseURL` |
| token   | `.llm.provider.kimi_coding.token`   |

### 生产模型优先级

| 顺序 | baseURL selector                                 | token selector                                 | 模型              |
| ---- | ------------------------------------------------ | ---------------------------------------------- | ----------------- |
| 1    | `.llm.provider.zhipu.baseURL`                    | `.llm.provider.zhipu.token`                    | `glm-5.3`         |
| 2    | `.llm.provider.kimi_coding.baseURL`              | `.llm.provider.kimi_coding.token`              | `k3-256k`         |
| 3    | `.llm.provider.kimi_coding.baseURL`              | `.llm.provider.kimi_coding.token`              | `kimi-for-coding` |

### 关闭/标记已解决分析模型优先级

| 顺序 | baseURL selector                                 | token selector                                 | 模型              |
| ---- | ------------------------------------------------ | ---------------------------------------------- | ----------------- |
| 1    | `.llm.provider.zhipu.baseURL`                    | `.llm.provider.zhipu.token`                    | `glm-5.3-flash`   |
| 2    | `.llm.provider.zhipu.baseURL`                    | `.llm.provider.zhipu.token`                    | `glm-5.3`         |
| 3    | `.llm.provider.kimi_coding.baseURL`              | `.llm.provider.kimi_coding.token`              | `k3-256k`         |
| 4    | `.llm.provider.kimi_coding.baseURL`              | `.llm.provider.kimi_coding.token`              | `kimi-for-coding` |

- 部署时将该优先级写入 `llm.model_chain.lifecycle`：首条目 `zhipu` / `glm-5.3-flash` 为默认模型，其后按上表顺序追加代码分析的整条链作为 fallback，再设置 `llm.triage_model_chain: lifecycle`。workspace defaults / instances 可用同名字段覆盖分组选择；各层均未配置时继承该 workspace 的主链组。旧数组配置需要先迁移，不能直接用于新版本。
- 适用面：Git 服务 issue/PR 的 triage 关闭决策，以及支持增量生命周期的 PR/MR 已解决问题复核和 `gitea_problem_issue` / `github_problem_issue` 的关闭或标记已解决。指纹、文件覆盖范围和提交祖先检查先生成候选，只有该模型链明确确认后才执行 destructive lifecycle action；调用失败、输出缺失或上下文不足时保持 open。
- `glm-5.3-flash` 已确认存在于 2026-09-02 刷新的 models.dev 打包快照 `zhipuai-coding-plan`（1M context / 131072 max output，订阅制价格为 0）；`zhipu` provider 需保持 `catalog_provider: zhipuai-coding-plan`（上游已把 `zhipu` id 改名，见[模型目录与失败处理](../docs/ai/pitfalls/AGENTS.config-and-state.md#model-catalog-and-failure-routing)）。模型端点是否可用仍以部署环境实测为准。
- `glm-5.4` 已确认存在于 2026-11-23 刷新的打包快照 `zhipuai-coding-plan` / `zai-coding-plan`（1M context / 131072 max output；按量付费的 `zhipuai` / `zai` 目录无此模型）。它未列入上表优先级，是否纳入由部署方决定。
- 管理页面 **Config → Providers** 新建 provider 时可用 **Platform preset** 预填上述平台的端点与 `catalog_provider`（含 Anthropic 兼容变体）；预设的目录映射和请求路径由 `packages/llm/test/provider-presets.test.ts` 守住，端点证据见 [来源地图](../docs/ai/sources/models-and-usage.md) “China platform endpoints”。selector 表中的 baseURL 若与预设不一致，以官方文档复核为准。

### VCS 与输出 selector

| 系统                           | 字段               | selector                                          |
| ------------------------------ | ------------------ | ------------------------------------------------- |
| Gitea                          | token              | `.integration.gitea.token`                        |
| Gitea                          | webhook secret     | `.integration.gitea.webhook_secret`               |
| Gitea                          | watch path         | `.integration.gitea.watch_path`                   |
| Gitea                          | include files      | `.integration.gitea.include_cr_file`              |
| Gitea                          | exclude files      | `.integration.gitea.exclude_cr_file`              |
| GitHub App (atframework/owent) | app_id             | `.integration.github-app-aicr.app_id`             |
| GitHub App (atframework/owent) | client_id          | `.integration.github-app-aicr.client_id`          |
| GitHub App (atframework/owent) | private key (b64)  | `.integration.github-app-aicr.private_key_b64`    |
| GitHub App (atframework/owent) | webhook secret     | `.integration.github-app-aicr.webhook.secret`     |
| GitHub atframework             | watch path         | `.integration.github-atframework.watch_path`      |
| GitHub atframework             | include files      | `.integration.github-atframework.include_cr_file` |
| GitHub atframework             | exclude files      | `.integration.github-atframework.exclude_cr_file` |
| GitHub owent                   | watch path         | `.integration.github-owent.watch_path`            |
| GitHub owent                   | include files      | `.integration.github-owent.include_cr_file`       |
| GitHub owent                   | exclude files      | `.integration.github-owent.exclude_cr_file`       |
| P4                             | username           | `.integration.p4.username`                        |
| P4                             | password           | `.integration.p4.password`                        |
| P4                             | depot path         | `.integration.p4.depot_path`                      |
| P4                             | port               | `.integration.p4.port`                            |
| P4                             | analysis workspace | `.integration.p4.workspace`                       |
| P4                             | watch path         | `.integration.p4.watch_path`                      |
| P4                             | include files      | `.integration.p4.include_cr_file`                 |
| P4                             | exclude files      | `.integration.p4.exclude_cr_file`                 |
| Feishu robot                   | webhook            | `.channel.feishu_robot.webhook`                   |
| Feishu robot                   | token              | `.channel.feishu_robot.token`                     |
| Feishu app                     | app secret         | `.channel.feishu_app.app_secret`                  |
| Feishu app                     | verify token       | `.channel.feishu_app.verification_token`          |
| Feishu app                     | encrypt key        | `.channel.feishu_app.encrypt_key`                 |
| 企业微信 robot                 | webhook            | `.channel.wxwork_robot.webhook`                   |
| 企业微信 app                   | secret             | `.channel.wecom_app.secret`                       |
| 企业微信 aibot                 | callback token     | `.channel.wecom_aibot.callback_token`             |
| 企业微信 aibot                 | callback AES key   | `.channel.wecom_aibot.callback_aes_key`           |
| 企业微信 aibot                 | 长连接 secret      | `.channel.wecom_aibot.lc_secret`                  |
| AICR server                    | global API key     | `.aicr.server.api_key`                            |
| AICR admin                     | username/password  | `.aicr.admin.username` / `.aicr.admin.password`   |
| Web search                     | Tavily API key     | `.aicr.web_search.tavily_api_key`                 |

### GitHub repo → trigger / workspace 映射

公网正式环境所有 GitHub 仓库统一走单个 GitHub App trigger `github`（App `atframework-aicr` 认证），`repos` 为显式白名单，每个仓库映射到独立 workspace；文件过滤规则在 trigger 上统一配置。

| GitHub 仓库                           | 远端 workspace                    |
| ------------------------------------- | --------------------------------- |
| `atframework/atsf4g-co`               | `github-atsf4g-co`                |
| `atframework/atsf4g-go`               | `github-atsf4g-go`                |
| `atframework/robot-go`                | `github-robot-go`                 |
| `atframework/atdtool`                 | `github-atdtool`                  |
| `atframework/atframe-utils-go`        | `github-atframe-utils-go`         |
| `atframework/generate-for-pb`         | `github-generate-for-pb`          |
| `atframework/libatapp-go`             | `github-libatapp-go`              |
| `atframework/libatbus-go`             | `github-libatbus-go`              |
| `xresloader/upload-to-github-release` | `github-upload-to-github-release` |
| `owent/hiredis-happ`                  | `github-hiredis-happ`             |
| `owent/libcopp`                       | `github-libcopp`                  |
| `owent/atframe_utils`                 | `github-atframe-utils`            |
| `owent/libatbus`                      | `github-libatbus`                 |
| `owent/libatapp`                      | `github-libatapp`                 |
| `owent/cmake-toolset`                 | `github-cmake-toolset`            |
| `owent/xresconv-gui`                  | `github-xresconv-gui`             |
| `owent/xresconv-cli`                  | `github-xresconv-cli`             |
| `owent/xresloader`                    | `github-xresloader`               |
| `owent/xres-code-generator`           | `github-xres-code-generator`      |
| `owent/xresloader-protocol`           | `github-xresloader-protocol`      |

- `/webhooks/github` 允许挂多个 GitHub trigger profile；服务端会先按 webhook secret 校验，再按 `repository.full_name` 选择最终 trigger。当前生产只用单 trigger；只有当不同仓库需要不同 `watch_path`、`include_cr_file`、`exclude_cr_file` 或凭据时才再拆分为独立 trigger。
- 远端 `.env` 统一使用 GitHub App 凭据：`AICR_GITHUB_APP_PRIVATE_KEY`（base64 PEM）和 `AICR_GITHUB_APP_WEBHOOK_SECRET`；无 PAT 变量。禁止互相复用或打印原文。
- App 安装必须实际覆盖白名单仓库，否则该仓库事件不会投递、API 调用也会 403。2026-09-11 实测安装覆盖：`atframework` 安装仅含 `atsf4g-co`、`atsf4g-go`；`owent` 安装仅含 `atframe_utils`、`hiredis-happ`、`libatapp`、`libatbus`、`libcopp`；`xresloader` 组织尚未安装 App。新增仓库需先在 GitHub 侧把仓库加入对应安装（或在 xresloader 组织安装 App），再同步上表与远端配置。

## 5. P4 操作边界

- P4 拉取必须保持最小范围，只拉取本次 review 必需文件，不做全仓库拉取。
- P4 trigger 当前通过 AICR API Key 保护；`p4.webhook_secret` 为预留项。
- P4 trigger 脚本：`example/p4-trigger.sh`。
- 运行 trigger 时使用环境变量：
  - `AICR_URL=<部署环境入口URL>`
  - `AICR_API_KEY` 通过 selector 提取并注入环境变量
  - `AICR_DEPOT_PATH` 通常可省略，默认使用服务端 `config.yaml` 的 P4 trigger `depot_path`
- 只有一个脚本需要覆盖服务端 depot 配置时，才设置 `AICR_DEPOT_PATH`。

## 6. 验收要求

### Kilo Code 生产签收

- 部署测试必须使用 **Kilo Code** 做至少一次完整端到端验证，确认真实 agent 路径可用，而不是只验证 direct LLM / `native-llm` 路径。
- `example/config.yaml` 的默认验收路径应保持 `agent.default: kilo`。
- Kilo CLI 可作为自动化烟测补充，但不能替代 Kilo Code 人工确认。
- 验收至少覆盖：触发入口（Gitea webhook 或 P4 trigger）→ VCS 最小拉取 / diff → Kilo agent → AICR MCP 工具提交 problem/summary → 输出通道（PR/MR/Issue/飞书/企微）。
- 在 Kilo `.kilo/mcp.json` 与外部 `aicr-output` stdio/HTTP MCP 服务补齐前，Kilo 验收只能算 agent/stdout tool-call 兼容路径通过，不能关闭外部 MCP 服务验收项。
- 生产发布前若 Kilo Code 无法完成 MCP 工具调用或输出发布，视为部署未通过。

### 本轮功能验证

- 不需要每次都全部重新验证；重点验证本轮新增功能、修复路径和受影响输出通道。
- 选择测试验收环境时按第 8.1 节执行；不要因为远程测试环境已知就跳过本地容器或 WSL2 能力探测。
- 文档-only 变更至少运行 markdownlint；若会影响镜像或部署包，仍需验证服务健康检查。
- 代码或配置变更按 `AGENTS.md` 默认验证顺序执行。

### Health check

远程服务地址：`<部署环境入口URL>`（反向代理到 `http://10.64.8.2:8090`）。

```bash
curl -sf <部署环境入口URL>/healthz
# 预期输出: ok
```

## 7. 远程部署备忘

### 7.1 公网正式环境

- 远程服务器：内网ip `10.0.4.9` , 公网ip: `42.192.55.130`（公网域名 `aicr.x-ha.com`）
- SSH 用户：通过 `yq '.deploy.normal.ssh.user' development/secret/secret.yaml` 提取
- SSH 端口：通过 `yq '.deploy.normal.ssh.port' development/secret/secret.yaml` 提取
- SSH key：通过 `yq '.deploy.normal.ssh.key_file' development/secret/secret.yaml` 提取文件名（该值是远程主机路径；本地部署用同名私钥的本地镜像副本）
- **部署目录**：`/home/tools/AICodeReviewer`
- 容器引擎：Podman
- 启动方式：systemd user 服务（quadlet）。部署用 `AICR_ENABLE_SYSTEMD=true bash deploy.sh`，由 podlet 生成 `~/.config/containers/systemd/aicr.container`（`--restart unless-stopped` 映射为 `Restart=always`，`--wanted-by default.target` + Linger 实现开机自启）。崩溃自动拉起、开机自启均由 `aicr.service` 负责；日常管理用 `systemctl --user status|restart|stop aicr.service`，不要再手工 `podman run -d` 起同名容器。podlet/quadlet 仅支持 podman 引擎；`AICR_ENGINE` 为 docker 等其他引擎时脚本会告警并回退到 `<engine> run -d`，不会生成 systemd 服务。docker 引擎主机也可选 `AICR_ENABLE_COMPOSE=true`（默认关闭）：deploy.sh 按 `<engine> compose` → `docker compose` → `docker-compose` 顺序发现 CLI，生成 `<部署目录>/docker-compose.yaml`（`restart: unless-stopped` + `init: true` + healthcheck，每次部署重写）后 `up -d` 保活；找不到 compose CLI 时告警回退 `<engine> run -d`。`AICR_ENABLE_COMPOSE` 与 `AICR_ENABLE_SYSTEMD` 互斥，同设会直接报错退出。
- 反向代理：<部署环境入口URL> → `http://10.0.4.9:8090`
- **动态配置（2026-09-16 部署起）**：`config_sources.database.enabled: true`，`backend: storage`（复用 `storage.database` 的 sqlite `/app/data/store.db`），namespace `default`；启动时把当时的 `config.yaml` 作为 `legacy_import` 基线（revision 0）导入配置库，管理端 `/api/admin/config` 与看板 **Config** 标签可发布数据库补充配置。
- 如果公网机本机监听了 TCP `3128`，`deploy.sh` 会自动探测这个 HTTP 代理并用于宿主下载与镜像构建；详细规则见下文“关于构建期 HTTP 代理”。

### 7.2 内网公共环境

- 远程服务器：`10.64.8.2`
- SSH 用户：`tools`
- SSH 端口：`36000`
- SSH key：`D:/workspace/keys/id_ed25519.it`
- **生产部署目录**：`/data/disk2/AICodeReviewer`
- **测试验收目录**：`/data/disk2/AICodeReviewerTest`（与生产完全隔离）
- 容器引擎：Podman
- 反向代理：`https://aicr.m-oa.com:6023` → `http://10.64.8.2:8090`

### 7.3 镜像源配置（国内部署必填）

构建镜像时默认使用 `debian:trixie-slim` + 官方 `node:lts-trixie-slim`
userspace（跟随官方 LTS 标签），两个阶段共享同一 Debian 13 基线。
国内环境建议切换 Debian apt、Kubernetes apt、npm、PyPI/pip
和 Docker static 下载源；如果目标机已经统一配置容器 registry mirror，通常
不必单独设置 `NODE_IMAGE`，只有需要覆盖默认拉取策略时再显式指定。
Perforce 官方 APT 仓库只发布 Ubuntu 代号源（已验证最新为 noble），其
`p4-cli` 构建可直接运行在 trixie 更新版 glibc 上；这样既保留官方 Perforce
包支持，又避免因切回 Alpine / Wolfi 而失去 `p4-cli` 的可安装性。

`deploy.sh` 与 `Dockerfile` 读取以下环境变量：

| 环境变量                      | 用途                                  | 默认值                                                         | 国内/镜像建议                                                      |
| ----------------------------- | ------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------ |
| `BASE_IMAGE`                  | Debian 13 (trixie) 基础镜像           | `debian:trixie-slim`                                           | 保持默认，或替换为自建/缓存的 Debian trixie mirror                 |
| `NODE_IMAGE`                  | Node LTS userspace 来源镜像           | `node:lts-trixie-slim`                                         | 默认不设置；如需显式覆盖，再填镜像仓库地址                         |
| `APT_MIRROR`                  | Debian apt 主档案包源                 | （使用镜像内置源）                                             | `http://mirrors.ustc.edu.cn/debian`（security 自动加 `-security`） |
| `PERFORCE_APT_DISTRO`         | Perforce apt 仓库 Ubuntu 代号         | `noble`                                                        | `noble`（Perforce 只发布 Ubuntu 源，勿改成 Debian 代号）           |
| `NPM_REGISTRY`                | pnpm/npm registry                     | `https://registry.npmjs.org`                                   | `http://mirrors.tencent.com/npm/`                                  |
| `NPM_STRICT_SSL`              | npm strict-ssl                        | `true`                                                         | `false`（HTTP 镜像必须）                                           |
| `PIP_INDEX_URL`               | Python pip simple index               | `https://pypi.org/simple`                                      | `https://mirrors.tencent.com/pypi/simple`                          |
| `PIP_TRUSTED_HOST`            | pip HTTP/私有源信任主机               | （空）                                                         | 使用 HTTPS 的腾讯源时留空                                          |
| `KUBERNETES_APT_REPO_BASE`    | `kubectl` APT 源 base                 | `https://pkgs.k8s.io/core:/stable:`                            | `https://mirrors.tencent.com/kubernetes_new/core:/stable:`         |
| `KUBERNETES_APT_REPO_VERSION` | `kubectl` minor 版本源                | `v1.37`                                                        | 需与集群 minor 相差不超过 1；例如 `v1.37`                          |
| `HELM_APT_REPO`               | Helm Debian/Ubuntu apt 源             | `https://packages.buildkite.com/helm-linux/helm-debian/any/`   | 腾讯源未提供 Helm 专用镜像；保留默认或替换为内部缓存               |
| `HELM_APT_KEY_URL`            | Helm apt signing key                  | `https://packages.buildkite.com/helm-linux/helm-debian/gpgkey` | 与 `HELM_APT_REPO` 的内部缓存配套                                  |
| `YQ_VERSION`                  | Mike Farah `yq` 版本                  | `v4.53.2`                                                      | 按需固定                                                           |
| `YQ_DOWNLOAD_BASE`            | `yq` GitHub release 下载根路径        | `https://github.com/mikefarah/yq/releases/download`            | 腾讯源未提供 yq 专用镜像；保留默认或替换为内部缓存                 |
| `GH_RELEASE_PREFIX`           | GitHub release 静态工具下载 URL 前缀  | （空，直连 github.com）                                        | ghproxy 风格前缀或内部缓存；只影响新增的固定版本静态 CLI 工具      |
| `DOCKER_DOWNLOAD_MIRROR`      | Docker 静态二进制下载（容器嵌套沙箱） | `https://download.docker.com/linux/static/stable/x86_64`       | `https://mirrors.tencent.com/docker-ce/linux/static/stable/x86_64` |

> **关于 `BASE_IMAGE`**：默认使用 `debian:trixie-slim`，与 `node:lts-trixie-slim` 共享同一发行版基线（Node LTS userspace 可直接拷贝）。官方 Perforce 包仓库只提供 Ubuntu 代号 APT 源（已验证最新为 noble），其 `p4-cli` 面向旧版 glibc 构建，可在 trixie 的 glibc 2.41 上正常运行；`p4-cli` 不适合依赖 Alpine / Wolfi / 非 glibc 发行版。`BASE_IMAGE` 只建议替换为 Debian trixie 的镜像仓库地址，不建议再切回 Alpine / Chainguard / Wolfi。
>
> **关于 `NODE_IMAGE`**：如果目标机已经在 Podman/Docker 侧统一配置了容器 registry mirror，保持默认 `node:lts-trixie-slim` 即可，不必在每次部署时额外导出 `NODE_IMAGE`；只有需要按任务覆盖拉取源时再显式设置。
>
> **关于 `APT_MIRROR`**：`deploy.sh` 仍接受旧的 `APK_MIRROR` 变量作为兼容别名，但新文档统一使用 `APT_MIRROR`。值指向 Debian 主档案根（例如 `http://mirrors.ustc.edu.cn/debian`）；Dockerfile 会把 `debian-security` 条目自动改写为同一镜像根加 `-security` 后缀（如 `http://mirrors.ustc.edu.cn/debian-security`），并同时兼容 `debian.sources`（deb822）与旧式 `sources.list` 两种格式，因此不再需要先回官方源安装 `ca-certificates`。Debian 所有 release 架构共用一个档案根，没有 Ubuntu `ubuntu-ports` 那样的架构分流。
>
> **关于额外企业 CA**：如果目标机通过企业代理或本地缓存访问外部 HTTPS 仓库（例如 `package.perforce.com`、Helm Buildkite 源或 GitHub release），请把目标机 `/usr/local/share/ca-certificates/*.crt` 复制到构建上下文的 `deploy/extra-ca/`。Dockerfile 会在联网前把这些额外根证书安装进镜像信任链。
>
> **关于 `PIP_INDEX_URL`**：Dockerfile 会把该值写入 `/etc/pip.conf` 并设置 `PIP_INDEX_URL` 环境变量；腾讯 PyPI 镜像必须包含 `/pypi/simple` 路径。
>
> **关于 Kubernetes/Helm/yq**：Dockerfile 使用官方 Kubernetes apt 源安装 `kubectl`，国内示例切换到腾讯 `kubernetes_new`；Helm 官方文档当前列出的 Debian/Ubuntu apt 源由 Buildkite 托管，Mike Farah `yq` 官方建议下载预编译二进制。腾讯镜像站已验证没有 `/helm/` 与 `/yq/` 专用入口，如需全内网构建，请用内部缓存覆盖 `HELM_APT_REPO`、`HELM_APT_KEY_URL` 与 `YQ_DOWNLOAD_BASE`。
>
> **关于现代 CLI 静态工具**：Debian trixie apt 已覆盖 `rg`、`fd`、`bat`、`sd`、`eza`、`duf`、`hyperfine`、`hexyl`、`miller`、`git-delta`、`lnav`、`ugrep`、`pigz`、`aria2`、`fzf` 等现代工具；`doggo`、`jaq`、`difftastic`、`ouch`、`watchexec`、`erdtree`、`tgrep` 在 trixie 没有包，而 `dust`、`xh`、`procs`、`tailspin` 的 trixie 包版本偏旧，这些统一由 Dockerfile 以固定版本从 GitHub Releases 安装静态二进制（仅 amd64/arm64）。2026-11-05 核验并升级：dust v1.2.7、xh v0.26.3、doggo v1.4.2、jaq v3.1.2、difftastic 0.72.0、ouch 0.8.3、watchexec v2.8.0、yq v4.54.3，新增 tgrep v1.2.7（每 workspace 持久搜索索引，见 `docs/ai/architecture.md` §3.17）；procs v0.14.12、tailspin 7.0.0、erdtree v3.1.2 已是最新。kubectl 默认源升至 v1.37（对齐 dl.k8s.io stable v1.37.2）。bump 前必须核验上游 release asset 命名（测试 `packages/cli/test/deploy-assets.test.ts` 守住关键行）。国内直连 github.com 受限时，设置 `GH_RELEASE_PREFIX` 为 ghproxy 风格前缀或内部缓存（例如 `GH_RELEASE_PREFIX=https://<mirror>/`），或依赖 `deploy.sh` 的构建代理自动探测。`tokei`（上游自 v13 起不再发布二进制，trixie apt 只有停留在 2023 年的 12.1.2）、`qsv`（musl 静态二进制约 104MB，过重，CSV 由 `miller` 覆盖）、`plocate`（容器内不会构建 updatedb 索引）有意不装进镜像。2026-11-23 复核：其余 pin 均为最新，jaq v3.2.0 与 tgrep v1.2.8 已发布但未升级（升级 tgrep 需先在真实索引上验证，见路线图）。
>
> **关于 Podman socket**：运行时镜像现在内置 `podman` CLI，并继续支持可选 Docker static CLI。`AICR_ENABLE_CONTAINER_SANDBOX=true` 时，`deploy.sh` 会挂载宿主 Podman socket，同时设置 `CONTAINER_HOST`（Podman 原生客户端）和 `DOCKER_HOST`（Docker 兼容客户端）。容器内不需要启动 Podman daemon；真正创建/管理子容器的是宿主 Podman socket。
>
> **关于 `DOCKER_DOWNLOAD_MIRROR`**：仅当 `AICR_ENABLE_CONTAINER_SANDBOX=true` 且需要 Docker 兼容 CLI 时才需要下载 Docker 静态二进制；使用 `sandbox.kind: podman`/`engine: podman` 可直接走镜像内置 Podman CLI。
>
> **关于构建期 HTTP 代理**：`deploy.sh` 会优先使用已显式导出的 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`（或对应小写变量）。如果这些变量都没有设置，但部署宿主机正在监听 TCP `3128`，脚本会自动探测该代理并把宿主侧下载（例如 Docker static CLI）以及 `podman build` / `docker build` 的联网步骤切到 `http://<宿主机IP或域名>:3128`。如果代理只绑定到 loopback 或绑定通配符地址（如 `127.0.0.1:3128` 或 `*:3128`），脚本会把代理地址规范为 `http://127.0.0.1:3128` 并在构建时临时切换到 `--network=host`，保证 Dockerfile 中的 `apt`、`curl`、`npm`、`pip`、`yq` 下载能命中这个代理——通配符监听并不等于容器网段可连（代理 ACL 可能拒绝 bridge 子网，2026-09 公网机实测 `*:3128` 拒绝容器网段导致 pnpm ECONNREFUSED），而 loopback 在 host 网络命名空间下始终可用。脚本不会把代理地址永久写进最终镜像。

国内部署完整示例：

```bash
export BASE_IMAGE=debian:trixie-slim
export APT_MIRROR=http://mirrors.ustc.edu.cn/debian
export PERFORCE_APT_DISTRO=noble
export NPM_REGISTRY=http://mirrors.tencent.com/npm/
export NPM_STRICT_SSL=false
export PIP_INDEX_URL=https://mirrors.tencent.com/pypi/simple
export KUBERNETES_APT_REPO_BASE=https://mirrors.tencent.com/kubernetes_new/core:/stable:
export KUBERNETES_APT_REPO_VERSION=v1.37
export DOCKER_DOWNLOAD_MIRROR=https://mirrors.tencent.com/docker-ce/linux/static/stable/x86_64
./deploy.sh
```

远程部署时优先读取 `.agents/skills/remote-deployment/SKILL.md`，并遵守以下约束：

- 使用 `tar + scp + ssh` 同步文件，不依赖 Windows 上不可用的 `rsync`。
- 不打印远程 `.env` 或本地 `development/secret/secret.json`。
- 修改远程 `config.yaml` 时使用定点文本替换，不通过 YAML parser round-trip，避免破坏 anchors/aliases。
- 使用远端 `deploy.sh` 构建和重启服务。
- 部署后验证远端本机 `/healthz` 与反向代理 `/healthz`。

标准 SSH 选项（内网）：

```bash
ssh -p 36000 -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=no \
  -o User=tools -i D:/workspace/keys/id_ed25519.it 10.64.8.2
```

标准 SSH 选项（公网，连接参数全部从 `development/secret/secret.yaml` 提取，不硬编码 key 路径）：

```bash
SSH_HOST="$(yq -r '.deploy.normal.ssh.host' development/secret/secret.yaml)"  # aicr.x-ha.com
SSH_PORT="$(yq -r '.deploy.normal.ssh.port' development/secret/secret.yaml)"  # 36000
SSH_USER="$(yq -r '.deploy.normal.ssh.user' development/secret/secret.yaml)"  # tools
# ssh.key_file 是远程主机上的路径（如 /home/tools/.ssh/<key>）；本机需把同名私钥镜像到本地后，用本地路径作为 -i
SSH_KEY="$(yq -r '.deploy.normal.ssh.key_file' development/secret/secret.yaml)"

ssh -p "$SSH_PORT" -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=no \
  -o User="$SSH_USER" -i "$SSH_KEY" "$SSH_HOST"
```

> `ssh.key_file` 指向的是**远程主机上的路径**，从 Windows 本地部署时该路径不存在；需先把同名私钥镜像到本机本地 SSH 密钥目录（本地副本 basename 与远程一致，例如 `…/Keys/home/<key 文件名>`），再用本地路径作为 `-i`。不要继续使用工作区的 `id_ed25519` 或 `id_ed25519.it`——`id_ed25519` 会被公网服务器拒绝。

### 7.4 部署常见陷阱

- **SSH key 选择**：以 `development/secret/secret.yaml` 的 `.deploy.normal.ssh.key_file` 为准，提取文件名并用本地镜像副本作为 `-i`。不要用工作区的 `id_ed25519`（会被公网服务器拒绝）。若认证返回 `Permission denied (publickey)`，说明所选公钥尚未加入公网机 `~/.ssh/authorized_keys`，需先从已可登录的主机把该公钥追加进去。
- **`.env` 文件编码**：Windows PowerShell 5.1 的 `>` 重定向和 `Out-File` 默认 UTF-16 LE，远程容器无法读取。使用 `scp` 传输或远端 `printf` 写入。`deploy.sh` 会在启动前自动检测 UTF-16 编码并报错。
- **Config-only 变更只需重启**：`config.yaml` 和 `.env` 通过 volume 挂载到容器，修改后重启即可；只有代码变更才需要 `deploy.sh` 完整重建。公网（systemd 管理）用 `systemctl --user restart aicr.service`；内网（plain `podman run -d`）用 `podman stop` + `podman start`（避开 pasta restart 竞态）。
- **`deploy/` 目录必须随源码刷新**：`deploy.sh` 用 `-f <部署目录>/deploy/Dockerfile` 构建，不是 `source/deploy/Dockerfile`。同步源码后需执行 `cp -rf source/deploy/. deploy/ && cp source/deploy/deploy.sh deploy.sh`，否则改动 Dockerfile（如新增 CLI 安装步骤）不会进入镜像——公网实测出现过新镜像静默缺少 oh-my-pi 的情况。运行时镜像内置 Kilo、Bun 与 oh-my-pi 且**不钉版本**（每次构建装最新发布版；`deploy.sh` 传入 `CLI_REFRESH` 时间戳破除构建缓存，否则首次的 latest 会被缓存永久复用）；omp 的 bundle 必须以 Bun 运行（Node 跑不起来），其 npm 安装使用 `--ignore-scripts` 跳过 `onnxruntime-node` 在受限出口下会无限卡死的 postinstall（仅影响 omp 本地嵌入等非必需特性）。版本相关行为核验记录见 [适配器来源记录](../docs/ai/source-index.md)中的独立核验日期。
- **SSH 远程终止构建任务**：直接 `pkill -f 'bash deploy.sh'` 会匹配到本地 ssh 命令自身导致会话被杀。用方括号正则规避自匹配，如 `pkill -f 'bash deploy[.]sh'`。
- **外层容器必须保留 `--init`**：`deploy/deploy.sh` 用 `podman run -d --init` 启动服务。`--init` 让 `tini`/`catatonit` 作为 PID 1 回收被沙箱超时 kill 后 reparent 的 `.kilo` worker 僵尸（Kilo 会把 worker `setsid` 进独立 session，进程组信号杀不到，必须靠 `/proc` PPID 遍历 + PID 1 回收兜底）。删掉 `--init` 会让僵尸在 PID 1 下堆积（公网实测 31 个 `Z` 状态进程），并在退出窗口内拖慢重试形成死亡螺旋。若出现 `Agent kilo timed out after <N>ms` 且 N 远超 `agent.timeout_seconds`，先用 `podman exec aicr ps -eo pid,ppid,etime,comm | grep kilo` 确认是否有大量 PPID=1 的残留进程，再 `podman restart aicr` 清理并重新部署带修复的镜像。
- **Admin session TTL**：`adminAuthSchema` 使用 `session_ttl_seconds`（默认 28800 = 8 小时），不是 `session_ttl_minutes`。设置 `minutes` 字段会被静默忽略。
- **动态配置启用后不要直接改 `config.yaml` 重启**：首次数据库发布后，head revision 会钉住文件 SHA-256 摘要；文件摘要不一致时**启动直接 fatal**（`aicr serve failed: The active revision file digest differs from this replica`，systemd 反复重启均失败），不是 503 降级。2026-11-09 公网实测确认，file-owned 实体（含 workspaces.instances）也不能用数据库 changeset 覆盖（`file_owned`），v2 routing rule 与 legacy `outputs.routes` 控制同一 trigger 会被 R12 拒绝——所以修改 file-owned workspace 的唯一途径是改文件 + 离线采纳新摘要。**正确流程（2026-11-09 公网验证通过）**：
  1. 备份并定点修改 `config.yaml`（保持 anchors/env 引用）。
  2. 在运行中的容器内执行一次性采纳脚本（走官方 `prepareConfigRestore` + `publishConfig`，非手工 SQL）：`core.loadConfigDocumentFile('/app/config.yaml')` 取新文件与摘要 → `createConfigStoreFromDatabaseConfig(config.storage.database, env)` 连库 → `prepareConfigRestore(store, { namespace, revision: head, baseRevision: head, fileDigest: 新摘要, operationId, actor: 'offline-adopt', file: document, formatVersion: 2 })` → `publishConfig(store, prepared, { secretSealing })`（不传 install）。产生带新摘要的新 revision。
  3. `systemctl --user restart aicr.service`，验证 `/healthz`、`/readyz`、status 的 activeRevision 递增。
  4. 失败回滚：恢复备份文件并用同一脚本把 head 恢复为旧摘要 revision，再重启。
  不要用 v2 routing rule 规避文件修改（R12 冲突），不要手工改数据库，也不要在旧进程上调带新摘要的 API（`fileDigestOf` 强制请求摘要等于进程启动时的文件摘要）。
- **升级备份目录必须唯一命名**：跨版本升级的备份目录带秒级时间戳，删除被替代的临时目录前确认它与本轮备份路径不同；2026-09-16 动态配置升级中同分钟的同名目录曾把新备份误删。
- **队列停滞排查**：Events 的 `queued` 是接收时记录的决定，执行后也不会变更（超时清扫会翻转为 `timeout`）。若 Recent Runs 长期没有新记录，而 `/healthz` 仍返回 200，按对应存储后端核对 receipt、batch、stream head 和运行日志：
  1. 检查 `auto_commit_batches.status='dead'` 是否仍占用 stream 的 `active_batch_id`（仅升级前遗留的行；当前处理规则下终态失败走单次自动恢复，二次失败 terminally skip 并释放流）。人工恢复用看板 Queue 页或 `POST /api/admin/auto-commit/batches/:id/retry`（带鉴权与审计日志）；重排前先核对失败尝试是否已发布输出——重放可能重复发布。dead 成员不可直接重放。
  2. 检查固定配置快照能否通过 `loadSnapshotGeneration` 校验。若配置规范化发生变化，旧快照可能报 `snapshot_invalid: Config snapshot content hash mismatch`；应先使用当前代码验证内容等价，再决定如何迁移 `legacy_import`、旧 receipt 及 deferral 的引用。调度器退避故障 stream 不会自行修复无效快照。
  3. 检查延期恢复日志。旧实现未接住异步 resume handler 的拒绝，固定快照解析失败可能导致进程退出；当前实现会释放 claim 并重试，但无效快照仍需修复，停机前已领取的回调须完成排空。
  临时 `build/tmp/` 脚本不属于可复用的部署流程。
- **pnpm 10.x 原生模块**：必须通过 `pnpm-workspace.yaml` 的 `onlyBuiltDependencies: [better-sqlite3]` 授权构建，不能用 `pnpm config set` 或 `--allow-build`。
- **P4 运行时基线**：运行时镜像默认固定在 `debian:trixie-slim` +
  Perforce 官方 APT（Ubuntu `noble` 代号源）安装 `p4-cli` 的链路。
  若替换 `BASE_IMAGE`，只建议使用 Debian trixie 的
  registry mirror；切回 Alpine / Chainguard / Wolfi 会直接破坏 `p4`
  可安装性和当前工具基线。
- **公网环境 `podman build` 网络限制**：公网环境 `apt-get`、Perforce APT
  仓库、Kubernetes APT、Helm APT、GitHub release、npm、pip 或 Docker
  static 下载都可能因网络策略失败；优先配置 `APT_MIRROR`、
  `KUBERNETES_APT_REPO_BASE`、`NPM_REGISTRY`、`PIP_INDEX_URL` 和
  `DOCKER_DOWNLOAD_MIRROR`。如果目标机没有统一配置容器 registry mirror，
  再按需覆盖 `NODE_IMAGE`。Helm/yq 如果无法直连官方源，使用内部缓存
  覆盖 `HELM_APT_REPO`、`HELM_APT_KEY_URL`、`YQ_DOWNLOAD_BASE`。
- **公网机构建代理（loopback + host 网络）**：公网机 `10.0.4.9` 上 `*:3128` 监听的是一个**可用 HTTP 转发代理**（实测经 `http://127.0.0.1:3128` 可代理到 npm/USTC debian/Perforce 等）。`deploy.sh` 的构建代理自动探测会把监听端点解析成主网卡 IP，注入 `HTTP_PROXY=http://10.0.4.9:3128`；但该地址从 bridge 构建网络命名空间不可达，导致 `apt-get` 报 `Connection refused`、`ca-certificates has no installation candidate`。同时 Perforce APT 等下载在 bridge 直连时容易卡死（本机直连可达、容器内挂起，日志停在 `Get: … package.perforce.com … p4-cli` 无增长）。正确做法（已验证可用）：构建时显式用 loopback 代理 + host 网络，让构建容器经 `127.0.0.1:3128` 取包——

  ```bash
  HTTP_PROXY=http://127.0.0.1:3128 HTTPS_PROXY=http://127.0.0.1:3128 \
  NO_PROXY=127.0.0.1,localhost,::1,10.0.4.9 \
  AICR_DEPLOY_DIR=/home/tools/AICodeReviewer bash deploy.sh
  ```

  `deploy.sh` 检测到 loopback 代理会自动加 `--network=host`，使构建容器能访问宿主 loopback 上的代理。镜像内的运行时容器不需要该代理，故 `NO_PROXY` 必须包含 `127.0.0.1,localhost`，否则 `deploy.sh` 末尾的 `curl /healthz` 健康检查会误走代理。若想完全不走代理（仅当本机直连所有源都稳定时），需用一份把代理自动探测块（`if [ -z "$BUILD_HTTP_PROXY" ] && [ -z "$BUILD_HTTPS_PROXY" ]; then`）改为 `if false; then` 的 `deploy.sh` 副本构建。
- **公网机直连镜像源构建（2026-10-13 验证）**：`3128` 代理（`vbox-proxy` 容器）不稳定时会在大文件传输中途重置连接，apt 下载 `cpp-14` 等大包时整轮构建被杀且无错误输出。替代方案：按上文把 `deploy.sh` 代理自动探测块改为 `if false; then` 生成无代理副本，显式导出国内镜像源构建：`APT_MIRROR=http://mirrors.ustc.edu.cn/debian`、`NPM_REGISTRY=http://mirrors.tencent.com/npm/`、`PIP_INDEX_URL=https://mirrors.tencent.com/pypi/simple`、`KUBERNETES_APT_REPO_BASE=https://mirrors.tencent.com/kubernetes_new/core:/stable:`、`KUBERNETES_APT_REPO_VERSION=v1.37`。GitHub release 直连会超时或报 `SSL unexpected eof`（yq 与 dust 等静态 CLI 均踩过），需同时设置 `GH_RELEASE_PREFIX=https://gh-proxy.com/`（现代 CLI 工具层）和 `YQ_DOWNLOAD_BASE=https://gh-proxy.com/https://github.com/mikefarah/yq/releases/download`（运行时 apt 层内的 yq 下载，`GH_RELEASE_PREFIX` 不覆盖它）。`package.perforce.com` 与 `packages.buildkite.com` 从构建容器 bridge 网络直连可达。新增 build-arg 会使运行时 apt 层缓存失效并整层重建，属预期行为。

### 7.5 公网 workspace 报告语言（2026-11-09）

公网正式环境 `github-cmake-toolset`（`owent/cmake-toolset`）的评审报告语言已按
7.4 的离线采纳流程切换为 `review.output_language: en_US`（config.yaml 该 workspace
新增 review 段，采纳后 activeRevision=2）。其余 workspace 未设覆盖，继承全局
`output_language: zh-CN`（中文）不变。后续调整其他 workspace 语言时复用同一流程。

## 8. 测试验收环境（与生产隔离）

### 8.1 环境选择顺序

AI agent 做测试验收前先记录环境选择结果：宿主系统、可用容器 CLI、是否 rootless、验收目录、跳过更高优先级环境的原因。不要瞎猜，也不要直接默认远程环境。

1. **优先使用本地容器能力**：如果当前开发环境可以运行容器，优先在本机验收，目录固定为 `$HOME/AICodeReviewerTest`。
   - 首选 rootless 容器：`podman`，或连接到 rootless Docker daemon 的 `docker`。
   - 没有 rootless 时，再尝试 rootful 容器：`docker`、`nerdctl`、`crictl` 等；只有在该 CLI 能完成本轮所需的 build/run/healthz/logs 操作时才使用。
   - 探测示例：

     ```bash
     podman info
     docker info
     nerdctl info
     crictl info
     ```

2. **Windows 本地无合适容器时尝试 WSL2**：先用 `wsl.exe --status` 与 `wsl.exe -l -v` 确认 WSL2 可用，再进入合适的 Linux distro。WSL2 内仍按“rootless 容器优先、rootful 容器其次”的顺序选择，验收目录使用 WSL 用户的 `$HOME/AICodeReviewerTest`。
3. **最后才使用配置的远程测试验收环境**：只有本地容器和 WSL2 都不可用或无法满足本轮验收需求时，才使用第 8.3 节的远程测试环境与测试验收目录。

本地或 WSL2 验收目录初始化：

```bash
mkdir -p "$HOME/AICodeReviewerTest"
```

### 8.2 隔离原则

- 测试目录 `/data/disk2/AICodeReviewerTest` 与生产目录 `/data/disk2/AICodeReviewer` **完全隔离**。
- 不得共享：容器镜像（使用不同 tag）、容器名（`aicr-test` vs `aicr`）、端口（`8091` vs `8090`）、数据卷、网络配置。
- 测试环境用于：新功能验证、回归测试、破坏性配置实验、跨平台兼容性验证。
- 生产环境仅用于：已验收版本的稳定运行。

### 8.3 配置的远程测试环境信息

| 项目     | 开发自测环境                                          | 内网测试环境                                          | 公网正式环境                                          |
| -------- | ----------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------- |
| 部署目录 | `/data/disk2/AICodeReviewerTest`                      | `/data/disk2/AICodeReviewer`                          | `/home/tools/AICodeReviewer`                          |
| 容器名   | `aicr-test`                                           | `aicr`                                                | `aicr`                                                |
| 本机端口 | `8091`                                                | `8090`                                                | `8090`                                                |
| 反向代理 | （暂无，直接访问或临时配置）                          | `https://aicr.m-oa.com:6023`                          | `https://aicr.x-ha.com:6023`                          |
| 健康检查 | `http://10.64.8.2:8091/healthz`                       | `http://10.64.8.2:8090/healthz`                       | `http://10.0.4.9:8090/healthz`                        |
| 数据卷   | bind: `…/data/workspaces`, `…/data/db`, `…/data/logs` | bind: `…/data/workspaces`, `…/data/db`, `…/data/logs` | bind: `…/data/workspaces`, `…/data/db`, `…/data/logs` |

### 8.4 从零部署验证（已验证通过）

从空目录到完整运行的验收流程：

```bash
# === 本地准备 ===
# 1. 创建源码 tarball
node -e "require('fs').mkdirSync('build/tmp',{recursive:true})"
cmd /c "tar czf build/tmp/aicr-test-deploy.tar.gz --exclude=.git --exclude=node_modules --exclude=dist --exclude=coverage --exclude=build ."

# 2. 上传到远程
scp -P 36000 -o UserKnownHostsFile=/dev/null -o StrictHostKeyChecking=no `
  -i D:/workspace/keys/id_ed25519.it `
  build/tmp/aicr-test-deploy.tar.gz tools@10.64.8.2:/data/disk2/

# === 远程从零部署 ===
# 3. 清理并创建空目录
ssh -p 36000 ... 10.64.8.2 "podman --storage-driver=overlay rm -f aicr-test 2>/dev/null; rm -rf /data/disk2/AICodeReviewerTest; mkdir -p /data/disk2/AICodeReviewerTest"

# 4. 解压源码并搭建目录结构
ssh -p 36000 ... 10.64.8.2 "cd /data/disk2/AICodeReviewerTest; mkdir -p source; tar xzf /data/disk2/aicr-test-deploy.tar.gz -C source; cp -r source/deploy .; cp source/deploy/deploy.sh ."

# 5. 写入 .env（从生产复制并追加容器沙箱标志，不要打印原文）
ssh -p 36000 ... 10.64.8.2 "cp /data/disk2/AICodeReviewer/.env /data/disk2/AICodeReviewerTest/.env; echo 'AICR_ENABLE_CONTAINER_SANDBOX=true' >> /data/disk2/AICodeReviewerTest/.env"

# 6. 写入 config.yaml（可从生产复制或按需精简）
ssh -p 36000 ... 10.64.8.2 "cp /data/disk2/AICodeReviewer/config.yaml /data/disk2/AICodeReviewerTest/config.yaml"

# 7. 确保 Podman user socket 活跃
ssh -p 36000 ... 10.64.8.2 "systemctl --user enable --now podman.socket 2>/dev/null; ls -la /run/user/$(id -u)/podman/podman.sock"

# 8. 执行部署（启用容器嵌套沙箱）
ssh -p 36000 ... 10.64.8.2 "cd /data/disk2/AICodeReviewerTest; AICR_DEPLOY_DIR=/data/disk2/AICodeReviewerTest AICR_IMAGE_NAME=aicr:test AICR_CONTAINER_NAME=aicr-test AICR_HOST_PORT=8091 AICR_ENABLE_CONTAINER_SANDBOX=true bash deploy.sh"

# === 验证 ===
# 9. 健康检查
ssh -p 36000 ... 10.64.8.2 "curl -sf http://127.0.0.1:8091/healthz"

# 10. 容器嵌套沙箱验证
ssh -p 36000 ... 10.64.8.2 "podman exec aicr-test sh -c 'docker --version && docker run --rm alpine:latest echo sandbox-ok'"

# 11. 网络隔离验证（应失败）
ssh -p 36000 ... 10.64.8.2 "podman exec aicr-test sh -c 'docker run --rm --network none alpine:latest wget -q -O /dev/null http://example.com 2>&1; echo exit=\$?'"
```

### 8.5 容器嵌套沙箱验证清单

已验证通过的项目：

- Docker 静态二进制（v27.5.1）正确打包到镜像
- Podman user socket 正确挂载到容器内
- `DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock` 正确注入
- `--userns=keep-id --group-add keep-groups` 正确传递
- 嵌套 `docker run --rm alpine echo sandbox-ok` 成功
- `--network none` 正确阻断 DNS（安全隔离）
- 容器内进程无法写入根文件系统（只读）
- `/healthz` 和 `/metrics` 端点正常
- 生产环境（8090）与测试环境（8091）完全隔离

### 8.6 测试环境配置差异

测试 `config.yaml` 与生产的差异要点：

- `agent.default` 保持 `kilo`（验收主路径）。
- LLM 模型可降级到成本更低的模型做快速验证。
- 输出通道应指向测试仓库 / 测试 IM 机器人，避免污染生产通知。
- `server.auth.api_key_env` 可使用与生产不同的 key，防止测试触发误调用生产 webhook。
- workspace 实例只配置测试仓库，不要包含生产仓库。

### 8.7 容器接入与跨平台验证

- 如需进入测试容器排查：

  ```bash
  ssh -p 36000 ... 10.64.8.2 "podman exec -it aicr-test /bin/sh"
  ```

- 如需查看测试容器日志：

  ```bash
  ssh -p 36000 ... 10.64.8.2 "podman logs --tail 100 -f aicr-test"
  ```

- 如需在测试容器内手动触发 review：

  ```bash
  ssh -p 36000 ... 10.64.8.2 "podman exec aicr-test node packages/cli/dist/index.js review --config /app/config.yaml --repo 'test-org/test-repo' --dry-run"
  ```

## 10. 生产配置目标

- 测试环境公共系统提示词应包含“使用简体中文回答最终分析报告”。
- AICR 需要支持 PR/MR，也需要支持新 commit 自动触发分析。
- 对于 Gitea 输出：
  - 有问题时支持自动创建 issue。
  - 自动创建的 issue / PR / MR 需通过可配置标题前缀、tag 或标签标识来源。
  - 后续提交修复问题、代码位置无效或问题过期时，应支持自动关闭或删除旧 issue。

## 10. 已配置 review 目标

- Gitea：`https://git.w-oa.com:6023/ProjectY/server`
- Gitea：`https://git.w-oa.com:6023/ProjectY/pipeline`
- Gitea：`https://git.w-oa.com:6023/ProjectY/robot`
- Gitea：`https://git.w-oa.com:6023/ProjectX/server`
- Gitea：`https://git.w-oa.com:6023/ProjectX/Pipeline`
- P4：`ssl:p4.w-oa.com:8666`
- GitHub：`https://github.com/atframework/atsf4g-co`
- GitHub：`https://github.com/owent/libatapp`
- GitHub：`https://github.com/owent/hiredis-happ`

## 11. Podman 故障排查

### 11.1 `invalid internal status` — rootless Podman 存储驱动初始化失败

**现象：**

```bash
$ podman ps
ERRO[0000] invalid internal status, try resetting the pause process with "podman system migrate": could not find any running process: no such process
```

**根因（深度调研结果）：**

- 系统 `/etc/containers/storage.conf` 配置了自定义存储路径（`graphroot=/data/disk2/docker-image`、`runroot=/data/disk2/docker-container`、`rootless_storage_path=/data/disk2/docker-storage/$USER`）。
- Podman 5.x 在 rootless 模式下，存储驱动自动检测与自定义路径配置存在兼容性问题。
- 错误消息 `"could not find any running process"` 具有误导性；真正原因是**存储层初始化失败**，而非 pause 进程缺失。
- `podman system migrate` 在默认模式下可能因 nil pointer 崩溃，因为它尝试引用已损坏的 `storageService`。

**修复步骤（已验证）：**

```bash
# 1. 强制指定 overlay 驱动，绕过损坏的自动检测
podman --storage-driver=overlay system migrate

# 2. 重新启动被 migrate 停止的容器
podman start aicr caddy

# 3. 验证本地和反向代理健康检查
curl -sf http://127.0.0.1:8090/healthz
curl -sf $(jq ".deploy.normal.url" ./development/secret/secret.yaml)/healthz
```

**预防措施：**

- `deploy.sh` 中所有 `podman build` / `podman run` / `podman rm` 命令必须显式加 `--storage-driver=overlay`；如果通过 `AICR_ENGINE=docker` 切到 Docker，则不要传这个 Podman 专用参数。
- 部署脚本开头加入 pre-flight 检查：

  ```bash
  if ! podman ps >/dev/null 2>&1; then
    podman --storage-driver=overlay system migrate
  fi
  ```

- 公网环境的 AICR 容器已由 systemd user 服务管理（quadlet，`AICR_ENABLE_SYSTEMD=true bash deploy.sh` 生成，参考 `/home/tools/setup/traefik/create-traefik-pod.sh` 的 podlet 模式），崩溃自动拉起、开机自启不再依赖手动 `podman start`。podlet 的 `podman run` 参数必须保留 `--restart unless-stopped`，否则生成的 unit 是 `Restart=no`，崩溃不会拉起；用 `systemctl --user show aicr.service -p Restart` 核验。

## 12. 命令执行守则

- 命令必须设置合理超时，避免流程卡死。
- 如果命令长时间无输出或超时，先尝试清理卡住进程，再重试或换方案。
- 交互式命令需要逐个 prompt 处理，不要一次性发送多段输入。
- 运行验证命令时遵守 `AGENTS.md` 的 Windows PowerShell workaround：优先用 `node` 直接调用 CLI，避免 `.ps1` 执行策略问题。
