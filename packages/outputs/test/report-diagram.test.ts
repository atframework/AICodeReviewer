import { createHash } from "node:crypto";
import type { RemotePublicationOperation } from "@aicr/core";
import { expect, it, vi } from "vitest";
import {
  createFeishuAppDispatcher, createFeishuBotDispatcher, createWeComAppDispatcher, createWeComBotDispatcher,
  FeishuAppClient, WeComAppClient, PublicationJournal, validateRemotePublicationOperations, type FetchLike, type ReviewProblem,
} from "../src/index.js";
import { degradeMermaidBlocksToText } from "../src/im-markdown.js";
import { reportDiagram } from "../src/report-diagram.js";

const problem: ReviewProblem = { file: "a.ts", line: 1, severity: "high", category: "bug", message: "Unsafe", fingerprint: "p1" };
const summary = "评审链路\n```mermaid\nflowchart TD\nA[Git push / P4 提交] --> B[检查仓库授权]\nB --> C[主评审]\nB --> D[专项 Agent]\nC --> E[生成 Review 详情]\nD -->|执行回执| E\nE --> F[飞书卡片]\nE --> G[企业微信图片]\n```\n检查交付结果。";
const detailLink = { label: "GitHub", url: "https://github.com/example/demo/issues/1" };
const response = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
const token = { code: 0, tenant_access_token: "test-tenant-token", expire: 7200 };
function fixture() {
  let saved: readonly RemotePublicationOperation[] = [];
  return {
    run: <T>(send: () => Promise<T>) => new PublicationJournal({ batchId: "test", operations: saved,
      save: async ops => { saved = structuredClone(ops); } }).run("out", "summary:0", send),
    saved: () => saved,
  };
}
function checkPng(bytes: Buffer) {
  expect(bytes.subarray(1, 4).toString()).toBe("PNG");
  expect(bytes.readUInt32BE(16)).toBe(1500);
  expect(bytes.readUInt32BE(20)).toBeGreaterThan(1200);
  expect(bytes.length).toBeLessThan(1_800_000);
}

it("uploads one offline PNG and recovers the identical Feishu card with its image, mention, link and action", async () => {
  const fixtureState = fixture();
  const posts: string[] = [];
  const fetch = vi.fn<FetchLike>(async (url, init) => {
    if (url.includes("/auth/")) return response(token);
    if (url.endsWith("/im/v1/images")) {
      expect(init?.headers?.Authorization).toBe("Bearer test-tenant-token");
      const form = init!.body as unknown as FormData;
      expect(form.get("image_type")).toBe("message");
      checkPng(Buffer.from(await (form.get("image") as Blob).arrayBuffer()));
      return response({ code: 0, data: { image_key: "img_v3_sample" } });
    }
    posts.push(init!.body!);
    return response({ code: 0, data: { message_id: "sample" } });
  });
  const client = new FeishuAppClient({ appId: "appId", appSecret: "secret", fetch });
  const send = () => createFeishuAppDispatcher({ client, receiveId: "chat" }).publishAggregatedProblems(
    [problem], summary, '<at id="ou_a"></at>', { detailLink, issueLinkCard: "full" }, "action");
  expect(await fixtureState.run(send)).toMatchObject({ status: "published", diagram: "embedded" });
  expect(await fixtureState.run(send)).toMatchObject({ diagram: "embedded" });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(posts).toHaveLength(1);
  const card = JSON.parse(JSON.parse(posts[0]!).content);
  expect(card.schema).toBe("2.0");
  expect(card.body.elements).toMatchObject([
    { tag: "markdown", content: expect.stringContaining("评审链路") },
    { tag: "img", img_key: "img_v3_sample", preview: true, scale_type: "fit_horizontal" },
    { tag: "markdown", content: expect.stringContaining(detailLink.url) },
    { tag: "markdown", content: expect.stringContaining("ou_a") }, { tag: "action" },
  ]);
  expect(posts[0]).not.toContain("mermaid");
  expect(validateRemotePublicationOperations(fixtureState.saved())).toBe(true);
  expect(JSON.stringify(fixtureState.saved())).not.toContain("test-tenant-token");
  expect(fixtureState.saved().map(item => item.status)).toEqual(["confirmed", "confirmed"]);
});

