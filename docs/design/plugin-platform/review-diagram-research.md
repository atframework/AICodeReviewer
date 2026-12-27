# Review 关系图布局与透明压缩试验

[关系图插件](review-diagram.md)用 ELK 布局流程图和状态图，时序图单独排列生命线。各类图都用 resvg 离线绘图、Sharp 无损压缩 PNG。初期编码试验中的三张合成流程图在像素相同的条件下共从 162,796 字节降至 101,000 字节，减少约 38%。[编译后插件的本地复测](#编译后插件的本地复测)另计完整渲染时间。尚未验证平台接收后的缩放、转码或透明度。

## 复杂关系的布局

| 方案 | 能力与代价 | 取舍 |
| --- | --- | --- |
| [ELK Layered](https://eclipse.dev/elk/reference/algorithms/org-eclipse-elk-layered.html) 和 [elkjs](https://github.com/kieler/elkjs) | 分层排列有向图，支持直角连线、端口和跨层关系。返回坐标与折点，需自行绘制 | 用于静态调用链、数据读写、扇出、汇合与重试回环。沿用宿主控制的标签和 SVG 生成逻辑 |
| [Apache ECharts 服务端渲染](https://echarts.apache.org/handbook/en/how-to/cross-platform/server/) | 可在 Node 中输出 SVG。[关系图系列](https://github.com/apache/echarts/blob/master/src/chart/graph/GraphSeries.ts)提供指定坐标、力导向或环形布局。要控制调用方向、分层与正交走线，还需要另行安排布局 | 静态通知不引入。管理端已计划支持缩放、按问题筛选和点击查看证据，先复用布局坐标并在 SVG 上绑定交互。若实际交互需求超出该方案，再评估 ECharts |
| [Graphviz dot](https://graphviz.org/docs/layouts/dot/) | 适合有向图分层，可处理子图。调用本机程序需要固定可执行文件、字体与执行环境 | 保留为复杂布局对照，首版不要求部署主机预装 dot |

本机用 elkjs 0.11.0 分别布局 4 节点单链、三块互不连线的 10 节点合图、10 节点 12 条边的回环图。固定次序与种子，每个样例布局两次所得 SVG 相同。检查了节点矩形无重叠、边的起止 ID、边数及水平或垂直线段。复杂图横向排开后字会变小，移动端仍需验证纵向重排、长中文和 C++ 标签。没有对 ECharts 或 Graphviz 做性能排名。

## 透明度和文件大小

旧实现 `d0bf0a27` 在 SVG 画布最底层画了白色矩形，直接压缩只能保留白底。本次从透明画布生成样例，给节点和标题单独设置底色。在固定分辨率下，解码后比较所有像素的红、绿、蓝和 Alpha 四个通道，单独统计全透明背景和半透明边缘。每个压缩器的输入都是同一个 [resvg](https://github.com/thx/resvg-js) 原始 PNG。

| 方法 | 单链（字节） | 三问题（字节） | 分支回环（字节） | 三问题压缩耗时中位数，括号内为最小至最大值 | 像素检查 |
| --- | ---: | ---: | ---: | --- | --- |
| resvg 原图 | 34,774 | 92,595 | 35,427 | 不含重编码 | 基准 |
| 仅重压 IDAT，zlib 6 | 29,715 | 81,492 | 32,348 | 12.21 ms（10.93–17.55） | 一致 |
| 仅重压 IDAT，zlib 9 | 29,613 | 81,111 | 32,058 | 64.95 ms（62.20–68.26） | 一致 |
| Sharp PNG 6 | 24,402 | 65,656 | 25,068 | 7.06 ms（6.57–8.40） | 一致 |
| **Sharp PNG 9** | **21,153** | **57,340** | **22,507** | **21.47 ms（18.92–23.65）** | **一致** |
| Sharp PNG 9，开启自适应过滤 | 31,788 | 87,175 | 33,613 | 76.46 ms（68.81–79.76） | 一致 |
| Sharp PNG 9，256 色量化 | 13,686 | 34,940 | 13,351 | 45.23 ms（40.59–46.56） | 不一致 |
| Oxipng WASM 1 | 22,214 | 60,294 | 25,694 | 195.96 ms（190.48–239.08） | 一致 |
| Oxipng WASM 2 | 20,268 | 55,313 | 22,516 | 423.96 ms（399.84–464.90） | 一致 |
| 无损 WebP | 11,878 | 27,618 | 10,532 | 47.56 ms（45.17–60.85） | 本组一致 |

- **通用输出选 PNG。** 用 [Sharp PNG](https://sharp.pixelplumbing.com/api-output/#png) 的 `compressionLevel: 9`，禁用调色板和自适应过滤。三问题样例有 760,916 个全透明像素、10,898 个半透明像素，压缩后全部保持。按企微 Base64 字段计算，大小由 123,460 降至 76,456 字节，尚未计入 JSON。仓库当前仅文档站声明 Sharp 依赖，接入插件时须独立声明并验证目标系统的[原生二进制](https://sharp.pixelplumbing.com/install/#prebuilt-binaries)。
- **部署仅允许 WASM 时可选 Oxipng。** 测试用 [jSquash 的 Oxipng](https://github.com/jamsinclair/jSquash/tree/main/packages/oxipng) 单线程编码，关闭交错与 `optimiseAlpha`。[Oxipng 的 Alpha 优化](https://github.com/oxipng/oxipng)允许改变全透明像素的 RGB。严格逐像素保真时关闭该项。级别 2 比 Sharp PNG 9 在三问题样例上仅少 2,027 字节，耗时中位数约为后者的 20 倍。
- **不默认量化颜色。** 256 色样例保留了全透明背景，但三张图分别有 68、739、244 个像素的 Alpha 值改变。类似 [pngquant](https://pngquant.org/) 的有损量化支持透明通道，仍需区分支持透明与逐像素一致。本次量化数据来自 Sharp，未运行 pngquant 命令行工具。
- **飞书可试无损 WebP。** [WebP 支持无损透明图](https://developers.google.com/speed/webp)，[飞书上传接口](https://open.feishu.cn/document/server-docs/im-v1/image/create.md)接受 WEBP。每种客户端需实测上传后预览、放大和下载，验证透明度与文字清晰度。暂不据此切换企微格式。不能通过 JPEG 或实色铺底换取空间。

## 试验范围与复验

环境为 Windows x64、Ryzen 9 9950X3D、Node 26.13.1、`@resvg/resvg-wasm` 2.6.2、`@expo-google-fonts/noto-sans-sc` 0.4.4 的 400 Regular、Sharp 0.35.6、libvips 8.18.8 和 `@jsquash/oxipng` 2.3.0。三张图宽度均为 1,500 像素，高度依次为 279、795 和 321 像素。三问题样例包含重复扣款、退款后读取旧缓存和旧任务覆盖报告三条独立流程。本次试验未覆盖时序图、状态图或[混合类型分区](review-diagram.md#多问题分区)，实施时需分别复测可读性、耗时与透明度。

逐图串行测试，Sharp 并发度为 1、缓存关闭。每种方法先预热一次并解码检查，再交错执行 7 轮，逐次比对输出字节。共 189 次计时，0 次执行失败。时间从传入内存中的 PNG 到返回完整编码结果，排除加载、布局、栅格化、结果校验、网络和客户端显示。调色板量化使用 256 色、`dither: 0`、`effort: 4`。WebP 使用 `lossless: true`、`effort: 4`。样本不足以推断生产延迟或承诺固定压缩比。

初期编码试验的临时脚本和逐次数据位于 `build/tmp/diagram-research-1227/`，本地复跑命令为 `node build/tmp/diagram-research-1227/bench.mjs`，依赖安装在临时目录和现有文档站。临时目录不随仓库发布。

## 编译后插件的本地复测

在上述 Windows x64 环境启动编译后的服务与 SQLite，用工作区的 `Port.ReportDiagram` 解析 `review-diagram`。启用的工作区获准调用，另一个设为 `off` 的工作区没有该贡献。输入取自[八组合成样例](../../../plugins/output/review-diagram/test/samples.ts)，加同一个报告短编号。每种样例串行调用三次，各次启动新的 Worker。计时从调用 `render` 开始，包含本地加载、布局、栅格化、无损压缩、像素核对和 Worker 结束，排除服务启动、平台上传与显示。

| 样例 | PNG 宽 × 高（像素） | resvg 原图（字节） | 最终 PNG（字节） | 三次耗时（ms） | 全透明像素 | 半透明像素 |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| 单问题 | 1128 × 1968 | 83,286 | 51,079 | 437、418、419 | 1,814,630 | 7,626 |
| 三问题 | 1010 × 4094 | 176,987 | 107,363 | 618、620、649 | 3,368,777 | 16,986 |
| 分支与重试回环 | 1380 × 3492 | 161,886 | 99,551 | 534、514、532 | 4,103,655 | 25,242 |
| 流程、时序和状态合图 | 1305 × 3828 | 194,604 | 120,879 | 594、595、601 | 4,246,639 | 25,590 |
| 八节点长 C++ 名称 | 1500 × 2251 | 174,765 | 108,720 | 402、483、475 | 2,545,582 | 16,817 |
| 状态回环 | 1008 × 1671 | 85,430 | 50,553 | 362、351、377 | 1,269,184 | 10,668 |
| 交错时序 | 1500 × 1282 | 87,570 | 50,490 | 246、237、234 | 1,535,764 | 13,491 |
| 新旧分支对照 | 1119 × 2004 | 93,433 | 57,742 | 408、423、419 | 1,787,902 | 10,314 |

24 次均返回 PNG，组内三次字节一致。人工查看浅色背景的长符号与回环、深色背景的时序与合图后，修正了 C++ 的 `::` 被拆到两行的问题。插件使用随包固定的中文字体，缺字时返回不可用。服务启动后直接调用端口的耗时不能推算队列延迟或平台响应时间。

另在独立 Node 进程载入编译后的插件，连续 10 轮各同时提交 8 次合图请求。每轮两次生成 PNG，六次返回 `busy`，下一轮可以再次使用两个 Worker 名额。每 10 ms 调用 `process.memoryUsage.rss()`，首轮前约 80 MiB，观察到的最高值约 424 MiB，最后一轮结束时约 166 MiB。该值包含进程、原生编解码器和两个 Worker，采样可能遗漏瞬时峰值。Worker 的 V8 堆限制不约束全部原生内存，多副本部署还需按实际并发预留空间。

另外在 Chrome 158 中离线加载 Mermaid 11.17.2，逐项调用 `parse` 和 `render`。八个样例、一个并行时序和 39 个标签边界用例均能解析并生成 SVG。检查 SVG 文本发现时序图会把 `#` 后的标题当成注释，改用全角 `＃` 后核对了完整标题。不同平台内置的 Mermaid 版本可能不同。

在仓库根目录运行下列[插件回归](../../../plugins/output/review-diagram/test/review-diagram.test.ts)和[飞书协议测试](../../../packages/server/test/feishu-diagram-upload.test.ts)。前者核对 RGBA、深浅背景、重绘、时限和取消。后者使用模拟响应核对租户、机器人、multipart 原始字节、签名后整包上限与重启后拒绝重复上传。图示显示效果仍需在已获授权的目标客户端验证。

```bash
node node_modules/vitest/vitest.mjs run plugins/output/review-diagram/test/review-diagram.test.ts packages/review/test/legacy-review-diagram.test.ts packages/server/test/feishu-diagram-upload.test.ts
```
