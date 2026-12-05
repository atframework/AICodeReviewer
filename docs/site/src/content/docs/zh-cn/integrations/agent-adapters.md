---
title: 迁移到内置 Agent
description: 将旧外部 Agent 和顺序任务配置迁至内置 v2。
---

AICR 的 Agent 评审和长任务统一通过内置 v2 DAG 执行。旧 CLI 使用的模型供应商仍可接入 AICR 的命名模型链。

1. 将全局 Agent 改为 `agent.default: builtin`。清除工作区默认值、实例和路由中的旧 Agent 选择。
2. 在 `llm` 中保留供应商设置和模型 ID，建立命名模型链，并在 DAG 规划与执行档位中引用。
3. 配置持久存储，设置 `review.routing.orchestration.enabled: true` 和 `review.routing.orchestration.mode: execute`。
4. 切换前排空旧队列。已有任务沿用原 ID 查询。新的长任务从管理界面的 v2 入口提交。

参见[Agent 配置](/zh-cn/configuration/agent/)和[部署运维](/zh-cn/deployment/operations/)。
