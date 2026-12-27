import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { beforeAll, describe, expect, it, vi } from "vitest";

import { Port } from "@aicr/plugin-sdk";
import type { DiagramPanel, DiagramRequest } from "@aicr/plugin-sdk/contracts/diagram";
import { createTestCall, TestHost } from "@aicr/plugin-sdk/testing";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import sharp from "sharp";

import plugin, { reportDiagram } from "../src/index.js";
import { presentation } from "../src/presentation.js";
import { compressPng, layoutDiagram } from "../src/worker.js";
import { branch, comparison, mixed, multiple, qualified, request, sequence, single, state } from "./samples.js";

const require = createRequire(import.meta.url);
const render = (input: DiagramRequest) => reportDiagram.render(input, createTestCall());

async function text(input: DiagramRequest) {
  const result = await render(input);
  if (!("text" in result)) throw new Error("Expected text, received " + result.format);
  return result.text;
}

it("registers only a local diagram renderer with no permission or hook dependencies", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../aicr.plugin.json", import.meta.url), "utf8"));
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(pkg.files).toEqual(expect.arrayContaining(["dist", "aicr.plugin.json"]));
  expect(pkg.exports["."]).toEqual({ default: manifest.entry, types: pkg.types });
  expect(manifest.permissions).toEqual([]);
  expect(manifest.provides).toEqual([{ port: Port.ReportDiagram, id: "review-diagram", version: 1 }]);
  expect(manifest.hooks ?? []).toEqual([]);
  const host = new TestHost();
  const handle = await host.mount({ plugin, manifest, config: {}, authorizedPermissions: [] });
  const renderer = host.resolve(Port.ReportDiagram, "review-diagram");
  expect(await renderer.render(request([single], "ascii"), createTestCall())).toMatchObject({ format: "ascii" });
  await handle.dispose();
});

