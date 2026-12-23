# 知识 SDK 与 Wiki、CodeGraph 的实现设计

[现有的专项输入](../../../packages/server/src/specialist-review.ts)能告诉我们“这次读到了哪段补丁”。
维护者还需要知道“为什么约定如此”“哪些调用方受影响”和“本次长会话已经查过什么”。
前两个问题分别交给 Wiki 和代码图。第三个问题由[会话上下文插件](context-execution.md#billion-context)处理。
知识库只按**能回答的关系**选择，不用相同的关键词命中率横向打分。

## 绑定和调用

[知识配置](knowledge.md#作用域与实例)选择实例。[审计](knowledge-audit.md)定义检查项。
本页和[端口规范](ports.md)中的类型是目标协议。所有方法最后一个参数均为宿主生成的 Call。
时间为 UTC 毫秒，范围为一基闭区间，字节区间为零基左闭右开。ID 是作用域内不透明字符串。

```ts
type Kind = "fact" | "exception" | "symbol" | "edge" | "session"
type Ref = {
  repo: string, revision: string, path: string, lines: [number, number],
  digest: string, accessVersion: string
}
type Snapshot = {
  instance: string, scopeRef: string, sourceRevision: string,
  head: string, indexHead?: string, extractor: string, expiresAt?: number
}
type Capabilities = {
  kinds: Kind[], relations: string[], exact: Kind[], canWrite: boolean,
  canExpand: boolean, canPin: boolean, canFilterBeforeRead: boolean
}
type Probe = {
  obligationId: string, snapshot: Snapshot, kind: Kind, subject: string,
  predicate: string, applicability: string, aliases: string[], refs: Ref[]
}
type Observation =
  | { state: "present", entries: string[], refs: Ref[] }
  | { state: "absent", checkedKeys: string[], coverageReceipt: string }
  | { state: "unknown" | "lag" | "irrelevant", reasonCode: string }
type Metered<T> = { value: T, usageRef: string, warnings: string[] }
interface Inspection {
  capabilities(call: Call): Promise<Capabilities>
  pin(input: { revision: string, head?: string, scopeRef: string }, call: Call): Promise<Snapshot>
  probe(input: Probe, call: Call): Promise<Metered<Observation>>
  enumerate?(input: { snapshot: Snapshot, cursor?: string, limit: number },
            call: Call): Promise<Metered<{ ids: string[], next?: string }>>
}
```

- 在清单声明 `knowledge.inspection` 和具体读取端口。不得假设所有插件都支持枚举、精确判空、可写或图扩展。
  不支持枚举的适配器应在能力协商中声明可选操作缺席。主库必须支持枚举、来源反查和版本提交。
  精确检查只针对已定义的键空间。别名无法消歧或只有相似度分数时返回 unknown。
- host 从来源建检查项。并行调用 pin，验证 scope、revision、权限和快照期限。每次 search、probe、hydrate
  都绑定同一个快照。不可固定的实例仅作探索提示，不进可复现实验。分页游标绑定实例、快照、过滤摘要与顺序。
- `coverageReceipt` 指向已检查的键空间、索引水位、来源清单、解析失败范围和查询摘要。
  `absent` 只有在声明支持、范围完整且该关系应存在时才可能成为 content_gap。检索日志另用于诊断排序与投递遗漏。
- 记录每个物理调用的排队、执行、CPU、峰值内存、IO、网络、存储、模型请求和命中记录。
  共享建索引费用按实例和代次记一笔，另给每次引用分摊视图。缺少进程级隔离的共享开销标 estimated，禁止重复累加。

## LLM Wiki

按 [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) 的原始资料、维护后的页面和规则组织知识。
本项目实现存储与提交协议。入口为 `plugins/knowledge/llm-wiki`，提供 Store、Indexer、Retriever、Inspection。
维护模型链由宿主调度，抽取、矛盾裁决与页面渲染资源由插件提供。

| 记录 | 主键与内容 | 读取和修改 |
| --- | --- | --- |
| page_head | scope、pageId → version、状态 | 事务内核对预期版本，移动可见指针 |
| page_version | scope、pageId、version → previous、bodyDigest、schemaVersion、decisionId | 仅追加，恢复也生成新版本 |
| fact | pageVersion、factId → subject、predicate、条件、结论、例外、refs | 以主体、关系、适用条件定位，结论变化保留身份 |
| source_link | scope、repo、path、anchor、revision、digest → factId、pageVersion | 由变更反查受影响事实。删除旧路径时也能查到 |
| wiki_change | scope、sequence → changeId、操作、前后版本、物化水位 | 按序更新全文、反向链接、目录和订阅，支持断点恢复 |

1. 启用时从管理员选定版本和路径生成来源清单，先建目录与术语。未处理文件进首轮分区，显示未覆盖。
   抽取只读原始证据，模型输出结构化 facts 和引用。页面 Markdown 是投影，不能用任意 Markdown 覆盖状态。
2. 查询先找路径、锚点、术语、别名和反向链接，再用全文检索和相邻页面扩展。按分支与权限过滤。
   hydrate 返回固定版本段落与行号。probe 查事实键与别名，再查 source_link 和尚未投影的变更。
3. commit 使用 `scope + operationId` 去重。对象先按摘要条件创建，事务内重验权限与预期 head，写版本、事实、
   来源、head 和变更日志。多页合并在同一事务内更新。冲突返回当前 head，重新裁决受影响事实。
   失败未引用对象由清扫器回收。投影落后从事务记录补读。历史版本正文同样受来源撤权约束。
4. 验收先用错误旧单位与新测试触发 replace，再模拟索引中断、并发改写和撤权。
   应可查见前后版本、只发生一次生效提交、旧引用不可泄露。索引恢复后用原问题验证新答案。

## CodeGraph

[CodeGraph 的程序接口](https://github.com/colbymchenry/codegraph)提供代码符号和调用关系。
入口为 `plugins/knowledge/codegraph`，提供 Indexer、Retriever、Inspection 和 Search。
下述 Node 适配以本机可核对的 1.6.0 声明为基线。交付时显式锁定 npm 制品、语法资源和平台二进制，
不依赖操作员机器上的全局 CLI 或已有的 .codegraph 目录。

1. 管理员启用索引后，向 RevisionSource 申请固定版本、已裁去无权路径的只读输入。
   在隔离区构建独立副本，禁止读入仓库自带索引、配置脚本和外链。索引键含工作区、仓库、视图、
   权限分区、revision、工具与语法版本、排除规则。没有建库许可时报告未就绪，不隐式建库。
2. 新副本调用 `CodeGraph.init(root, {index:false})` 后 `indexAll({signal})`。
   增量只在可证明前驱一致的离线副本上做 `sync({paths})`，输入包含新增、修改、改名两端和删除。
   检查遗漏、解析错误、悬空边和外部依赖。无法确认删除、跨文件重新解析或视图变化时全量重建。
   关闭写句柄、验证清单后条件发布新代，旧代等读租约释放再回收。禁止在服务中的快照上 watch。
3. 只读查询用 `CodeGraph.open(root, {readOnly:true, sync:false})`。按路径用 `getNodesInFile`，
   名称用 `searchNodes`，校验路径、限定名和签名后才取 `result.node.id`。符号重名时返回多候选。
   用 `getCallers`、`getCallees`、`getImpactRadius` 有界展开，按边数、深度、字节和时间停止。
   在 finally 关闭句柄。内部节点 ID 只在当前代有效。
4. 将图路径映射成 `fromRef, relation, toRef, confidence, indexHead`。每端用 VCS 重读并核对摘要。
   符号存在性可在已完全解析的文件枚举中检查。动态调用、反射、宏展开或未解析目标缺边记 unknown，
   以 tgrep 和固定版本测试交叉检查。确认解析漏项则修复索引，不能把模型推测的边写进图。
5. 同一实例可将图导航暴露成权限受限的工具。交互式 `codegraph_explore` 的文字输出只供探索，
   结构化评估走适配器。Admin 展示已解析文件、失败语言、旧边、图大小、更新耗时、验证通过的边和引用收益。

验收使用两个同名函数、一次移动、一次删除和一个动态调用。与洁净重建对照，精确到节点位置和边端点。
撤掉一个路径后重建授权视图，旧游标、调用路径和缓存都不得显示该路径。未授权安装时不得触碰工作副本。

## 如何增加其他知识实现

声明检索关系、作用域、可固定版本、精确查验范围和统计能力，注册相应端口，再用同一套件运行授权过滤、
空结果、重复来源、过旧索引、撤回、终止、资源耗尽与反例查询。SAG2 的逐跳选择器可实现 expand，
GraphRAG 的社区报告需返回派生关系和来源撤回方法。只提供查询的服务无须伪造写入和精确存在性检查。
先在隔离语料比较，再开影子，达到[换库门槛](knowledge.md#如何判断是否换库)才允许改变正式绑定。