it("preserves the WeCom bot mention, adjacent original and separate mobile reminder exactly once", async () => {
  const state = fixture();
  const posts: string[] = [];
  const bot = createWeComBotDispatcher({ webhookUrl: "https://example.invalid/bot", mentionedMobileList: ["123"],
    fetch: async (_, init) => { posts.push(init!.body!); return response({ errcode: 0 }); } });
  const send = () => bot.publishAggregatedProblems([problem], summary, "<@author>");
  expect(await state.run(send)).toMatchObject({ diagram: "separate" });
  await state.run(send);
  expect(posts.map(body => JSON.parse(body).msgtype)).toEqual(["markdown", "image", "text"]);
  expect(posts[0]).toContain("<@author>");
  expect(posts[0]).not.toContain("mermaid");
  const image = JSON.parse(posts[1]!).image;
  const png = Buffer.from(image.base64, "base64");
  checkPng(png);
  expect(createHash("md5").update(png).digest("hex")).toBe(image.md5);
  expect(posts[2]).toContain("123");
  expect(JSON.stringify(state.saved())).not.toContain("base64");
});

it.each(["rejected", "unknown"] as const)("handles a %s WeCom image without repeating any message", async outcome => {
  const state = fixture();
  const messages: string[] = [];
  const bot = createWeComBotDispatcher({ webhookUrl: "https://example.invalid/bot", mentionedMobileList: ["123"],
    fetch: async (_, init) => {
      const body = JSON.parse(init!.body!);
      messages.push(body.msgtype);
      if (body.msgtype === "image") {
        if (outcome === "unknown") throw new Error("socket closed");
        return response({ errcode: 40003 });
      }
      if (messages.length === 3) expect(body.markdown.content).toContain("执行回执");
      return response({ errcode: 0 });
    } });
  const send = () => bot.publishAggregatedProblems([problem], summary, "<@author>");
  if (outcome === "unknown") {
    await expect(state.run(send)).rejects.toThrow("socket closed");
    await expect(state.run(send)).rejects.toThrow();
    expect(messages).toEqual(["markdown", "image"]);
  } else {
    expect(await state.run(send)).toMatchObject({ diagram: "image_rejected" });
    await state.run(send);
    expect(messages).toEqual(["markdown", "image", "markdown", "text"]);
    expect(state.saved().map(op => op.status)).toEqual(["confirmed", "rejected", "confirmed", "confirmed"]);
  }
});

it.each(["appchat", "recipients"] as const)("sends WeCom %s by temporary media ID", async kind => {
  const messages: string[] = [];
  const client = new WeComAppClient({ corpId: "tenant", appSecret: "secret", agentId: 7,
    fetch: async (url, init) => {
      if (url.includes("gettoken")) return response({ access_token: "access", expires_in: 7200, errcode: 0 });
      if (url.includes("media/upload")) {
        const form = init!.body as unknown as FormData;
        checkPng(Buffer.from(await (form.get("media") as Blob).arrayBuffer()));
        return response({ media_id: "sample_media", type: "image" });
      }
      messages.push(init!.body!);
      return response({ errcode: 0 });
    } });
  const dispatcher = createWeComAppDispatcher({ client, target: kind === "appchat" ? { kind, chatId: "chat" } : { kind, users: ["user"] },
    identityPrefix: "test:tenant" });
  const state = fixture();
  const send = () => dispatcher.publishAggregatedProblems([problem], summary, "@author");
  expect(await state.run(send)).toMatchObject({ diagram: "separate" });
  await state.run(send);
  expect(messages).toHaveLength(2);
  expect(JSON.parse(messages[1]!)).toMatchObject({ msgtype: "image", image: { media_id: "sample_media" } });
});

