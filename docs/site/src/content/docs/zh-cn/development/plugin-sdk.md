---
title: 插件 SDK 与平台架构
description: 使用独立发布的 @aicr/plugin-sdk 开发、打包、测试和注册外部插件，以及插件平台核心包与新增后端协议验证样例说明。
---

AICodeReviewer 新插件平台将模型、代码仓、触发入口、评审策略、工具、知识库、上下文压缩、输出投递、认证、存储、沙箱与可观测性统一抽象为标准端口。外部仓库只需安装单独发布的 `@aicr/plugin-sdk` 包即可编写、编译和自测插件，无需依赖宿主代码或框架内部类型。

## SDK 子路径与边界

`@aicr/plugin-sdk` 采用单包多子路径导出，运行时仅依赖 `zod`，不暴露任何宿主实现或底层容器类型：

| 子路径 | 用途 |
| --- | --- |
| `@aicr/plugin-sdk` | 插件清单 `definePlugin`、能力端口常量 `Port`、实例与调用上下文、结果与错误码类型 |
| `@aicr/plugin-sdk/browser` | 仅浏览器安全类型与管理端表单/元数据契约，不含 `node:*` 模块，供前端与管理端插件使用 |
| `@aicr/plugin-sdk/mcp` | 工具声明、工具调用事件与受控 MCP 协议契约 |
| `@aicr/plugin-sdk/resources` | 双语语言包一致性校验 `validateBilingualParity` 与单遍安全模板渲染 `renderSafeSinglePass` |
| `@aicr/plugin-sdk/testing` | 独立插件测试宿主工具，用于在空白项目中校验插件声明、权限边界与协议契约 |

源码接口的 `RevisionSet.headAuthor` 和 `RevisionSet.hasVisibleChanges` 均为可选字段。
仅在可以从源端核实作者和授权视图内的变更文件时填写。P4 适配器从已提交的 CL 读取这两项。
省略字段时沿用原有行为。

## 编写独立插件

下例的 HTTP 入口只使用为当前通道批准的受限出口。在 `aicr.plugin.json` 中声明 `output` 端口的 `webhook` 贡献，把 `channel` 绑定到获准的通道 ID。宿主提供报告、应用当前预算，在发送前冻结请求。仅当绑定支持状态查询时才公开 `reconcile`。

```typescript
import { definePlugin, Port, type BindingId, type ContributionId } from "@aicr/plugin-sdk";
import type { Delivery } from "@aicr/plugin-sdk/contracts/output";

export default definePlugin<{ channel: BindingId }>({
  async activate(ctx) {
    const id = ctx.config.channel;
    const egress = ctx.use(Port.Egress, id);
    const delivery: Delivery = {
      prepare(input, call) {
        return egress.prepare({
          resultRef: input.resultRef, destination: id, credential: id,
          template: "review-report" as BindingId, method: "POST",
        }, call);
      },
      send(intent, call) {
        return egress.dispatch({ intentId: intent.id, digest: intent.digest }, call);
      },
    };
    const status = egress.status?.bind(egress);
    if (status) delivery.reconcile = (intent, call) =>
      status({ intentId: intent.id, digest: intent.digest }, call);
    ctx.provide(Port.Output, "webhook" as ContributionId, delivery);
  },
});
```

## 模型端点

直接挂载 `aicr.model.providers` 时，每种协议只注册一个 `modelProvider` 端口 ID。
如果 `providers` 中多条记录的 `kind` 相同，请为每条记录指定不同的 `bindingRef`。
调用 `capabilities` 时传入此别名，校验、流式请求和普通请求通过 `ModelRequest.bindingRef`
传入别名，`modelRef` 保留上游模型 ID。缺少别名或别名未知时，插件会在发送请求前拒绝调用。
每种协议只有一个端点时仍可省略别名。

## 评审结果与投递钩子

在清单的 `hooks` 数组逐项声明操作和阶段，所需权限同时写入清单和当前工作区的安装审批。激活时用 SDK 的 `Hook` 常量注册处理函数。每项操作都配对执行 `before` 检查与 `after` 只读观察。

| 操作 | 宿主动作 |
| --- | --- |
| `result.validate` | 校验候选报告，选择有证据的关系。 |
| `result.commit` | 同时提交报告和各个获准目标的待投递任务。 |
| `delivery.prepare` | 计算展示内容，冻结一个投递意图，不发送。 |
| `delivery.send` | 对已保存意图执行一次发送。上传和独立附图分别记录尝试。 |
| `delivery.reconcile` | 写入结果不明且目标支持对账时，查询原意图的状态。 |

下面的独立策略插件需要声明 `operation: "delivery.prepare"` 和 `phase: "before"`。它只收紧企业微信的消息上限，目标和报告保持不变。

```typescript
import { Decision, definePlugin, Hook } from "@aicr/plugin-sdk";

export default definePlugin({
  async activate(ctx) {
    ctx.on(Hook.DeliveryPrepareBefore, async (input) => {
      if (input.channel !== "wecom" || input.maxMessages !== 2) {
        return { action: Decision.Pass };
      }
      return { action: Decision.Patch, expectedDigest: input.digest, changes: { maxMessages: 1 } };
    });
  },
});
```

