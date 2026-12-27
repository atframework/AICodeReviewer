import type { DiagramPanel, DiagramRequest } from "@aicr/plugin-sdk/contracts/diagram";

export function request(panels: DiagramPanel[], format: DiagramRequest["format"] = "png"): DiagramRequest {
  return {
    panels, format, locale: "zh-CN", incomplete: false, totalFindings: Math.max(...panels.map((panel) => panel.number)),
    limits: { maxWidth: 1500, maxHeight: 4096, maxBytes: 1_800_000, timeoutMs: 8000 },
  };
}

function flow(number: number, title: string, names: string[], links: [number, number][], risk: string): DiagramPanel {
  return {
    number, findingId: "finding-" + number, title, severity: number === 1 ? "high" : "medium", kind: "flow", risk,
    nodes: names.map((label, i) => ({
      id: "n" + i, label, kind: i === 0 ? "entry" : i === names.length - 1 ? "data" : "function",
    })),
    edges: links.map(([a, b], i) => ({
      id: "e" + i, from: "n" + a, to: "n" + b, version: "head", kind: b === names.length - 1 ? "write" : "call", label: "",
    })),
  };
}

// Three synthetic shapes from docs/design/plugin-platform/review-diagram-research.md.
export const single = flow(1, "超时重试可能重复扣款", ["onTimeout()", "retry(orderId)", "charge()", "charges.order_id"],
  [[0, 1], [1, 2], [2, 3]], "n1");
export const multiple = [single,
  flow(2, "退款后仍读到旧状态", ["readOrder()", "getCached()", "cache.status"], [[0, 1], [1, 2]], "e1"),
  flow(3, "旧任务覆盖新报告", ["dispatch()", "saveResult()", "report.version"], [[0, 1], [1, 2]], "e1"),
];
export const branch = flow(1, "分支重试和状态写回",
  ["用户请求", "loadOrder()", "check()", "reserve()", "retry()", "rollback()", "commit()", "state", "notify()", "log()"],
  [[0, 1], [1, 2], [2, 3], [3, 4], [4, 2], [3, 5], [3, 6], [5, 7], [6, 7], [7, 8], [7, 9], [4, 9]], "e4");

export const qualified = flow(1, "检测旧缓存", [
  "ReviewController::Load", "DataFlowCoordinator::CollectPendingOperations1", "ReadSnapshotAndValidatePendingChanges",
  "Controller::NextStage -> Store::Resolve", "UpdateAndRecheckActiveSubscriptionId",
  "WriteBackPendingRecordsOnTheMainThreadNow", "PrepareAndCommitAllPendingUpdatesInCurrentTransaction",
  "CheckTheFinalResultBeforePublishingToClient",
], [[0, 1], [1, 2], [1, 3], [3, 4], [4, 5], [4, 6], [3, 7]], "n6");

export const comparison: DiagramPanel = {
  ...flow(1, "重试绕过检查", ["Client::Run", "检查订单", "worker->Flush()", "charges.order_id"],
    [[0, 1], [1, 2], [0, 2], [2, 3]], "e2"),
  edges: [
    { id: "e0", from: "n0", to: "n1", kind: "call", version: "base", label: "检查" },
    { id: "e1", from: "n1", to: "n2", kind: "branch", version: "base", label: '"未扣款"' },
    { id: "e2", from: "n0", to: "n2", kind: "branch", version: "head", label: "直接提交" },
    { id: "e3", from: "n2", to: "n3", kind: "write", version: "shared", label: "写入" },
  ],
};
export const sequence: DiagramPanel = {
  number: 2, findingId: "finding-2", severity: "high", title: "并发覆盖", kind: "sequence", risk: "e3",
  nodes: ["请求甲", "请求乙", "存储"].map((label, i) => ({ id: "n" + i, kind: "participant", label })),
  edges: [
    { id: "e0", from: "n0", to: "n2", kind: "message", label: "查询", version: "head", step: 1 },
    { id: "e1", from: "n1", to: "n2", kind: "message", label: "读取旧值", version: "head", step: 2 },
    { id: "e3", from: "n1", to: "n2", kind: "message", label: "覆盖新值", version: "head", step: 4 },
    { id: "e2", from: "n0", to: "n2", kind: "message", label: "写入新值", version: "head", step: 3 },
  ],
};
export const state: DiagramPanel = {
  number: 3, findingId: "finding-3", severity: "medium", title: "迟到的回调", kind: "state", risk: "e1", constraint: "取消后不能付款",
  nodes: ["待支付", "已取消", "已支付"].map((label, i) => ({ id: "n" + i, kind: "state", label })),
  edges: [
    { id: "e0", from: "n0", to: "n1", kind: "transition", label: "取消订单", version: "head" },
    { id: "e1", from: "n1", to: "n2", kind: "transition", label: "迟到回调", version: "head" },
    { id: "e2", from: "n2", to: "n0", kind: "transition", label: "重置", version: "head" },
  ],
};
export const mixed = [comparison, sequence, state];
