import { expect, it } from "vitest";

import { retryDetails, retryReplayKeys } from "../src/live-review.js";
import { DASHBOARD_LOCALES } from "../src/locales.js";

const zh = (key: string) => DASHBOARD_LOCALES["zh-CN"][key] ?? key;
const en = (key: string) => DASHBOARD_LOCALES.en[key] ?? key;

it("shows timeouts without an invented HTTP status, limit or charge", () => {
  const event = { reason: "timeout", code: "timeout", costStatus: "pending", waitMs: 250 };
  expect(retryDetails(event, zh)).toMatchObject({ reason: "请求超时", http: undefined, cost: "待对账", wait: "0.25s" });
  expect(retryDetails(event, en)).toMatchObject({ reason: "Request timed out", http: undefined, cost: "Pending reconciliation" });
  expect(retryDetails({ httpStatus: 0 }, en)).toMatchObject({ reason: "—", http: undefined, cost: "—", wait: "—" });
});

it("distinguishes a rejected request from pending charges and keeps the scheduled wait", () => {
  const event = { httpStatus: 429, reason: "concurrency_limit", code: "rate_limited", costStatus: "not_charged",
    retryAfterMs: 1_000, waitMs: 1_500, preRetryChecks: ["authority_and_lease", "retry_only_current_node"] };
  expect(retryDetails(event, zh)).toMatchObject({
    reason: "并发请求已达上限", http: "HTTP 429", cost: "请求被拒绝，未计费", wait: "1.5s",
    checks: ["确认权限和任务租约仍有效", "仅重试当前节点"],
  });
  expect(retryDetails(event, en)).toMatchObject({
    reason: "Concurrency limit reached", cost: "Request rejected, no charge",
    checks: ["Confirm authorization and task lease", "Retry only this node"],
  });
  expect(retryDetails({ reason: "transport_error", httpStatus: 503, costStatus: "pending" }, en))
    .toMatchObject({ reason: "Transport error", http: "HTTP 503", cost: "Pending reconciliation" });
});

it("reads older retry bodies without treating a legacy timeout placeholder as a response", () => {
  expect(retryDetails({ code: "rate_limited", httpStatus: 429, retryAfterMs: 2_000, costStatus: "pending" }, en))
    .toMatchObject({ reason: "Rate limit reached", http: "HTTP 429", wait: "2s", cost: "Pending reconciliation" });
  expect(retryDetails({ code: "timeout", httpStatus: 503 }, zh)).toMatchObject({ reason: "请求超时", http: undefined });
  expect(retryDetails({ reason: "rate_limit" }, zh)).toMatchObject({ reason: "请求频率受限", http: undefined });
});

it("includes retry diagnostics in the replay projection without model inputs", () => {
  expect(retryReplayKeys).toEqual(expect.arrayContaining(["reason", "code", "costStatus", "httpStatus", "waitMs"]));
  expect(retryReplayKeys).not.toContain("messages");
});
