---
title: 运维与安全
description: 管理后台 dashboard 与 metrics、管理员认证、secret scrubber、沙箱安全模型、socket 风险、备份与升级/回滚。
---

本页介绍 AICR 部署上线后的日常运维：管理后台 dashboard 与 Prometheus metrics 端点、管理员认证、
secret scrubber、沙箱安全模型、Podman/Docker socket 威胁模型、备份，以及升级/回滚。

## 管理后台 dashboard

设置 `admin.username_env` 加上 `admin.password_env` 或 `admin.password_hash_env` 之一，即可启用内置
dashboard。该 dashboard 是独立的超级管理员界面 — 它**不**复用 webhook HMAC 或 trigger API key
（参见 [身份认证与密钥](/zh-cn/configuration/authentication/)）。页面同时提供可观测性
（统计、实时 run、事件）与配置管理（**Config** 标签）。

| 路由 | 方法 | 用途 |
| --- | --- | --- |
| `/dashboard` 与 `/` | GET | 提供内嵌的 SPA |
| `/api/admin/login` | POST | 返回 Bearer 会话令牌 |
| `/api/admin/stats` | GET | 全部时间、今天、本周、本月的统计，外加项目 / provider / 最近运行数据 |

### 管理员认证

生产环境优先使用 `password_hash_env`（格式 `sha256:<hex>`）；小型内部部署允许使用原始密码 env，但会
以常数时间摘要比较、限流，并且绝不记录日志。

### 配置密钥封存

发布到数据库配置源的明文凭据（各 `*_env` 字段的同名明文字段
`api_key`/`token`/`webhook_url` 等）在写入前以 AES-256-GCM 封存——revision、
运行时快照及其备份只存密文。每个需要发布或激活此类配置的副本都必须设置
`AICR_CONFIG_SECRETS_KEY`（32 字节，hex 或 base64）；未配置密钥时发布明文以
`secrets_key_missing` fail-closed，缺少密钥的副本拒绝激活含密文的配置
（`config_unavailable` / 503，修复后恢复）。只使用 env 引用的部署无需密钥。
轮换：生成新密钥写入 `AICR_CONFIG_SECRETS_KEY`，旧密钥移入
`AICR_CONFIG_SECRETS_KEY_PREVIOUS`（逗号分隔、仅解密）；新写入使用新密钥，
历史 revision 保持可解。存储备份可安全拷出，但未加密的其余内容仍需保护；
封存密钥本身绝不入库。

生成密钥：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

:::caution[会话 TTL 单位是秒]
管理员会话 TTL 字段是 `session_ttl_seconds`（默认 `86400` = 24 小时）。名为 `session_ttl_minutes`
的字段会被**忽略**。如果你复制了使用分钟的旧示例，会话不会按你期望的间隔过期。
:::

生成 sha256 密码哈希：

```bash
node -e "console.log('sha256:' + require('crypto').createHash('sha256').update(process.argv[1]).digest('hex'))" 'your-password'
```

## Prometheus metrics

服务端暴露了一个 Prometheus 兼容的 `/metrics` 端点。在你现有的 Prometheus/Grafana 技术栈中，把它与
`/healthz`（用于存活检测）一起抓取即可。

`aicr_knowledge_backend_queries_total` 统计实际发出的知识检索，
`aicr_knowledge_backend_query_duration_seconds` 记录单次耗时。
用 `backend`、`purpose` 和 `status` 分开核对 Wiki、CodeGraph 在正式评审、后台对照和临时知识中的表现。
`aicr_knowledge_retrieval_duration_seconds` 继续记录包含并行查询在内的整个检索步骤耗时。

`aicr_tgrep_snapshot_lookups_total` 分别统计快照复用（`hit`）、需要重建（`miss`）、查找异常和跳过。命中率用同一时间窗口内的 hit 除以 hit 与 miss 之和。`aicr_tgrep_build_duration_seconds` 和 `aicr_tgrep_snapshot_wait_duration_seconds` 汇总构建和等待耗时。服务端进程内执行的工具查询还提供 `aicr_tgrep_queries_total`、`aicr_tgrep_query_duration_seconds` 和 `aicr_tgrep_queries_truncated_total`。这些指标按进程累计。

盘点成功后，`aicr_tgrep_cache_bytes` 显示 checkout、索引和残留数据的逻辑字节数，同一次采样覆盖的目录内对硬链接去重。`aicr_tgrep_cache_sample_timestamp_seconds` 标记当前采样时间。达到条目上限或超时会改为部分样本：`aicr_tgrep_cache_inventory_complete` 为 `0`，字节指标带 `accounting="logical_unique_partial"`，快照指标带 `accounting="partial"`。盘点错误与缓存清理错误分别记录。

临时文件锁阻止共享缓存标记发布时，服务最多尝试四次原子重命名。已有副本为同一工作区发布标记时，服务复用该标记。发布持续失败时，评审回退到普通搜索，并记录缓存错误。

启用 CodeGraph 后，同仓库、同权限范围、同基线修订的多次评审可以复用索引构建任务，各自仍有独立评审任务。工作进程在读取源文件和发布索引前复核授权。遇到 `codegraph_binding_changed` 时，先检查工作区权限、仓库绑定和当前启用的知识库，再判断是否需要重试。

## 存储（SQLite / PostgreSQL）