前置钩子可以放行或拒绝。上述操作中只有 `delivery.prepare.before` 可以提交补丁。使用当前输入的摘要值，将 `maxBodyBytes` 或 `maxMessages` 调低至正整数，将 `maxImageBytes` 调低至非负整数，或将 `formats` 收紧为当前候选格式的不重复子集。空列表会关闭图示。无效补丁无法改写已冻结的意图。

通过 `operationId` 和 `attemptId` 关联每次尝试。后置观察器先检查 `outcome.state`，发送操作执行成功后还需查看返回的回执状态。平台回执仍可能是 `unknown`。观察器不能批准重发。修改正式安装前，可先[查看执行链或试运行策略](/zh-cn/start/dashboard/#排查-hook)。

### 本地图示渲染器

`@aicr/plugin-sdk/contracts/diagram` 定义 `ReportDiagram.render`。内置插件 `aicr.output.review-diagram` 在 `Port.ReportDiagram`（`report.diagram`）提供 `review-diagram`。宿主先选取关系并过滤标签，渲染器不接收源码行、网络凭据或投递目标。它返回单个带围栏的 Mermaid 块、无围栏的 ASCII、透明 PNG，或附有原因的 `none`。宿主决定[最终呈现方式](/zh-cn/configuration/outputs/#评审图示)。通用 HTTP、脚本和外部绑定的输出插件沿用原有载荷协议。

专项评分插件只需实现 `Scorer` 端口的 `score` 方法，抽样分组、独立样本隔离、对比执行与费用归属均由宿主统一调度。

## 打包与本地校验

在仓库根目录可以打包 SDK 并验证空白项目独立消费、类型检查与全量插件平台测试：

```bash
pnpm --filter @aicr/plugin-sdk pack --pack-destination build/tmp
node node_modules/typescript/bin/tsc -b tsconfig.json --pretty false
node node_modules/vitest/vitest.mjs run packages/plugin-sdk/test packages/plugin-host/test packages/dashboard/test
```

## 运行隔离与插件数据生命周期

- **执行模式**：内置插件与经管理员审核的插件允许在 `@aicr/plugin-host` 进程内运行；第三方未审核插件默认通过 Wire v1 隔离执行器或远程协议运行，避免直接访问宿主内存与密钥。
- **配置分层与预览**：所有平台配置项均支持全局默认值与工作区独立覆盖。管理员发布配置前必须先执行权限差异预览，并支持按版本一键回滚。完整配置示例见 `example/config.plugin-platform.yaml`。
- **数据迁移与卸载清理**：插件通过 SDK 声明自有数据集与版本迁移任务；卸载后进入默认 7 天保留窗口，到期由后台无人值守清理作业逐后端删除数据并核验结果，避免备份恢复后复活已删内容。
- **技能改进边界**：技能自循环只产出修改建议与新技能草稿，支持隔离回放与差异导出；管理端 API 对直接应用建议路径明确返回 `405`，由维护者手工修改并提交仓库后再复查。

在管理端加载工作区后，可预览并卸载已审核且没有私有数据集、钩子和依赖方的触发实例。`/api/admin/workspaces/{id}/plugin-data` 下的接口保存卸载回执并阻止原实例继续受理回调。卸载需要 `plugin-data:uninstall`，读取回执需要 `plugin-data:read`。

卸载和后台清理可能同时缩短密钥有效期。若后台已确认同一任务、同一安装和同一次撤销的相同截止时间，卸载会复用该回执。归属、撤销记录或截止时间不一致时仍返回冲突。

## 新增后端协议验证样例

本地验证时可让平台自动分配 HTTP 端口。若系统分配了浏览器或 Node Fetch 禁用的端口，平台会重新申请。显式指定的端口保持不变。

针对首版暂不作为生产完整实现的 9 类新增后端，`plugins/samples/protocol-samples` 提供符合 SDK 契约且可运行的协议验证样例，用于核验接口形态、权限边界、错误语义与隔离要求：

| 类别 | 样例后端 | 验证范围 |
| --- | --- | --- |
| 身份认证 | LDAP、SAML、OIDC | 认证挑战、回调校验、防重放、权限撤销与登出 |
| 可观测与提示词 | Langfuse | OTLP 链路导出与提示词版本拉取权限分离、正文隔离 |
| 对象存储 | S3、RustFS | `BlobStore` 条件写入、范围读取、多版本删除与孤儿清理 |
| 执行沙箱 | 受限进程沙箱 | 能力探测、不满足隔离约束时拒绝启动与最小读写边界 |
| 扩展知识后端 | SAG2、GraphRAG | 版本绑定、权限过滤、多跳/图谱检索、独立评分与来源撤回 |

以上样例仅用于协议兼容性验证，不能直接替代面向特定生产环境的商业产品集成。
