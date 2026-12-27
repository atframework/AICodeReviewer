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

## 编写独立插件

下面示例展示如何在独立工程中仅安装 `@aicr/plugin-sdk`，实现一个同时声明可选 `reconcile` 对账能力的 HTTP 输出插件：

```typescript
import {
  definePlugin,
  Port,
  type Delivery,
  type DeliveryInput,
  type StoredIntent,
  type Call,
} from "@aicr/plugin-sdk";

export const customHttpOutputPlugin = definePlugin({
  manifest: {
    id: "acme.output.webhook",
    version: "1.0.0",
    sdkRange: "^1.0.0",
    capabilities: [{ port: Port.Delivery, name: "webhook" }],
    permissions: ["egress:http"],
  },
  setup(ctx) {
    const delivery: Delivery = {
      async prepare(input: DeliveryInput, _call: Call) {
        return {
          ok: true,
          value: {
            intentId: input.deliveryKey,
            deliveryKey: input.deliveryKey,
            runId: input.runId,
            target: input.target,
            payloadHash: input.payloadHash,
            status: "prepared",
          },
        };
      },
      async send(intent: StoredIntent, _call: Call) {
        return {
          ok: true,
          value: {
            intentId: intent.intentId,
            status: "delivered",
            externalRef: `remote:${intent.deliveryKey}`,
          },
        };
      },
      async reconcile(intent: StoredIntent, _call: Call) {
        return {
          ok: true,
          value: {
            intentId: intent.intentId,
            status: "delivered",
            externalRef: `remote:${intent.deliveryKey}`,
          },
        };
      },
    };
    ctx.provide(Port.Delivery, "webhook", delivery);
  },
});
```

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