it("keeps quoted branches, C++ symbols, databases and versions within one isolated chart", async () => {
  const native = await text({ ...request(mixed, "mermaid"), totalFindings: 5, incomplete: true });
  expect(native.match(/```/gu)).toHaveLength(2);
  expect(native.match(/flowchart TD/gu)).toHaveLength(1);
  expect(native).toContain("覆盖不完整 · 图示 3/5 个问题");
  expect(native).toContain('P0N0["Client::Run"]');
  expect(native).toContain('P0N2["worker->Flush()"]');
  expect(native).toContain('P0N3[("charges.order_id")]');
  expect(native).toContain('-.->|"旧 ＂未扣款＂"|');
  expect(native).toContain('==>|"新 风险 直接提交"|');
  expect(native.match(/共同 写入/gu)).toHaveLength(1);
  expect(native).toContain("#2 高风险 · 可能时序");
  expect(native).toContain("#3 中风险 · 状态");
  const arrows = native.split("\n").filter((line) => /^\s*P\d+N\d+ /u.test(line));
  expect(arrows).toHaveLength(mixed.reduce((sum, panel) => sum + panel.edges.length, 0));
  for (const line of arrows) {
    const [from, to] = line.match(/P\d+(?=N)/gu)!;
    expect(to).toBe(from);
  }
  const plain = await text(request([comparison], "ascii"));
  expect(plain).toContain('旧 检查订单 ..["未扣款"]..> worker->Flush()');
  expect(plain).toContain("新 Client::Run --[风险 直接提交]--> worker->Flush()");
  expect(plain).not.toContain("```");
  expect(await text(request([single], "ascii"))).not.toContain("新 ");
});

it("compacts a linear ASCII path without merging branches or serializing equal steps", async () => {
  const lines = (await text(request([single], "ascii"))).split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe("onTimeout() --[调用]--> [风险] retry(orderId) --[调用]--> charge() --[写入]--> charges.order_id");
  expect((await text(request([branch], "ascii"))).split("\n")).toHaveLength(branch.edges.length + 1);
  const events: DiagramPanel = {
    ...sequence, edges: sequence.edges.map((edge) => edge.step === 2 ? { ...edge, step: 1 } : edge),
  };
  const native = await text(request([events], "mermaid"));
  expect(native).toMatch(/par 请求甲[\s\S]+1 并行 查询[\s\S]+and 请求乙[\s\S]+1 并行 读取旧值\n {2}end/u);
  expect(native).toContain("2 写入新值");
  const unordered = { ...events, edges: events.edges.map(({ step: _step, ...edge }) => edge) };
  expect(await render(request([unordered], "mermaid"))).toEqual({ format: "none", reason: "invalid" });
  expect(await render(request([{ ...single, kind: "state" }]))).toEqual({ format: "none", reason: "invalid" });
});

it("keeps event order, parallel branches and resets the step numbers on a change of version", async () => {
  const timeline = await text(request([sequence], "mermaid"));
  expect(timeline).toContain("sequenceDiagram");
  expect(timeline).toContain("＃2 高风险 · 可能时序 · 并发覆盖");
  expect(timeline).not.toContain("#");
  expect(timeline).toMatch(/3 写入新值[\s\S]+4 风险 覆盖新值/u);
  const events: DiagramPanel = {
    ...sequence, edges: sequence.edges.map((edge) => edge.step! <= 2
      ? { ...edge, version: "base", parallel: "group" } : edge),
  };
  const native = await text({ ...request([events], "mermaid"), locale: "en" });
  expect(native).toContain("Possible sequence");
  expect(native).toContain("par 请求甲");
  expect(native).toContain("and 请求乙");
  expect(native).toContain("1 Parallel 查询");
  expect(native).toContain("1 Parallel 读取旧值");
  expect(native).toContain("New\n  P0N0->>P0N2: 1 写入新值");
  const transition = await text(request([state], "mermaid"));
  expect(transition).toContain("stateDiagram-v2");
  expect(transition).toContain('state "已支付" as P0N2');
  expect(transition).toContain("P0N1 --> P0N2: 风险 迟到回调");
  expect(transition).toContain("约束 取消后不能付款");
});

it.each(["mermaid", "ascii"] as const)("measures complete %s artifacts in UTF-8 without clipping the final edge", async (format) => {
  const input = request([{ ...comparison, title: "重试 💳" }], format);
  const value = await text(input);
  for (const delta of [-1, 0, 1]) {
    const result = await render({ ...input, limits: { ...input.limits, maxBytes: Buffer.byteLength(value) + delta } });
    expect(result).toEqual(delta < 0 ? { format: "none", reason: "too_large" } : { format, text: value });
  }
});

it("rejects untrusted markup, missing endpoints and risk IDs before allocating a worker", async () => {
  for (const title of ["<svg/>", "javascript:evil", "click n1", "style n1", "%%{init}%%", "```", "a\\nb", "a\nb",
    "![img](x)", "https://invalid.test", "#60;svg#62;", "a\u202eb", "x".repeat(97), "A --> B", "a[Risk]", "tel:123"]) {
    for (const format of ["ascii", "mermaid", "png"] as const) {
      expect(await render(request([{ ...single, title }], format))).toEqual({ format: "none", reason: "invalid" });
    }
  }
  for (const panel of [{ ...single, risk: "missing" }, { ...single, nodes: single.nodes.slice(0, 3) },
    { ...single, nodes: [...single.nodes, single.nodes[0]!] }]) {
    expect(await render(request([panel]))).toEqual({ format: "none", reason: "invalid" });
  }
  expect(await render(request([branch, sequence]))).toEqual({ format: "none", reason: "too_large" });
});

it("rebuilds IDs, discards unrecognized input fields and counts all panels against the same limits", async () => {
  const id = "node; click private-handler";
  const nodes = single.nodes.map((node, i) => i ? node : { ...node, id, source: "PRIVATE_SOURCE" });
  const edges = single.edges.map((edge, i) => i ? edge : { ...edge, from: id, style: "PRIVATE_STYLE" });
  const input = request([{ ...single, nodes, edges, findingId: "PRIVATE_FINDING" }], "mermaid");
  expect(JSON.stringify(presentation(input))).not.toMatch(/PRIVATE_|private-handler/u);
  expect(await text(input)).toContain("P0N0 -->");
  expect(await render({ ...input, reportAnchor: "<script>" })).toMatchObject({ format: "none" });
  const extended = [...branch.edges];
  for (let i = 12; i < 15; i++) extended.push({ ...branch.edges[0]!, id: "edge" + i, label: "a".repeat(12) });
  const max = { ...branch, edges: extended.slice(0, 14), title: "长".repeat(96) };
  expect(await render(request([max], "mermaid"))).toMatchObject({ format: "mermaid" });
  expect(await render(request([{ ...max, edges: extended }], "ascii"))).toEqual({ format: "none", reason: "too_large" });
  expect(await render(request([{ ...max, edges: [{ ...extended[0]!, label: "a".repeat(13) }] }], "ascii")))
    .toEqual({ format: "none", reason: "invalid" });
});

describe("offline rendering", () => {
  const font = readFileSync(require.resolve("@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf"));
  beforeAll(async () => initWasm(readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm"))));

  it.each([
    { name: "single", panels: [single] }, { name: "three findings", panels: multiple },
    { name: "retry loop", panels: [branch] }, { name: "long C++ names", panels: [qualified] },
    { name: "flow, sequence and state", panels: mixed },
  ])("preserves transparent RGBA and the full diagram for $name", async ({ panels }) => {
    const input = { ...request(panels), reportAnchor: "AICR-abcdef123456" };
    const view = presentation(input);
    const layout = await layoutDiagram(view, font);
    expect(layout).toEqual(await layoutDiagram(view, font));
    expect(layout!.svg).toContain(input.reportAnchor);
    expect(layout!.svg).toContain("[风险]");
    if (panels === mixed) {
      expect(layout!.svg).toContain("worker-&gt;Flush()");
      expect(layout!.svg).toContain("取消后不能付款");
      expect(layout!.svg.indexOf("3 写入新值")).toBeLessThan(layout!.svg.indexOf("4 [风险] 覆盖新值"));
    }
    const result = await render(input);
    if (result.format !== "png") throw new Error("PNG unavailable " + JSON.stringify(result));
    const renderer = new Resvg(layout!.svg, {
      font: { fontBuffers: [font], defaultFontFamily: "Noto Sans SC" }, fitTo: { mode: "width", value: result.width },
    });
    const image = renderer.render();
    const original = Buffer.from(image.asPng());
    image.free();
    renderer.free();
    expect(result.originalBytes).toBe(original.length);
    expect(result.png.byteLength).toBeLessThan(original.length);
    const rgba = await sharp(result.png).raw().toBuffer({ resolveWithObject: true });
    expect(rgba.info).toMatchObject({ width: result.width, height: result.height, channels: 4 });
    expect(rgba.data.equals(await sharp(original).raw().toBuffer())).toBe(true);
    expect(rgba.data[3]).toBe(0);
    expect(rgba.data.some((value, i) => i % 4 === 3 && value > 0 && value < 255)).toBe(true);
    for (const background of ["#101a26", "#ffffff"]) {
      const pixels = await sharp(result.png).flatten({ background }).raw().toBuffer();
      expect(pixels.subarray(0, 3).toString("hex")).toBe(background.slice(1));
    }
  });

  it("redraws once at 1200px and respects byte and canvas limits", async () => {
    const input = request([qualified]);
    const result = await render(input);
    if (result.format !== "png") throw new Error("Missing PNG");
    expect(result.width).toBe(1500);
    const limits = { ...input.limits, maxBytes: result.png.byteLength - 1 };
    const smaller = await render({ ...input, limits });
    expect(smaller).toMatchObject({ format: "png", width: 1200 });
    for (const reduced of [{ maxBytes: 10 }, { maxWidth: 64 }, { maxHeight: 64 }]) {
      expect(await render({ ...input, limits: { ...limits, ...reduced } })).toEqual({ format: "none", reason: "too_large" });
    }
  });

  it("keeps the unmodified source PNG if the native encoder is unavailable", async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: "#00000000" } }).png().toBuffer();
    vi.doMock("sharp", () => { throw new Error("No local encoder"); });
    try {
      expect(await compressPng(png)).toBe(png);
    } finally {
      vi.doUnmock("sharp");
    }
  });

  it("cancels both outstanding workers, releases their slots and refuses to render missing glyphs", async () => {
    const input = request([single]);
    expect(await reportDiagram.render(input, createTestCall({ deadlineMs: Date.now() - 1 })))
      .toEqual({ format: "none", reason: "timeout" });
    const controller = new AbortController();
    const pending = [0, 1].map(() => reportDiagram.render(input, createTestCall({ signal: controller.signal })));
    const burst = await Promise.all(Array.from({ length: 8 }, () => render(input)));
    expect(burst.every((a) => a.format === "none" && a.reason === "busy")).toBe(true);
    expect(await render({ ...input, limits: { ...input.limits, maxBytes: 0 } })).toMatchObject({ reason: "too_large" });
    expect(await render({ ...input, format: "ascii" })).toMatchObject({ format: "ascii" });
    controller.abort();
    for (const request of pending) expect(await request).toEqual({ format: "none", reason: "timeout" });
    expect(await render({ ...input, limits: { ...input.limits, timeoutMs: 1 } })).toEqual({ format: "none", reason: "timeout" });
    expect(await render(request([{ ...single, title: "缺少字形 \u{1faf6}" }]))).toEqual({ format: "none", reason: "unavailable" });
    expect(await render(input)).toMatchObject({ format: "png" });
  });
});
