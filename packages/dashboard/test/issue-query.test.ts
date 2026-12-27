import { expect, it } from "vitest";

import { issueQuery, issueReason } from "../src/analytics-panels.js";
import { DASHBOARD_LOCALES } from "../src/locales.js";

it.each(["open", "observing", "resolved", "withdrawn", "closed", "all"] as const)(
  "keeps the analytics scope, time range and %s filter while paging through cards", (status) => {
    const window = { from: 0, to: 1_800_000_000_000 };
    const workspace = status === "all" ? "all" : "demo & docs";
    const first = issueQuery(workspace, window, status);
    const next = issueQuery(workspace, window, status, "0123:ab");
    expect(Object.fromEntries(first)).toEqual({ workspace, status, from: "0", to: "1800000000000" });
    expect(Object.fromEntries(next)).toEqual({ ...Object.fromEntries(first), cursor: "0123:ab" });
  },
);

it.each(["en", "zh-CN"] as const)("explains diagnosis problems in %s and preserves unknown reasons as text", (locale) => {
  const t = (key: string) => DASHBOARD_LOCALES[locale][key] ?? key;
  const zh = locale === "zh-CN";
  expect(issueReason("interrupted", t)).toContain(zh ? "未自动重发" : "did not resend");
  expect(issueReason("classification_unconfigured", t)).toContain(zh ? "反馈分类模型链" : "feedback classification");
  expect(issueReason("budget_or_capacity", t)).toContain(zh ? "稍后重试" : "retry later");
  expect(issueReason("cost_unconfirmed", t)).toContain(zh ? "未重试" : "did not retry");
  expect(issueReason("invalid_or_failed_diagnosis", t)).toContain(zh ? "返回格式错误" : "invalid response");
  expect(issueReason("<b>unknown</b>", t)).toBe("<b>unknown</b>");
});
