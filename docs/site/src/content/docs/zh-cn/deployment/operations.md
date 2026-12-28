---
title: 运维与安全
description: 管理后台 dashboard 与 metrics、管理员认证、secret scrubber、沙箱安全模型、socket 风险、备份与升级/回滚。
---

本页介绍 AICR 部署上线后的日常运维：管理后台 dashboard 与 Prometheus metrics 端点、管理员认证、
secret scrubber、沙箱安全模型、Podman/Docker socket 威胁模型、备份，以及升级/回滚。

## 管理后台 dashboard

访问 `/` 或 `/admin`，在[管理面板与评审详情](/zh-cn/start/dashboard/)中查看评审、核对预算和管理配置。

| 路由 | 方法 | 用途 |
| --- | --- | --- |
| `/admin` 与 `/` | GET | 显示登录页或已获授权的管理面板 |
| `/api/admin/login` | POST | 校验用户名和密码，返回会话信息并下发会话 Cookie |
| `/api/admin/session` | GET | 查询账号、权限和过期时间 |
| `/api/admin/overview` | GET | 查看工作区活动、健康状况与预算使用情况 |

### 管理员认证

在服务环境中设置 `AICR_ADMIN_USERNAME`，再设置 `AICR_ADMIN_PASSWORD_HASH`（推荐）或 `AICR_ADMIN_PASSWORD`。脚本可单独配置 `AICR_PLATFORM_ADMIN_TOKEN`，作为管理 API 的 Bearer 令牌。详见[身份认证与密钥](/zh-cn/configuration/authentication/)。

Cookie 会话默认有效期为 `28800` 秒（8 小时）。可将 `plugin_platform.admin.session_ttl_seconds` 设为 `60` 到 `2592000` 之间的整数。只有省略整个 `plugin_platform.admin` 段时，服务才会在使用默认值前读取 `AICR_ADMIN_SESSION_TTL_SECONDS`。

### 配置密钥封存

部署含封存凭据的配置时，每个副本都要设置相同的 `AICR_CONFIG_SECRETS_KEY`。单独备份密钥，并为每个可回滚的配置版本保留对应密钥。换用其他密钥后无法解密旧快照。避免在命令参数、日志或版本库中写入凭据。

## CodeGraph 磁盘告警

Admin 出现 `codegraph_storage_low` 时，打开对应工作区的重试队列，检查数据卷可用空间和空闲 inode。服务根据源码大小、上一份索引的实测大小估计暂存副本、新索引和写入日志的空间，并预留卷容量的 10%，最多预留 8 GiB。首次建图大小和并发写入量无法精确预测。

正常评审继续运行，保留已有索引。等待空间的任务每 30 分钟自动复查，等待不消耗重试次数。建图超时记录为 `errors.codegraph_build_timeout`，计入六次尝试上限。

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

服务从环境变量读取连接串。启动时，服务在 PostgreSQL 事务内加锁并创建缺失的平台表和索引。数据库账号需要相应的初始化权限。连接或建表失败会阻止服务启动。升级前先在备份还原的副本上测试。创建缺失的表和索引无法自动修正已有表中不兼容的列。

切换后端不会自动转移 `platform.sqlite` 中的数据。切换时按以下顺序操作。

1. 暂停新事件，排空评审、投递和后台队列，再停止所有写入进程。核对未结回执。
2. 一并备份事务库、配置、正文和密钥。保留原 SQLite 数据库以便回滚。
3. 需要延续历史时，离线转移并核对运行状态、配置世代、队列和去重记录。没有经过验证的转移方案时，继续使用原后端，或明确划定事件起点后再启用空库。
4. 先启动一个副本，核对生效配置、评审历史、队列和共享正文的访问权限，再恢复事件入口并启动其他副本。

本地 `aicr migrate` 仅检查或初始化 SQLite。详见[存储](/zh-cn/configuration/storage/)。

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