插件平台默认使用 SQLite，数据库为 `--data-dir` 下的 `platform.sqlite`。
使用 PostgreSQL 时，在插件平台配置中选择事务库。

```yaml
plugin_platform:
  # 配置格式版本
  schema_version: '1.0.0'
  # 评审与作业队列使用的事务库
  storage:
    # 事务库后端
    backend: postgres
    # 存放 PostgreSQL 连接串的环境变量
    connection_env: AICR_DATABASE_URL
```

两种后端共用评审和作业执行流程。多个实例共享 PostgreSQL 时，还需访问同一套获准的正文存储和密钥。
将连接串放入服务环境变量。[存储](/zh-cn/configuration/storage/)

## Secret scrubber

AICR 在四个边界对已知密钥进行脱敏，之后再持久化或输出内容：

| 边界 | 脱敏内容 |
| --- | --- |
| Prompt | 交给 agent 的指令负载 |
| Log | 写入应用日志的任何内容 |
| Template | 渲染后的 output-channel 模板 |
| Output | 最终发布的报告（PR 评论、飞书卡片等） |

:::note[这是纵深防御，而非最小暴露]
scrubber 是**纵深防御**措施，不能替代最小暴露原则。无论如何都应坚持最小权限：

- 每个 VCS provider 使用只读、受限的出站令牌。
- 使用专用、受限的 P4/SVN 服务账号。
- LLM 密钥仅限定在 AICR 实际使用的模型上。

scrubber 用于捕获意外泄露；它无法撤销被故意放进 prompt 或提交进被审查文件中的密钥。
:::

## 沙箱安全模型

每个 agent 运行都可以隔离在沙箱容器中。该安全模型在 `native`、`docker`、`docker_socket` 和
`podman` 后端上都成立：

- **命令白名单。** 在调用任何容器引擎之前，会先针对 `ALLOWED_COMMANDS` 检查容器命令。未知命令在
  预检阶段失败。
- **只读 `source/`。** 源码以只读方式挂载到 `/workspace/source`。agent 无法修改被审查的代码。
- **隔离的 cwd。** `agent/` 和 `tmp/` 是仅有的可写 workspace 挂载；工作目录按每次运行进行范围隔离。
- **env 文件位于挂载之外。** 临时 `--env-file` 文件创建在挂载的 workspace 目录**之外**，并在运行后
  删除，因此被攻破的 agent 无法从 workspace 树读取同级运行的密钥。
- **超时清理。** `agent.timeout_seconds` 会触发整棵进程树的杀死 — agent 二进制及其 worker 子进程 —
  因此运行无法通过遗留孤儿 worker 来超支。参见
  [Docker 部署](/zh-cn/deployment/docker/#agent-超时与进程清理)。

## Podman / Docker socket 风险

嵌套容器沙箱（见 [Docker](/zh-cn/deployment/docker/) 与 [Podman](/zh-cn/deployment/podman/)）需要
把宿主 Podman 或 Docker socket 挂载进 AICR 容器。**该 socket 是对宿主容器引擎的完整、root 等效
访问** — 谁能与它对话，谁就能以拥有该 socket 的宿主用户身份启动容器并运行任意代码。

仅在你完全可控的宿主上启用嵌套容器沙箱，并尽可能优先使用 rootless 用户级 Podman socket
（`/run/user/$UID/podman/podman.sock`），而不是系统级 Docker socket。

## 数据目录备份

备份三个挂载的数据卷即可。它们包含了 AICR 持久化的全部内容：

| 卷 | 容器路径 | 内容 |
| --- | --- | --- |
| `aicr-data` | `/app/data` | SQLite 存储、运行历史、队列状态 |
| `aicr-workspaces` | `/app/workspaces` | 克隆仓库 / 检出缓存 |
| `aicr-logs` | `/app/logs` | 应用日志文件 |

一个最小的离线备份：

```bash
docker run --rm -v aicr-data:/data -v "$PWD/backup:/backup" alpine \
  tar czf /backup/aicr-data-$(date +%F).tgz -C /data .
```

`config.yaml` 和 `.env` 在宿主上（通常在 `example/` 下）— 请单独备份。它们不属于命名卷。

:::tip[恢复顺序]
先停止容器，恢复三个卷，再启动容器。SQLite 存储承载了运行状态，因此在服务端运行期间恢复它会造成
状态撕裂。
:::

## 升级与回滚

由于 `config.yaml` 和 `.env` 是**卷挂载**的（不是固化进镜像的），升级有两条通道：

| 变更类型 | 流程 |
| --- | --- |
| **仅配置**（LLM 模型、triggers、outputs、新增 workspace、标签规则等） | 编辑 `config.yaml` 和/或 `.env`，然后重启容器。无需重新构建。 |
| **代码变更**（新的 AICR 版本、Dockerfile / 工具列表变更） | `docker build -t aicodereviewer -f deploy/Dockerfile .`，然后重启容器。 |

仅配置变更的重启：

```bash
docker restart aicr
```

回滚按相反顺序同理操作：保留上一版本的镜像标签，对相同的卷 `docker run` 旧镜像即可。因为状态位于
卷中（而非镜像中），只要 SQLite schema 没有发生不可逆的前向迁移，镜像回滚不会丢失运行历史 — 因此
在部署会带来 schema 迁移的新镜像之前，先对 `aicr-data` 卷做一次快照。