it("never blindly repeats a lost image upload or posts a replacement", async () => {
  const state = fixture();
  const fetch = vi.fn<FetchLike>(async url => {
    if (url.includes("/auth/")) return response(token);
    throw new Error("ambiguous");
  });
  const client = new FeishuAppClient({ appId: "app", appSecret: "secret", fetch });
  const send = () => createFeishuAppDispatcher({ client, receiveId: "chat" }).publishAggregatedProblems([problem], summary);
  await expect(state.run(send)).rejects.toThrow("image_upload_unknown");
  await expect(state.run(send)).rejects.toThrow("image_upload_unknown");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps compact projections image-free and handles explicit upload denial without losing the diagram", async () => {
  const uploadImage = vi.fn(async () => undefined);
  const posts: string[] = [];
  const bot = createFeishuBotDispatcher({ webhookUrl: "https://example.invalid/webhook", imageClient: { uploadImage },
    fetch: async (_, init) => { posts.push(init!.body!); return response({ code: 0 }); } });
  for (const issueLinkCard of ["brief", "titles", "full"] as const) {
    const result = await bot.publishAggregatedProblems([problem], summary, undefined, { detailLink, issueLinkCard });
    expect(result.diagram).toBe(issueLinkCard === "full" ? "upload_rejected" : "linked_brief");
  }
  expect(uploadImage).toHaveBeenCalledOnce();
  expect(posts[2]).toContain("执行回执");
  expect(posts[2]).not.toContain("mermaid");
  expect((await bot.publishAggregatedProblems([], summary)).diagram).toBeUndefined();
  expect(uploadImage).toHaveBeenCalledOnce();
  expect((await reportDiagram(summary.replace("检查仓库授权", '<img src="https://example.invalid">'), 1))?.png).toBeUndefined();
  expect((await reportDiagram(summary.replace("检查仓库授权", "X".repeat(4000)), 1))?.png).toBeUndefined();
});

it("promotes isolated text flows to an image in place without interpreting source examples or prose", async () => {
  const posts: string[] = [];
  const uploadImage = vi.fn(async () => "img_v3_example");
  const bot = createFeishuBotDispatcher({ webhookUrl: "https://example.invalid/webhook", imageClient: { uploadImage },
    fetch: async (_, init) => { posts.push(init!.body!); return response({ code: 0 }); } });
  for (const chain of ["入口 -> 服务 -> 存储", "```text\nRead data -> Check output\n```"]) {
    const result = await bot.publishAggregatedProblems([problem], "Start\n\n" + chain + "\n\nEnd");
    expect(result.diagram).toBe("ascii_embedded");
    expect(JSON.parse(posts.at(-1)!).card.body.elements).toMatchObject([
      { tag: "markdown", content: expect.stringContaining("Start") },
      { tag: "img", preview: true }, { tag: "markdown", content: expect.stringContaining("End") },
    ]);
    expect(posts.at(-1)).not.toContain("->");
  }
  for (const text of ["```cpp\na -> b -> c\n```", "See this: A -> B -> C here", "foo->bar()", "    a -> b", "A -> B -> https://example.invalid"]) {
    expect(await reportDiagram(text, 1)).toMatchObject({ summary: text, outcome: "missing_source" });
  }
  expect(await reportDiagram(summary, 1, undefined, false)).toMatchObject({ outcome: "text_only" });
  expect(await reportDiagram(summary.replace("flowchart TD", "sequenceDiagram"), 1)).toMatchObject({ outcome: "unsupported_source" });
  expect(await reportDiagram(summary.replace("B --> D", "B --> H\nB --> D"), 1)).toMatchObject({ outcome: "unsupported_layout" });
  expect(uploadImage).toHaveBeenCalledTimes(2);
});

const longChain = [
  "```mermaid",
  "flowchart TD",
  "A[\"ReviewController::Load\"] --> B[\"DataFlowCoordinator::CollectPendingOperations1\"]",
  "B --> C[\"ReadSnapshotAndValidatePendingChanges\"]",
  "B --> D[\"Controller::NextStage -> Store::Resolve\"]",
  "D --> E[\"UpdateAndRecheckActiveSubscriptionId\"]",
  "E --> F[\"WriteBackPendingRecordsOnTheMainThreadNow\"]",
  "E --> G[\"PrepareAndCommitAllPendingUpdatesInCurrentTransaction\"]",
  "D --> H[\"CheckTheFinalResultBeforePublishingToClient\"]",
  "```",
].join("\n");