备份前先核对实际挂载。启用 PostgreSQL 时，还要单独备份该数据库，并在恢复时配套还原相同时间点的正文、配置和密钥。

| 卷 | 容器路径 | 内容 |
| --- | --- | --- |
| `aicr-data` | `/app/data` | 正文、索引，以及 SQLite 部署中保存评审和队列状态的 `platform.sqlite` |
| `aicr-workspaces` | `/app/workspaces` | 克隆仓库和检出缓存 |
| `aicr-logs` | `/app/logs` | 应用日志文件 |

一个最小的离线备份：

```bash
docker run --rm -v aicr-data:/data -v "$PWD/backup:/backup" alpine \
  tar czf /backup/aicr-data-$(date +%F).tgz -C /data .
```

`config.yaml` 和 `.env` 在宿主上（通常在 `example/` 下）— 请单独备份。它们不属于命名卷。

:::tip[恢复顺序]
停止所有写入进程。将数据卷和数据库还原到一致的时间点，再启动服务。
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

保留兼容镜像和一致性备份。回滚前分别核对数据库、报告格式、配置和对象格式。
标准镜像内置文件存储读取器，数据卷含压缩对象时优先使用 v1.2.10 或更新版本。

若目标版本为 v1.2.9 且其他格式均兼容，切换前使用当前镜像的[离线导出命令](/zh-cn/reference/cli/#export-blobs)。

1. 排空队列，停止所有写入进程，做一致性备份。把当前数据卷挂载到 `/app/data`，
   将命令中的卷名和当前镜像标签替换为实际值后执行
   `docker run --rm -v aicr-data:/app/data "$CURRENT_IMAGE" export-blobs --data-dir /app/data --preview`。
2. 若 `compressed` 为零，可跳过导出。否则至少为 `expandedBytes`、元数据和目录预留空间，
   并确认可用 inode 充足。未压缩文件优先用硬链接，无法使用硬链接时还需预留 `unchangedBytes`。
   把 `--preview` 替换成 `--apply` 再执行。命令跳过已删除、已撤销和过期对象，
   遇到内容损坏或有效对象缺少密钥会停止发布。
3. 保持停写，将 `blobs/objects` 改为未占用的备份目录名，再将 `blobs/objects-v1.2.9`
   改为 `blobs/objects`，继续使用当前的 `keys` 和 `deletion-ledger`。
   在隔离副本验证回放后再启动旧镜像。若切换失败且尚无写入，恢复原目录名。
4. 一旦恢复写入，其他目录就已过时，禁止再次切回。当前镜像能读取两种格式。
   按备份和删除策略清理过时目录。

## Podman 发布产物保留

使用 `deploy.sh`、Podman overlay 存储、SQLite 和 Quadlet 服务的部署，可把保留清理设为
验收成功后的独立步骤。宿主机需安装 Python 3 和 `flock`。先验证公网入口、配置和业务行为，
保留版本标签，并验证两条回滚路径，包括文件对象格式兼容性。

在部署根目录使用与发布时一致的 `AICR_*` 参数执行。第一条命令只预览。
核对清单后，传入已验收的发布 ID 和本次 `planId` 再执行清理。

```bash
bash deploy.sh retain
bash deploy.sh retain --verified-release "$RELEASE_ID" --plan-id "$PLAN_ID" --apply
```

核对 `keep`、`rollbackBackups`、`removeDirectories`、`removeImages` 和 `skipped`。
脚本保留当前版本和最近两个已验证且具备完整备份的历史版本，再次检查本机健康与就绪状态、
容器挂载、镜像引用和文件标识。清单发生变化后需重新预览。未识别的目录、含数据文件的
暂存目录、容器、持久卷和共享镜像均保留。删除镜像只使用清单中的完整 ID，配合
[Podman 的 `--no-prune` 选项](https://docs.podman.io/en/v5.4.2/markdown/podman-rmi.1.html#no-prune)。
记录实际保留版本及 `freeDelta`，该值是部署所在文件系统的可用字节数变化，可能受并发写入影响。
