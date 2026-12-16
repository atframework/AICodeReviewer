# Remote publication API contracts

- last_checked: 2026-12-16 (Gitea compare)
- next_review: before changing publication markers, pagination or idempotency
- update_trigger: platform response changes, new publishers, query permission failures

## 平台契约

2026-12-16 核对 Gitea 1.25.4 的[提交比较响应](https://github.com/go-gitea/gitea/blob/v1.25.4/routers/api/v1/repo/compare.go#L84-L87)和[父提交字段](https://github.com/go-gitea/gitea/blob/v1.25.4/modules/structs/repo_commit.go#L58-L70)。该响应给出 `total_commits` 和 `commits`。只有能从本轮完整 SHA 沿 `parents[].sha` 到达旧报告 SHA，才能用这批提交证明祖先关系。提交总数、孤立节点和不完整的链都不足以确认。用[隔离 Gitea 测试](../../../packages/outputs/test/gitea-assignment-live.test.ts)验证四轮写入、重投与迟到结果。

2026-10-14 复核 [GitLab Issues API](https://docs.gitlab.com/api/issues/#new-issue)：
issue 的浏览器链接字段为 `web_url`。AICR 从已确认回执中读取该字段，
与 GitHub/Gitea 的 `html_url` 一同用于简要 IM 通知及跳过已发布渠道后的链接恢复。

2026-12-16 在隔离 GitLab CE 19.4.0 中复验。提交的已解决正文以换行结束，关闭响应与随后读取的正文均少最后一个换行。完全按提交文本比较会漏记回执，复发时重复建单。仅在首次确认时兼容该差异，此后按实际回读值核对摘要。用[服务端重启回归](../../../packages/server/test/review-feedback-store.test.ts)核对关闭、复开和重试次数。差异讨论的回执使用其单条评论的数字 ID。

2026-12-02 复核 GitLab 工单的 [创建](https://docs.gitlab.com/api/issues/#new-issue) 和
[更新](https://docs.gitlab.com/api/issues/#update-an-issue) 契约。工单内容字段为
`description`，更新使用 `PUT`。恢复时按原工单的项目和 `iid` 核对。

- [GitHub issue comments](https://docs.github.com/en/rest/issues/comments): raw
  Markdown body, comment IDs, repository/issue list endpoints and pagination.
- [GitHub reviews](https://docs.github.com/en/rest/pulls/reviews): create/list
  reviews with a body and ID; reviews aggregate inline comments.
- [Gitea API](https://docs.gitea.com/api/): issue/comment/review create, get and
  list resources; [pagination](https://docs.gitea.com/development/api-usage/).
  Local acceptance uses Gitea 1.25.4, not the documentation site's moving release.
- [GitLab notes](https://docs.gitlab.com/api/notes/) and
  [discussions](https://docs.gitlab.com/api/discussions/): MR-local endpoints,
  raw bodies, discussion IDs and nested `notes[].body`.
- [Feishu create message](https://open.feishu.cn/document/server-docs/im-v1/message/create.md):
  UUID length at most 50; the same UUID sends at most one message within one hour.
  This is the HTML page's declared Markdown alternate. The contract does not
  establish an unlimited deduplication period or lookup by UUID.

AICR appends an HTML comment containing its operation hash to report bodies and
uses list/get APIs for recovery. Platforms provide storage/query, not uniqueness
enforcement for this marker. Missing results cannot prove absence of a concurrent
or delayed write. The implementation requires one match, bounds paging, and
retains unknown outcomes. Feishu's 59-minute retry ceiling reserves a transport
margin; only a successful response with a message ID confirms delivery.
Feishu/WeCom webhook publishers have no implemented remote lookup protocol.

Code/test pointers: `packages/outputs/src/publication-journal.ts`,
`publication-journal.test.ts`, `gitea-assignment-live.test.ts`, server
`auto-commit-runtime.test.ts` and core `auto-commit-store-conformance.ts`.
All additional GitHub/GitLab/Feishu fault cases use local injected transports;
they do not constitute a new production integration acceptance.