it("renders an eight-node C++ review with long qualified names, preserving the image position in both IM adapters", async () => {
  const posts: string[] = [];
  const uploadImage = vi.fn(async (png: Buffer) => { checkPng(png); return "img_v3_test"; });
  const fetch: FetchLike = async (_, init) => { posts.push(init!.body!); return response({ code: 0, errcode: 0 }); };
  const text = "Before\n" + longChain + "\nAfter";
  const webhookUrl = "https://example.invalid/bot";
  const bot = createFeishuBotDispatcher({ webhookUrl, imageClient: { uploadImage }, fetch });
  expect(await bot.publishAggregatedProblems([problem], text)).toMatchObject({ diagram: "embedded" });
  expect(JSON.parse(posts[0]!).card.body.elements).toMatchObject([
    { tag: "markdown", content: expect.stringContaining("Before") }, { tag: "img", preview: true },
    { tag: "markdown", content: expect.stringContaining("After") },
  ]);
  const wecom = createWeComBotDispatcher({ webhookUrl, fetch });
  expect(await wecom.publishAggregatedProblems([problem], text)).toMatchObject({ diagram: "separate" });
  const png = Buffer.from(JSON.parse(posts[2]!).image.base64, "base64");
  expect(png.equals(uploadImage.mock.calls[0]![0])).toBe(true);
  const fallback = await reportDiagram(text, 1, undefined, false);
  expect(fallback?.summary).toContain("Controller::NextStage -> Store::Resolve");
  expect(fallback?.summary).toContain("PrepareAndCommitAllPendingUpdatesInCurrentTransaction");
});

const mermaid = (edges: string) => "Before\n```mermaid\nflowchart TD\n" + edges + "\n```\nAfter";

const impact = [
  'A["服务 LoadData"] --> B["Loader::Read"]',
  'B --> C["Manager::CurrentConfig"]',
  'C --> D[("Table.get_by_id")]',
  'D --> E["Item.Id"]',
  'C -.->|"可空"| F["空指针崩溃"]',
  'D -- "缺行" --> G["记录丢失"]',
].join("\n");
const compactImpact = [
  "服务 LoadData -> Loader::Read",
  "Loader::Read -> Manager::CurrentConfig",
  "Manager::CurrentConfig -> Table.get_by_id",
  "Table.get_by_id -> Item.Id",
  'Manager::CurrentConfig --["可空"]--> 空指针崩溃',
  'Table.get_by_id --["缺行"]--> 记录丢失',
].join("\n");

it("keeps both labelled failure branches when the IM text converter understands more than simple arrows", async () => {
  expect(degradeMermaidBlocksToText(mermaid(impact))).toContain(compactImpact);
  const branches = [
    "Manager::CurrentConfig -> (可空) 空指针崩溃",
    "Table.get_by_id -> (缺行) 记录丢失",
  ];
  const plain = impact.replace("-.->", "-->").replace('[("Table.get_by_id")]', '["Table.get_by_id"]');
  for (const edges of [impact, plain, impact.replace('-.->|"可空"|', '-. "可空" .->').replace('D -- "缺行" -->', "D ==>|'缺行'|")]) {
    const result = await reportDiagram(mermaid(edges), 2);
    checkPng(result!.png!);
    expect(result?.ascii?.split("\n")).toEqual([...compactImpact.split("\n").slice(0, 4), ...branches]);
    expect(result?.summary).toBe("Before\n\nAfter");
    expect(result?.fallback).toContain(branches.join("\n"));
  }
});

