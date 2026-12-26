---
title: 认证与密钥
description: AICR 的三层认证模型，以及 .env 与 config.yaml 的密钥约定。
---

AICodeReviewer 使用**三层相互独立**的认证。它们保护不同的端点，不能混淆——
尤其是 webhook HMAC 与 API key 永远不会在同一个请求上组合使用。

| 层 | 范围 | 保护对象 | 配置位置 |
| --- | --- | --- | --- |
| Webhook HMAC | 按 trigger | 入站 VCS webhook（`/webhooks/*`） | `triggers[].webhook_secret_env` |
| 服务端 API key | 全局 | `/triggers/*` 路由（P4、SVN、自定义脚本） | `server.auth.api_key_env` |
| Workspace API key | 按 workspace | 同服务端 key，但限定 workspace | `workspaces.instances.<id>.auth.api_key_env` |

管理后台（可观测性与配置管理）有**独立**的超级管理员登录（`admin.*`），不复用 webhook
HMAC 或 trigger API key。

:::caution[端点对应关系]
`/webhooks/*`（Gitea、Forgejo、GitHub、GitLab）**仅**由 HMAC 保护。
`/triggers/*`（P4、SVN）**仅**由 API key 保护。两层互相独立，从不组合。
:::

## 第一层 —— Webhook HMAC（按 trigger）

每个 trigger 类型使用特定的验证机制：

| Trigger 类型 | 配置字段 | 机制 | HTTP 头 | VCS 侧设置位置 |
| --- | --- | --- | --- | --- |
| `gitea` / `forgejo` | `webhook_secret_env` | HMAC-SHA256 | `x-gitea-signature-256` | Gitea webhook → Secret |
| `github` | `webhook_secret_env` | HMAC-SHA256 | `x-hub-signature-256` | GitHub App → Webhook secret（或仓库级 webhook → Secret） |
| `gitlab` | `webhook_secret_env` | Token 比对 | `x-gitlab-token` | GitLab webhook → Secret token |
| `p4` | `server.auth` | API key | `x-api-key` | `p4-trigger.sh` 发送 key |
| `svn` | `server.auth` | API key | `x-api-key` | `svn-trigger.sh` 发送 key |

生成密钥：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

配置示例：

```yaml
triggers:
  - name: gitea
    kind: gitea
    webhook_secret_env: AICR_WEBHOOK_SECRET  # 持有密钥的环境变量
```

如果省略 `webhook_secret_env`，签名验证会被**跳过**——生产环境不推荐。

### 同一 webhook 路由上的多 profile

GitHub 和 GitLab 可以在**同一路由**（`/webhooks/github` 或 `/webhooks/gitlab`）
上定义多个 trigger profile。当不同仓库需要不同的出站 token、webhook secret 或
文件过滤规则时，使用独立的 trigger 名称；AICR 根据已验证的凭据加上 webhook
payload 中的仓库身份，选择最终的 profile。

## 第二层 —— 服务级 API key（仅 trigger）

用共享 API key 保护 `/triggers/*` 路由。VCS webhook（`/webhooks/*`）**不受**
影响——它们使用 HMAC。

trigger 端点的调用方发送 `X-API-Key: <key>` 或
`Authorization: Bearer <key>`。

```yaml
server:
  auth:
    api_key_env: AICR_API_KEY    # 持有全局 API key 的环境变量
    enabled: true                # 设为 false 可临时禁用
```

## 第三层 —— 按 workspace 的 API key（可选覆盖）

单个 workspace 可以有自己的 API key：

```yaml
workspaces:
  instances:
    my-repo:
      source_repo: { trigger: gitea, repo: "org/repo" }
      auth:
        api_key_env: AICR_MY_REPO_API_KEY
        enabled: true
```

全局 key 和 workspace key 都会被接受——请求匹配**任意一个**配置的 key 即放行。

## 管理后台管理员

在部署环境中设置 `AICR_ADMIN_USERNAME` 以及 `AICR_ADMIN_PASSWORD_HASH`（推荐）或 `AICR_ADMIN_PASSWORD` 以启用管理端用户名/密码登录；也可同时设置 `AICR_PLATFORM_ADMIN_TOKEN` 供脚本或自动化工具使用 `Authorization: Bearer <token>` 访问：

