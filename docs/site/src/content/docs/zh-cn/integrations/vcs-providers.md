---
title: VCS 提供商
description: 将 GitHub、Gitea/Forgejo、GitLab、Perforce (P4) 和 Subversion (SVN) 接入 AICR。
---

AICR 从两类来源接入评审事件：

- **Webhook 提供商** —— GitHub、Gitea、Forgejo、GitLab。它们 POST 到
  `/webhooks/{gitea,forgejo,github,gitlab}`，由 HMAC 或 token 验证。
- **Trigger 提供商** —— Perforce (P4)、Subversion (SVN)。VCS 服务端 hook 脚本把最小元数据
  POST 到 `/triggers/{p4,svn}`，由 API key 鉴权；AICR 再用自己的 VCS 凭据拉取 diff。

两者都归一为同一个 `ReviewEvent`。本页介绍配置和按提供商的接入步骤；各提供商的鉴权机制
见[认证与密钥](/zh-cn/configuration/authentication/)。

## 评审反馈

v1.2 插件平台支持授权成员在原 PR、MR 或 Issue 的评论正文中提及应用。比如在报告对应的 PR 下写 `@review-bot AICR-123456789abc 第 2 条是误报，前置条件已经检查过`。替换应用名和报告编号。若同一目标只对应一份已确认的报告，可以省略报告编号。每条评论只讨论一个问题。未提及应用的回复、引用和代码块中的提及不会触发判读。

1. 配置仓库回调、输出通道和访问凭据。输出插件必须能拿到远端评论 ID。回调地址可以用 `/webhooks/payments/github` 这样的工作区专用路径。共享路径只接受能唯一定位到工作区和仓库的事件。
2. 配置 `feedback.application_ids` 中的**应用登录名**。服务使用已启用的仓库输出通道及凭据查询成员权限，请确认该账号有查询权限。下面是局部配置，保留已有存储、仓库与输出通道，并将 `feedback-review` 换成已配置的链引用。
3. 先检查后台投递回执，再核对反馈状态。平台确认回调只表示服务已处理请求。缺少授权、无法确定原报告或判读失败都不计入质量样本。

```yaml
plugin_platform:
  defaults:
    feedback:
      classification_chain: feedback-review
      confidence_threshold: 0.8
      application_ids:
        github: review-bot
  workspaces:
    payments:
      webhooks:
        - provider: github
          secret_env: AICR_GITHUB_WEBHOOK_SECRET
          repositories: [org/payments]
```

有目标仓库写入权限的成员默认可以反馈。服务按平台实例和稳定账号 ID 检查实际权限，包括继承权限。工作区管理员可为当前只读成员单独添加指定仓库的例外，填写理由和到期时间。仅能访问公开页面的用户不符合条件。旧 `authorized_members` 列表只用于迁移核对。查权失败时显示 `pending_permission`，等待复查，不计分。