it("embeds a branched impact graph or an isolated compact projection at the original Feishu position", async () => {
  const posts: string[] = [];
  const uploadImage = vi.fn(async (png: Buffer) => { checkPng(png); return "img_v3_impact"; });
  const bot = createFeishuBotDispatcher({ webhookUrl: "https://example.invalid/webhook", imageClient: { uploadImage },
    fetch: async (_, init) => { posts.push(init!.body!); return response({ code: 0 }); } });
  for (const text of [mermaid(impact), "Before\n\n" + compactImpact + "\n\nAfter", "Before\n```text\n" + compactImpact + "\n```\nAfter"]) {
    const result = await bot.publishAggregatedProblems([problem], text);
    expect(result.diagram).toBe(text.includes("mermaid") ? "embedded" : "ascii_embedded");
    expect(JSON.parse(posts.at(-1)!).card.body.elements).toMatchObject([
      { tag: "markdown", content: expect.stringContaining("Before") },
      { tag: "img", img_key: "img_v3_impact", preview: true },
      { tag: "markdown", content: expect.stringContaining("After") },
    ]);
    expect(posts.at(-1)).not.toContain("Loader::Read");
  }
  expect(uploadImage).toHaveBeenCalledTimes(3);
  const solid = await reportDiagram(mermaid(impact.replace("-.->", "-->")), 2);
  expect(uploadImage.mock.calls[1]![0].equals(solid!.png!)).toBe(true);
  expect(uploadImage.mock.calls[2]![0].equals(solid!.png!)).toBe(true);
  expect((await reportDiagram(compactImpact, 1, undefined, false))?.summary).toBe(compactImpact);
});

it("rejects ambiguous lists, unsafe labels and statements outside the offline grammar", async () => {
  for (const text of ["A -> B\nC -> D", "A -> B\nB -> A longer paragraph", "A -> B\nB -> https://example.invalid",
    "A -> B\nB --[<script>]--> C", "```cpp\n" + compactImpact + "\n```"]) {
    expect(await reportDiagram(text, 1)).toMatchObject({ summary: text, outcome: "missing_source" });
  }
  for (const extra of ["click A callback", "%%{init: {}}%%", "A <-->|label| B", "A --- B", "style A fill:url(invalid)"]) {
    expect(await reportDiagram(mermaid(impact + "\n" + extra), 1)).toMatchObject({ outcome: "unsupported_source" });
  }
  for (const label of ["https://example.invalid", "<script>", "@all", "a%20b", "1234567890123"]) {
    const result = await reportDiagram(mermaid(impact.replace("可空", label)), 1);
    expect(result?.png).toBeUndefined();
    expect(result?.summary).not.toContain(label);
  }
});

it("keeps code punctuation inside labels as text and normalizes common Mermaid line breaks and edge forms", async () => {
  const graph = await reportDiagram(mermaid('A ["Object->Call(Arg& value)<br/>items[i]"] -- 查询 --> B{"OK?"}\nB -->|a & b| C[完成]'), 1);
  expect(graph?.png?.readUInt32BE(16)).toBe(1500);
  expect(graph?.ascii).toContain("Object->Call(Arg& value) items[i] -> (查询) OK?");
  expect(graph?.ascii).toContain("OK? -> (a & b) 完成");
});

it("distinguishes size, syntax and label limits while retaining safe relationships", async () => {
  const atLimit = 'A["' + "x".repeat(96) + '"] -->|123456789012| B[Store]';
  expect((await reportDiagram(mermaid(atLimit), 1))?.png).toBeDefined();
  for (const input of [atLimit.replace("xx", "xxx"), atLimit.replace("12|", "123|")]) {
    const result = await reportDiagram(mermaid(input), 1);
    expect(result).toMatchObject({ outcome: "label_too_long", summary: expect.stringContaining("Store") });
    expect(result?.png).toBeUndefined();
  }
  for (const label of ["<script>bad</script>", "https://example.invalid/img", "bad@mention", "bad%style", "[link](bad:target)"]) {
    const result = await reportDiagram(mermaid('A["' + label + '"] --> B[Store]'), 1);
    expect(result).toMatchObject({ outcome: "unsupported_label", summary: "Before\nA -> Store\nAfter" });
    expect(result?.png).toBeUndefined();
  }
  const large = 'A["obj->read"] --> B --> C --> D --> E --> F --> G --> H --> I --> J --> K';
  expect(await reportDiagram(mermaid(large), 1)).toMatchObject({ outcome: "graph_limit", summary: expect.stringContaining("obj->read") });
  expect(await reportDiagram(mermaid("X".repeat(3073)), 1)).toMatchObject({ outcome: "graph_limit", summary: "Before\n\nAfter" });
  const other = await reportDiagram(mermaid('A["obj->load"] -.-> B[Store]'), 1);
  expect(other?.png).toBeDefined();
  expect(other?.fallback).toContain("obj->load -> Store");
});
