import { expect, it } from "vitest";

import { renderImSummaryMessage, verifyImRenderLocaleParity } from "../src/index.js";

it.each(["zh-CN", "en"] as const)("shows one warning for direct and already-localized partial summaries in %s", (locale) => {
  const input = { repo: "app", revision: "base", locale, incomplete: true };
  for (const findingCount of [0, 2]) {
    for (const prefix of ["", "评审覆盖不完整。", "Review coverage is incomplete. "]) {
      const summary = prefix + "\n- verify — {{repo}}";
      const message = renderImSummaryMessage({ ...input, findingCount, summary });
      expect(message.match(/评审覆盖不完整。|Review coverage is incomplete\./gu)).toHaveLength(1);
      expect(message).toContain("verify — {{repo}}");
      expect(message).not.toMatch(/No blocking issues|未发现需要拦截的问题/u);
      if (findingCount) expect(message).toContain("2");
    }
  }
  expect(renderImSummaryMessage({ ...input, incomplete: false, findingCount: 0, summary: "done" }))
    .toContain(locale === "en" ? "No blocking issues" : "未发现需要拦截的问题");
  expect(verifyImRenderLocaleParity().ok).toBe(true);
});