| 平台 | 回调与更新限制 |
| --- | --- |
| [GitHub](https://docs.github.com/en/webhooks/webhook-events-and-payloads) | 订阅 `issue_comment`，行评另订阅 `pull_request_review_comment`。适配器还识别 `commit_comment`。按[原始请求体验签](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)。编辑或删除事件的操作者必须是原作者 |
| [Gitea](https://docs.gitea.com/usage/repository/webhooks/) | 选择 `gitea`，校验 HMAC。支持 Issue 和 PR 评论及带稳定 ID 的评审评论。Forgejo 限兼容的事件与签名。缺少评论 ID 或用户数字 ID 时跳过 |
| [GitLab](https://docs.gitlab.com/user/project/integrations/webhook_events/#comment-events) | 选择 `gitlab`，启用评论事件。使用[签名密钥或 webhook token](https://docs.gitlab.com/user/project/integrations/webhooks/)。API 凭据须能读取项目成员和[用户详情](https://docs.gitlab.com/api/users/#retrieve-a-single-user)，确认账号为有效的非机器人用户。只接收公开、非系统的创建和更新。移除提及需提供 `changes.note.previous`。不依赖删除回调 |

移除提及会在平台提供上一版正文时撤回贡献。较新的编辑重新提及应用可以恢复反馈。已确认的删除不能由迟到的事件恢复。应用轮换后，旧回执无法为新应用证明报告归属。

后台模型使用 `classification_chain` 和后台预算。达到阈值后自动归类，低于阈值才交管理员复核。与[飞书、企业微信回复](/zh-cn/integrations/im-bots/#回复原报告)按同一报告和问题去重。未回复、争议和待复核问题不计入有效性样本。反馈不会自动关单、改规则或触发重评。

## Webhook 提供商

### 分支和标签推送

同时推送分支和附注标签时，AICR 按各自的投递 ID 处理。并发抓取遇到跟踪引用锁冲突时，服务会重新检查所需提交是否已在本地。用相同 ID 和正文重投已受理的事件会返回原回执。

附注标签的对象 ID 可能与提交 ID 不同。签名推送通过工作区和仓库授权后，若本地缺少标签对象，AICR 只从已配置的 `origin` 抓取该标签，核对标签对象或其指向的提交与事件中的修订是否一致。抓取限时 6 秒，保留本地标签、工作树和 `FETCH_HEAD`。

如果抓取超时且投递仍有效，分支推送可用原始提交 ID 再检查一次本地对象。所需对象都已到达时继续受理。仍缺对象或标签尚未核验时，服务返回 HTTP 504 和 `errors.vcs_git_fetch_timeout`，不会自动补发。标签核验发现修订不匹配时，服务直接返回 HTTP 409 和 `errors.vcs_git_tag_changed`，不会重复抓取该标签。

投递失败时，在管理端打开目标工作区的入站事件，查看 `push:review:branch` 或 `push:review:tag`、仓库和原因码。时间下方的毫秒数是从路由匹配到受理或拒绝的耗时，不含评审运行时间。旧记录没有耗时。验签或仓库授权失败时，记录中不包含请求正文里的目标信息。

### Gitea / Forgejo

管理员先确认本地 Git 目录和 `origin` 的仓库归属。按项目维护分支设置 `knowledge.trusted_integration_ref`。例如使用 `refs/heads/v2` 的项目可以单独覆盖共享值。服务将目标分支拉取到私有引用并固定提交，保留用户工作树。缺少远端分支、历史改写或无法验证时，先排查来源再恢复知识任务。

在工作区绑定本地 Git 仓库、验签密钥和评论渠道。

```yaml
plugin_platform:
  schema_version: "1.0.0"
  defaults: {}
  workspaces:
    payments:
      # 将 Gitea 仓库全名绑定到已有本地 Git 仓库。
      git_repositories: { "org/payments": ./repositories/payments }
      webhooks:
        - provider: gitea
          # 此环境变量保存 Webhook 验签密钥。
          secret_env: AICR_WEBHOOK_SECRET
          # 只受理此列表中的仓库。
          repositories: ["org/payments"]
      knowledge:
        # 工单分析在受理时固定该可信分支的版本。
        trusted_integration_ref: refs/heads/main
      outputs:
        channels:
          - id: gitea-comments
            plugin_id: "@aicr/plugin-integration-gitea"
            # 使用 Gitea 的 API 基地址，包含 /api/v1。
            endpoint: https://git.example.com/api/v1
            repository_id: org/payments
            # 此环境变量保存有评论权限的令牌。
            token_env: AICR_GITEA_TOKEN
```

Gitea 中配置 webhook：

1. **仓库 → Settings → Webhooks → Add Webhook → Gitea**
2. **Target URL**：`https://<aicr-host>/webhooks/payments/gitea`。Forgejo 使用同一路径下的 `/forgejo`。
3. **Content type**：`application/json`
4. **Secret**：与 `AICR_WEBHOOK_SECRET` 相同的值
5. **Events**：按需勾选 **Pull Request**、**Push** 或 **Issues**。如需在指定 reviewer 时自动重审，还需启用
   `pull_request_review_request` 事件；AICR 在 `review_requested` 动作上触发，
   忽略 `review_request_removed`。

新建或重开的工单根据可信分支分析。宿主先遮蔽正文中的凭据，分析结论通过配置的渠道发回原工单。重复投递会返回原受理记录。回调与签名字段见 [Gitea Webhook 文档](https://docs.gitea.com/usage/repository/webhooks/)。

### GitHub

```yaml
triggers:
  - name: github
    kind: github
    base_url: https://github.com     # github.com 可省略；GitHub Enterprise 填 GHE URL
    token_env: AICR_GITHUB_TOKEN
    webhook_secret_env: AICR_GITHUB_WEBHOOK_SECRET
```

如果使用 GitHub App，在 App 设置中配置 **Webhook URL** 为
`http://<aicr-host>:8080/webhooks/github`（或公网反向代理地址），**Webhook secret** 设为与
`AICR_GITHUB_APP_WEBHOOK_SECRET` 相同的值，并在已选仓库中勾选 AICR 需要 review 的每个仓库。订阅事件：
**Pull requests**、**Push**、**Issue comment**、**Issues**。AICR 把 `pull_request` 的
`review_requested` 动作当作 PR 重审 trigger。

如果不用 GitHub App，而是使用个人访问令牌（PAT），则为仓库添加 webhook，指向同样的 URL，
secret 设为与 `AICR_GITHUB_WEBHOOK_SECRET` 相同的 HMAC 密钥，订阅 **Pull requests**。

对于评论触发的重审，配置 `token_env`（或 GitHub App `app` 块——见下文）以便 AICR 拉取 PR
head/base SHA 和分支信息。若该拉取不可用，AICR 用评论 payload 中的 PR URL 作为去重标识，而不会
把不相关的 PR 合并到 `unknown` 目标。

#### GitHub App 认证

除了静态 PAT，还可以配置 GitHub App，让 AICR 签发 RS256 JWT 并自动刷新 installation token
（零新增依赖）：

```yaml
triggers:
  - name: github-app
    kind: github
    base_url: https://github.com     # GHE：设为你的主机；API 推导为 {base_url}/api/v3
    app:
      app_id: "123456"                # 数字 App ID（或使用 client_id）
      private_key_env: AICR_GITHUB_APP_PRIVATE_KEY   # PEM 或 base64 PEM
      # private_key_path: /run/secrets/github-app.pem  # 替代：挂载的 .pem 文件
      # installation_id: "7890123"     # 可选；省略时按仓库自动解析
    webhook_secret_env: AICR_GITHUB_APP_WEBHOOK_SECRET
```

`app` 与 `token_env` 互斥。通道级 `token_env` 优先于 trigger 级 `app` token。trigger 的
`base_url` 语义是**主机**（`https://github.com` 或 GHE 主机）；AICR 用它签发 App JWT 与 git
clone，并为经此 trigger 路由的 GitHub 输出通道自动派生 REST API base（`https://api.github.com`
或 `{host}/api/v3`），已使用 `.../api/v3` 的旧配置原样保留。App 最小权限：
Contents Read、Pull requests Read/Write、Issues Read/Write、Metadata Read。订阅事件：
Pull request、Push、Issue comment、Issues。`installation` 和 `installation_repositories`
事件返回 `202 unsupported_event`。

请确认 App 已安装到仓库所属账号或组织，且每个仓库都包含在该安装的已选仓库中。未选中的仓库
在 AICR 解析 installation token 时会返回 404。

#### 创建 GitHub App

1. **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**。
2. **Webhook URL**：`http://<aicr-host>:8080/webhooks/github`；设置 webhook secret（存为
   `AICR_GITHUB_APP_WEBHOOK_SECRET`）。
3. **仓库权限**：Contents **Read-only**、Pull requests **Read and write**、Issues
   **Read and write**、Metadata **Read-only**。
4. **订阅事件**：Pull request、Push、Issue comment、Issues。
5. **创建**后记录 **App ID**，并在 **Private keys** 处生成私钥（下载 `.pem` 文件）。
6. **安装** App 并选择 AICR 需要 review 的仓库。

将私钥 base64 编码后写入 `.env`：

```bash
# Linux
base64 -w0 app.private-key.pem
# macOS
base64 -i app.private-key.pem
# Windows PowerShell
[Convert]::ToBase64String([IO.File]::ReadAllBytes('app.private-key.pem'))
```

存为 `AICR_GITHUB_APP_PRIVATE_KEY`。该环境变量接受原始 PEM 或 base64 PEM。

#### GitHub PAT（遗留替代方案）

如果无法使用 GitHub App，可创建个人访问令牌：

- **Classic**：GitHub → Settings → Developer settings → Personal access tokens →
  Tokens (classic) → 勾选 **`repo`** scope。
- **Fine-grained**（推荐）：选择目标仓库，授予 Contents **Read-only**、Pull requests
  **Read and write**、Issues **Read and write**、Metadata **Read-only**。

令牌存为 `AICR_GITHUB_TOKEN`，并为每个仓库添加**仓库级 webhook**（PAT 没有 App 级 webhook）。

#### GitHub PR 报告

PR 对话中的合并评审包含审查目标、作者和评审人提醒，以及问题计数。
下图节选报告开头的摘要与问题说明；发布和路由选项见
[输出通道](/zh-cn/integrations/output-channels/)。

<figure>
  <a href="/images/integrations/github-pr-report-zh-cn.png" aria-label="GitHub PR 报告：查看完整截图" style="display:block;position:relative;overflow:hidden;aspect-ratio:1224 / 1020;border-radius:0.5rem;">
    <img src="/images/integrations/github-pr-report-zh-cn.png" alt="GitHub PR 中的 AICR 评审评论：审查目标、作者和评审人提醒、评审摘要与问题说明" width="1329" height="3868" loading="lazy" decoding="async" style="display:block;position:absolute;width:108.578431%;max-width:none;height:auto;left:-8.088235%;top:-9.215686%;margin:0;" />
  </a>
  <figcaption>裁剪预览。<a href="/images/integrations/github-pr-report-zh-cn.png">查看完整截图</a>。</figcaption>
</figure>

#### GitHub 托管 issue

托管 issue 包含审查目标与问题详情。下图节选报告正文，完整截图还包含关闭状态、受理人和
严重级别标签。更新与解决规则见
[托管 problem issue 生命周期](/zh-cn/integrations/output-channels/#托管-problem-issue-生命周期)。

<figure>
  <a href="/images/integrations/github-managed-issue-zh-cn.png" aria-label="GitHub 托管 issue：查看完整截图" style="display:block;position:relative;overflow:hidden;aspect-ratio:1368 / 1020;border-radius:0.5rem;">
    <img src="/images/integrations/github-managed-issue-zh-cn.png" alt="GitHub 中的 AICR 托管 issue 正文节选：审查目标、提交作者、评审摘要与问题分析" width="1874" height="2880" loading="lazy" decoding="async" style="display:block;position:absolute;width:136.988304%;max-width:none;height:auto;left:-0.438596%;top:-24.215686%;margin:0;" />
  </a>
  <figcaption>裁剪预览。<a href="/images/integrations/github-managed-issue-zh-cn.png">查看完整截图</a>。</figcaption>
</figure>

### GitLab

```yaml
triggers:
  - name: gitlab
    kind: gitlab
    base_url: https://gitlab.com
    token_env: AICR_GITLAB_TOKEN
    webhook_secret_env: AICR_GITLAB_WEBHOOK_SECRET   # 以 x-gitlab-token 发送
```

GitLab 通过 token 比对（`x-gitlab-token` 头）校验入站 webhook，而非 HMAC。

### 同一路由上的多 profile

GitHub 和 GitLab 可以在**同一路由**上定义多个 trigger profile。当不同仓库需要不同的出站
token、webhook secret 或文件过滤时，使用独立的 trigger 名称；AICR 根据已验证的凭据加上
webhook payload 中的仓库 `full_name` 选择最终 profile。

```yaml
triggers:
  - name: github-core
    kind: github
    token_env: AICR_GITHUB_CORE_TOKEN
    webhook_secret_env: AICR_GITHUB_CORE_WEBHOOK_SECRET
  - name: github-external
    kind: github
    token_env: AICR_GITHUB_EXTERNAL_TOKEN
    webhook_secret_env: AICR_GITHUB_EXTERNAL_WEBHOOK_SECRET
    include_cr_file: ["**/*.ts", "**/*.tsx"]

workspaces:
  instances:
    core-repo:
      source_repo: { trigger: github-core, repo: "my-org/core-repo" }
    external-repo:
      source_repo: { trigger: github-external, repo: "partner-org/external-repo" }
```

## Trigger 提供商

Trigger 提供商不接收 VCS webhook。VCS 服务端 hook 把最小元数据（变更号、作者、client）
POST 到 AICR，AICR 用**自己**配置的凭据拉取 diff。hook 端点由服务端 API key
（`X-API-Key` 头）鉴权，而非 HMAC。

### Perforce (P4)

P4 服务账号负责读取源码。变更通知可发送到 `/triggers/p4` 或 `/triggers/<workspace>/p4`。
示例脚本使用有目标工作区访问权和 `review:create` 权限的机器 API 密钥。未指定仓库时，
路由必须只匹配一个绑定。匹配多个绑定时请指定 `AICR_DEPOT_PATH`。

首次受理提交时，AICR 从 P4 核实作者和变更文件。应用映射、排除项和 CL 限制后没有可见文件时，
触发器返回 HTTP 200、`state: ignored` 和 `reasonCode: p4_outside_view`，不创建评审任务。
重复通知已受理的提交时，沿用原评审 ID。

已提交的变更未指定基线时，AICR 先在同一 depot 路径查询此前 128 个编号内的最后一次提交。
没有匹配时再查全部更早提交。提交稀疏的流也能找到原有基线。

如需核查漏掉的提交，在对应仓库下添加 `polling: { interval_seconds: 300 }`。
省略该配置时只使用触发器。首次检查默认从最新已提交的 CL 开始跟踪，历史提交不产生评审费用。
如果已核对遗漏范围和预计费用，可在首次启用前设置 `start_after`，补评该 CL 之后的变更。
已有水位优先，重启或修改起点不会倒退。
首次检查迟迟没有记录，或距上次检查超过两个轮询间隔再加 60 秒时，Admin 会告警。
每个绑定独立计算首次检查的等待时间，更新其他配置不会推迟告警。
单个仓库写入水位失败时，其他仓库仍继续检查。

系统每轮按从旧到新的顺序处理至多 4 条变更。积压超过 20 条时暂停。
确认范围后将 `catch_up_through` 设为本次允许评审的最后一个已提交 CL，不能超过当前最新 CL。
验证上一批后再扩大范围，追平后移除该设置。在「工作区与项目」展开 P4 状态，
可查看最近检查时间、成功时间、水位、失败原因和过滤数量，按 CL 查询最近 64 次处理决定并打开关联评审。
空轮询只能验证连接，还需在真实变更上核对评审和投递回执。

```yaml
plugin_platform:
  schema_version: "1.0.0"
  defaults: {}
  workspaces:
    engine:
      p4_repositories:
        engine:
          port: ssl:perforce.example.com:1666
          user: aicr-service
          stream_name: //depot/main
          depot_prefix: //depot/main
          fixed_view:
            client: aicr-fixed-engine
            mappings: ["//depot/main/... //aicr-fixed-engine/..."]
```

通过独立渠道核验 P4 服务器的 SSL 指纹，为服务账号配置 [P4TRUST](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_trust.html)。服务遇到未知指纹或指纹轮换时停止访问。部署脚本保留 `/app/data/p4trust`，并将 `P4TICKETS` 指向 `/app/data/private/p4tickets`。

仓库的 `user` 通过 `p4 -u` 指定，优先于进程的 `P4USER`。票据文件仅允许运行身份访问。需要应用代管续期时，设置与仓库一致的 `AICR_P4_LOGIN_PORT` 和 `AICR_P4_LOGIN_USER`。优先将 `AICR_P4_LOGIN_PASSWORD_FILE` 指向受保护的绝对路径。未配置密码文件时仍可用 `P4PASSWORD`，服务仅在续期时通过标准输入传递密码。首次接入后按同一运行身份检查 `p4 info -s`、[p4 login -s](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_login.html)、最新提交以及固定视图内的文件。日志和命令行中禁止出现密码或票据。

新问题卡会区分网络失败（`errors.vcs_p4_network`）和续期锁冲突（`errors.vcs_p4_ticket_lock`）。在提供 `/usr/bin/flock` 的 Linux 上，票据私有目录需支持文件锁和硬链接。续期进程退出后，服务取得锁并确认残留标记属于同一锁文件才会接管。请保留 `.renew.guard`。遇到旧标记或其他平台的锁冲突，先核实是否有进程正在续期，不能仅根据文件时间解锁。

搜索大仓库时，尽量提供 `pathPrefix`。直接绑定的仓库会在服务端限定目录，末尾可带 `/`。有导入或重映射的固定视图仍按完整映射过滤。同一节点和权限范围内的并发查询可以共用正在读取的同一页已提交文件，各自计算命中，读取结束后不保留该页。CodeGraph 准备已提交版本时，每棵树最多并行读取四个文件。搁置变更和有总字节上限的读取仍顺序执行。

用 `p4 triggers` 注册：

```text
aicr-review change-commit //depot/main/... "/path/to/p4-trigger.sh %change% %user% %client%"
```

保留 `%user%` 和 `%client%`——它们作为 changelist 作者和提交 client 转发给 AICR，用于报告
归属。AICR 适配器配置的 P4 workspace 仅作分析 client，不作为对外的提交者元数据。

把 `example/p4-trigger.sh` 复制到 **P4 服务端主机**（不是 AICR 容器），加可执行权限
（`chmod +x`），并在该主机设置以下环境变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `AICR_URL` | 是 | AICR 服务地址，如 `http://10.64.8.2:8090` |
| `AICR_API_KEY` | 是 | 有权在目标工作区创建评审的机器 API 密钥。 |
| `AICR_DEPOT_PATH` | 否 | 已配置的 depot 前缀、stream 名或仓库 ID。路由有歧义时必填。 |
| `AICR_P4_COLLECT_FILES` | 否 | 默认 `0`。保持禁用，这样 p4d trigger 不运行 `p4 describe`，也不需要本地 `p4 trust`。 |
| `AICR_P4PORT` | 否 | 仅当 `AICR_P4_COLLECT_FILES=1` 时必填；必须显式指定，如 `ssl:p4.example.com:1666`。 |
| `AICR_P4USER` | 否 | 可选采集模式用户覆盖；否则脚本用 trigger `%user%`，再退到 `P4USER`（绝不隐式用 OS `root`）。 |
| `AICR_P4CLIENT` | 否 | 可选采集模式 client 覆盖；否则用 trigger `%client%`，再退到 `P4CLIENT`。 |
| `AICR_P4PASSWD` | 否 | 可选采集模式密码/ticket；仅当 P4 安全级别要求登录时，配合显式 service user 使用。 |
| `AICR_P4_AUTO_TRUST` | 否 | 可选采集模式的 `1`/`true`；默认 `0`。否则以 trigger OS 用户身份执行一次 `p4 trust`。 |

脚本默认**不**运行 `p4 describe`，避免 p4d 侧 SSL trust 提示阻塞提交。脚本在本地记录失败并以
成功码退出，这样异步评审永远不会阻塞提交链路。

服务启动后，可手动测试端点：

```bash
# 带 API key（启用 server.auth 时必填）：
curl -X POST http://localhost:8080/triggers/p4 \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_API_KEY" \
  -d '{"change":"12345","user":"testuser","depot_path":"//depot/main","files":["//depot/main/src/main.cpp"]}'
```

成功响应返回 `{"accepted": true, ...}`。

### Subversion (SVN)

```yaml
triggers:
  - name: svn-main
    kind: svn
    repository_url: "https://svn.example.com/repos/project/trunk"  # 必填
    username_env: AICR_SVN_USER         # 可选
    password_env: AICR_SVN_PASSWORD     # 可选
    trust_server_cert: false            # 除非外部固定 trust，否则保持 false
    revision_url_template: "https://svn.example.com/viewvc/project?view=revision&revision={{revision}}"
    watch_path: ["src/", "include/"]
    include_cr_file: ["**/*.cpp", "**/*.h"]
    exclude_cr_file: ["**/*.gen.cpp"]
```

`repository_url` 对 `/triggers/svn` **必填**。post-commit hook 只转发 revision 元数据；
AICR 用服务端配置的 `repository_url` 加自己的 SVN 凭据拉取 diff。payload 中的仓库 URL 字段
会被忽略，入站 hook 无法切换被评审的仓库。

diff 和问题路径相对于选定的仓库范围。例如范围为 `/project/trunk` 时，
`src/app.ts` 在下载文件和审查输出中仍为 `src/app.ts`。AICR 去除 SVN revision
标记，将复制文件归属到目标路径，并在调用模型前拒绝冲突的范围元数据。

在 SVN 仓库 `hooks/` 目录安装 `post-commit`：

```bash
#!/bin/bash
REPOS="$1"
REV="$2"
export AICR_URL="http://<aicr-host>:8080"
export AICR_API_KEY="<与 server.auth.api_key_env 相同的值>"
/path/to/svn-trigger.sh "$REPOS" "$REV"
```

把 `example/svn-trigger.sh` 复制到 SVN 服务端主机并加可执行权限（`chmod +x`）。脚本需要
`jq` 和 `svnlook`（SVN 服务端环境自带）：`svnlook` 读取作者、日志信息和变更路径，脚本再
把它们编码为 JSON 并 POST 到 `/triggers/svn`。脚本不发送仓库 URL——AICR 始终使用服务端配置的
`repository_url`。

服务启动后，可手动测试端点：

```bash
# 带 API key（启用 server.auth 时必填）：
curl -X POST http://localhost:8080/triggers/svn \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_API_KEY" \
  -d '{"revision":"123","author":"testuser","files":["src/app.cpp"]}'
```

成功响应返回 `{"accepted": true, ...}`。

## 文件过滤

所有提供商共用同一套三级过滤流水线，在评审前应用到变更文件列表：

```text
全部变更文件 → watch_path → include_cr_file → exclude_cr_file → 待评审文件
```

| 字段 | 类型 | 行为 |
| --- | --- | --- |
| `watch_path` | `string[]` | 仅分析这些 depot/仓库相对子路径下的文件。省略 = 全部路径。 |
| `include_cr_file` | `string[]` | glob 模式；文件**至少匹配一个**才会被分析。 |
| `exclude_cr_file` | `string[]` | glob 模式；匹配**任意**模式的文件被**跳过**。 |

glob 语法：

- `**/*.cpp` —— 匹配 `foo.cpp`、`src/foo.cpp`、`a/b/c/foo.cpp`（任意深度）
- `*.md` —— 匹配任意深度的文件 basename
- `src/**` —— 匹配 `src/` 下所有内容
- `**/*.pb.*` —— 匹配 `foo.pb.h`、`foo.pb.cc` 等

## 通过评论手动重审

在支持的 PR/MR 评论事件中，用户可以不推送新提交就请求一次新评审：

- `/aicr review`
- `/review`

同一目标的重复命令会被合并：当前评审先完成，然后 AICR 用最新事件跑一次
最终重审。

## 非 PR 评审的目标链接

内置模板渲染 `target.markdownLink` / `target.displayText`，不假设每次评审都是 PR。Git 提交
链接由 `base_url` + 仓库 + revision 自动推导。P4 和 SVN 可以提供显式 URL 模板：

```yaml
triggers:
  - name: p4-main
    kind: p4
    change_url_template: "https://swarm.example.com/changes/{{revision}}"
  - name: svn-main
    kind: svn
    revision_url_template: "https://svn.example.com/viewvc/project?view=revision&revision={{revision}}"
```

模板变量在替换前做 URL 编码。