- 未登录访问 `GET /` 与 `GET /admin` 仅返回双语登录页（`#login-view`），不返回任何插件清单、动态路由、模板名、工作区名、配置世代或运行统计。
- `POST /api/admin/login` 校验凭据并限流审计，成功后在事务库 `admin_sessions` 仅持久化 Session ID 的 SHA-256 摘要，并下发 `HttpOnly; SameSite=Lax; Path=/` Cookie（HTTPS 或 `X-Forwarded-Proto: https` 时自动附加 `Secure`）。
- `POST /api/admin/logout` 吊销当前会话并清除 Cookie；`GET /api/admin/session` 返回当前主体、角色、已授权工作区与过期时间（未登录返回 HTTP 401）。
- 所有通过 Cookie 鉴权的 `POST`/`PUT`/`DELETE`/`PATCH` 管理端写请求都会执行同源与 CSRF 防护校验；所有 `/api/admin/*` 接口均按工作区权限校验，同时兼容会话 Cookie 与 `Authorization: Bearer <token>`。

生产环境优先使用 `AICR_ADMIN_PASSWORD_HASH`（支持 `scrypt:<salt>:<hex>` 与 `sha256:<hex>`，定长比较）；登录失败触发按 IP 与账号维度的节流（HTTP 429），密码与会话原文绝不写入日志或数据库。

:::note[Session TTL]
管理端持久化会话的有效期由 `plugin_platform.admin.session_ttl_seconds` 控制（默认 `28800` 秒 = 8 小时，范围 `60..2592000`），未在配置中设置时可由环境变量 `AICR_ADMIN_SESSION_TTL_SECONDS` 覆盖。
:::

## 密钥：`.env` 与 `config.yaml`

所有密钥放在 `.env`（或你的 secret manager）。提交进版本库的 `config.yaml`
**只写环境变量名**，不写值。这样 `config.yaml` 可以安全提交和 review。

已注册的凭据支持对应明文字段（`api_key`、`token`、`webhook_secret`、
`password`、`ticket`、`webhook_url`、`secret`、`private_key`、AWS 三件套
`aws_access_key`/`aws_secret_key`/`aws_session_token` 与
`google_application_credentials`；`user`/`username` 是普通标识符）。二者互斥，
同时设置会校验失败；存储连接 URL 等部署字段保持原有环境变量配置。
明文适用于**数据库配置源**：发布到数据库的值在写入前经
AES-256-GCM 封存，revision 与运行时快照只存密文。封存密钥来自部署侧
`AICR_CONFIG_SECRETS_KEY`（32 字节，hex 或 base64）；未配置该密钥时发布明文以
`secrets_key_missing` fail-closed，`AICR_CONFIG_SECRETS_KEY_PREVIOUS` 以逗号
分隔退役密钥供轮换期解密。私有文件配置里写明文同样可用，但值以明文留在该
文件中——与 `.env` 一样属于运维自有风险。

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ .env（环境变量 —— 切勿提交到 git）                                         │
│                                                                            │
│ ── 入站：Webhook HMAC 密钥（保护 /webhooks/*）──                             │
│ AICR_WEBHOOK_SECRET=7f3a...                ← 与 Gitea webhook 配置共享     │
│ AICR_GITHUB_APP_WEBHOOK_SECRET=b2c1...         ← 与 GitHub App webhook 共享  │
│ AICR_GITLAB_WEBHOOK_SECRET=d4e5...             ← 与 GitLab webhook 配置共享 │
│                                                                            │
│ ── 入站：API key（保护 /triggers/* 如 P4/SVN）──                             │
│ AICR_API_KEY=c6d7e8f9...                   ← p4-trigger.sh / svn-trigger.sh│
│                                                                            │
│ ── 出站：AICR 调用外部服务 ──                                                │
│ AICR_LLM_API_KEY=sk-...                      ← AICR → LLM API              │
│ AICR_GITEA_TOKEN=4b5d...                     ← AICR → Gitea API            │
│ AICR_P4USER=p4-ci                            ← AICR → P4 服务              │
│ AICR_P4PASSWORD=vUF_...                      ← AICR → P4 服务              │
│ AICR_FEISHU_SECRET=3Ob2...                   ← AICR → 飞书 API             │
│                                                                            │
│ ── 出站：GitHub App（推荐用于 GitHub）──                                     │
│ AICR_GITHUB_APP_PRIVATE_KEY=LS0t...              ← base64 PEM，见下文       │
│ AICR_GITHUB_TOKEN=ghp_...                    ← （遗留）GitHub PAT         │
└────────────────────────────────────────────────────────────────────────────┘
```

对于 GitHub，推荐的出站凭据是 GitHub App。把私钥（PEM 或 base64 PEM）放进
`AICR_GITHUB_APP_PRIVATE_KEY`，在 `triggers[].app.private_key_env` 中引用，并确认每个
被 review 的仓库都已选入 App 安装。`token_env`（或通道级覆盖）仍可作为遗留配置使用
PAT，但它必须是**出站** API 凭据，而不是 webhook secret。`github_problem_issue` 特别
需要仓库 Issues 读写权限。在 GitHub App/webhook 事件列表中勾选 **Issues** 或
**Issue comments** 只控制哪些入站事件被投递，**不授予** REST API 权限。
