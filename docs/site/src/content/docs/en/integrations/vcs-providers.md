---
title: VCS providers
description: Connect GitHub, Gitea/Forgejo, GitLab, Perforce (P4), and Subversion (SVN) to AICR.
---

AICR ingests review events from two kinds of sources:

- **Webhook providers** — GitHub, Gitea, Forgejo, GitLab. They POST to
  `/webhooks/{gitea,forgejo,github,gitlab}` and are verified by HMAC or token.
- **Trigger providers** — Perforce (P4), Subversion (SVN). A server-side hook
  script POSTs minimal metadata to `/triggers/{p4,svn}`, authenticated by API
  key. AICR then uses its own VCS credentials to fetch the diff.

Both are normalized into one `ReviewEvent`. This page covers the config and
per-provider setup; the auth mechanism for each is summarized in
[Authentication & secrets](/en/configuration/authentication/).

## Review feedback

On the v1.2 plugin platform, authorized members can mention the application in a comment on the original PR, MR or issue. For example, post `@review-bot AICR-123456789abc Finding #2 is a false positive. The caller already checks this condition.` Replace the login and report number. Omit the number only when one confirmed report matches the target. Discuss one finding per comment. Replies without a mention and mentions found only in quotes or code blocks do not trigger classification.

1. Set up the repository webhook, output channel and credentials. The output plugin needs a remote comment ID. Use a workspace path such as `/webhooks/payments/github`. A shared path requires an unambiguous match to a workspace and repository.
2. Put the **application login** in `feedback.application_ids`. Give the configured repository output credential access to read membership and permissions. This partial example assumes you already have storage, repositories and outputs. Replace `feedback-review` with a configured chain reference.
3. Check the delivery receipt in the dashboard, then inspect the feedback status. A webhook acknowledgement only confirms that the service handled the request. Unauthorized, unresolved and failed classifications stay out of quality samples.

```yaml
plugin_platform:
  defaults:
    feedback:
      classification_chain: feedback-review
      confidence_threshold: 0.8
      application_ids:
        github: review-bot
  workspaces:
    payments:
      webhooks:
        - provider: github
          secret_env: AICR_GITHUB_WEBHOOK_SECRET
          repositories: [org/payments]
```

Members with write access to the target repository can submit feedback by default. AICR checks effective permissions, including inherited access, using the forge instance and stable user ID. Workspace administrators may grant a read-only member an exception for a specific repository with a reason and expiry. Public visibility alone does not qualify. Use legacy `authorized_members` entries only for migration checks. If a lookup fails, the item stays in `pending_permission` and contributes no score.

| Platform | Callback and update limits |
| --- | --- |
| [GitHub](https://docs.github.com/en/webhooks/webhook-events-and-payloads) | Subscribe to `issue_comment` and, for line comments, `pull_request_review_comment`. The adapter also recognizes `commit_comment`. [Validate the raw request body](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries). An edit or deletion must come from the original author |
| [Gitea](https://docs.gitea.com/usage/repository/webhooks/) | Select `gitea` and verify the HMAC. Issue, PR and review comments require stable IDs. Forgejo needs compatible signatures and events. Missing comment IDs or numeric user IDs prevent processing |
| [GitLab](https://docs.gitlab.com/user/project/integrations/webhook_events/#comment-events) | Select `gitlab`, enable comment events and configure a [signing token or webhook token](https://docs.gitlab.com/user/project/integrations/webhooks/). The API credential must be able to read project membership and [user details](https://docs.gitlab.com/api/users/#retrieve-a-single-user) to verify an active human account. Only public, non-system creates and updates qualify. Removing a mention requires `changes.note.previous`. Deletion callbacks are unavailable here |

Removing a mention withdraws the opinion when the platform supplies the previous body. A newer edit that restores the mention can contribute again. Late events cannot restore a confirmed deletion. After app rotation, the new app cannot claim receipts from the previous app.

The classifier uses `classification_chain` and background budget. A valid result at or above the threshold applies automatically. Only lower scores require administrator review. A finding on one report counts once across VCS and [Feishu or WeCom replies](/en/integrations/im-bots/#reply-to-a-report). Unanswered, disputed and pending findings stay out of the validity sample. Feedback never closes issues, changes rules or restarts reviews.

## Webhook providers

### Branch and tag pushes

When a branch and an annotated tag arrive together, AICR processes each delivery using its own event ID. If a concurrent Git fetch loses a tracking lock, AICR checks whether the requested commits are already available. Redelivering an accepted event with the same ID and payload returns its original receipt.

An annotated tag can have a different object ID from its commit. For an authorized, signed push with a missing tag object, AICR fetches only the named tag from the configured `origin` and checks the tag object or commit against the delivered ID. The fetch has a six-second limit. It leaves local tags, the working tree and `FETCH_HEAD` intact.

If the fetch times out while the delivery is still active, AICR checks the original branch push commit IDs locally one more time. It continues if all requested objects are available. Missing objects or an unverified tag at that deadline result in HTTP 504 with `errors.vcs_git_fetch_timeout`. AICR does not replay the delivery. If the fetched tag fails the revision check, AICR returns HTTP 409 with `errors.vcs_git_tag_changed` without fetching the tag again.

For a failed delivery, open the admin ingress events for the destination workspace. Look for `push:review:branch` or `push:review:tag`, the repository and the reason code. The milliseconds below the timestamp measure the time from route matching to the admission decision. They exclude review execution. Older events omit this measurement. Events that fail authentication or repository authorization omit the target details.

### Gitea / Forgejo

Verify that the local Git directory and its `origin` belong to the intended repository. Set `knowledge.trusted_integration_ref` to the maintained branch. A project can override the shared value with a ref such as `refs/heads/v2`. The service fetches the branch into a private ref and pins the commit without changing the working tree. Investigate missing branches, rewritten history or unverifiable sources before resuming knowledge maintenance.

Bind the local Git repository, webhook secret, and comment channel to the workspace.

```yaml
plugin_platform:
  schema_version: "1.0.0"
  defaults: {}
  workspaces:
    payments:
      # Map the full Gitea repository name to an existing local Git repository.
      git_repositories: { "org/payments": ./repositories/payments }
      webhooks:
        - provider: gitea
          # This environment variable holds the webhook signing secret.
          secret_env: AICR_WEBHOOK_SECRET
          # Accept callbacks for these repositories.
          repositories: ["org/payments"]
      knowledge:
        # Pin issue triage to this trusted branch at admission.
        trusted_integration_ref: refs/heads/main
      outputs:
        channels:
          - id: gitea-comments
            plugin_id: "@aicr/plugin-integration-gitea"
            # Use the Gitea API base URL, including /api/v1.
            endpoint: https://git.example.com/api/v1
            repository_id: org/payments
            # This environment variable holds a token with comment permission.
            token_env: AICR_GITEA_TOKEN
```

Webhook setup in Gitea:

1. **Repository → Settings → Webhooks → Add Webhook → Gitea**
2. **Target URL**: `https://<aicr-host>/webhooks/payments/gitea`. Append `/forgejo` for Forgejo webhooks.
3. **Content type**: `application/json`
4. **Secret**: the same value as `AICR_WEBHOOK_SECRET`
5. **Events**: select **Pull Request**, **Push**, or **Issues** as needed. For automatic re-review when a reviewer
   is requested, also enable the `pull_request_review_request` event; AICR
   triggers on the `review_requested` action and ignores
   `review_request_removed`.

For opened or reopened issues, AICR pins the trusted branch, redacts credentials from the issue text, and sends the analysis back to the same issue through the configured channel. Redelivery returns the original admission receipt. See the [Gitea webhook documentation](https://docs.gitea.com/usage/repository/webhooks/) for callback and signature fields.

### GitHub

```yaml
triggers:
  - name: github
    kind: github
    base_url: https://github.com     # optional for github.com; set to GHE URL for Enterprise
    token_env: AICR_GITHUB_TOKEN
    webhook_secret_env: AICR_GITHUB_WEBHOOK_SECRET
```

If you use a GitHub App, configure the App's **Webhook URL** to
`http://<aicr-host>:8080/webhooks/github` (or the public reverse-proxy URL), set
the **Webhook secret** to the same value as `AICR_GITHUB_APP_WEBHOOK_SECRET`, and
select every repository AICR should review. Subscribe to **Pull requests**,
**Push**, **Issue comment**, and **Issues**. AICR handles the `pull_request`
`review_requested` action as a PR re-review trigger.

If you use a personal access token instead of a GitHub App, point a repository
webhook at the same URL, set the same HMAC secret as `AICR_GITHUB_WEBHOOK_SECRET`,
and subscribe to **Pull requests**.

For comment-triggered re-reviews, configure `token_env` (or a GitHub App `app`
block — see below) so AICR can fetch PR head/base SHA and branch details. If
that fetch is unavailable, AICR uses the PR URL from the comment payload as the
dedup identity instead of collapsing unrelated PRs into an `unknown` target.

#### GitHub App authentication

Instead of a static PAT, configure a GitHub App to let AICR sign an RS256 JWT
and auto-refresh installation tokens (zero new dependencies):

```yaml
triggers:
  - name: github-app
    kind: github
    base_url: https://github.com     # GHE: set to your host; API derived as {base_url}/api/v3
    app:
      app_id: "123456"                # numeric App ID (or use client_id)
      private_key_env: AICR_GITHUB_APP_PRIVATE_KEY   # PEM or base64 PEM
      # private_key_path: /run/secrets/github-app.pem  # alternative: mounted .pem
      # installation_id: "7890123"     # optional; auto-resolved per repo if omitted
    webhook_secret_env: AICR_GITHUB_APP_WEBHOOK_SECRET
```

`app` and `token_env` are mutually exclusive. Channel-level `token_env` takes
priority over the trigger-level `app` token. The trigger `base_url` is the host
(`https://github.com` or a GHE host); AICR derives the REST API base
(`https://api.github.com` or `{host}/api/v3`) for GitHub output channels routed
through this trigger, and leaves configs that already use an `.../api/v3` URL
unchanged. Minimum App permissions: Contents Read, Pull requests Read/Write,
Issues Read/Write, Metadata Read. Subscribe to Pull request, Push, Issue
comment, Issues. `installation` and `installation_repositories` events return
`202 unsupported_event`.

Make sure the App is installed on the account or organization that owns the
repositories, and that each repository is included in the selected repositories
of the installation. A repository that is not selected will return a 404 when
AICR tries to resolve the installation token.

#### Creating the GitHub App

1. **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**.
2. **Webhook URL**: `http://<aicr-host>:8080/webhooks/github`; set a webhook
   secret (store it as `AICR_GITHUB_APP_WEBHOOK_SECRET`).
3. **Repository permissions**: Contents **Read-only**, Pull requests
   **Read and write**, Issues **Read and write**, Metadata **Read-only**.
4. **Subscribe to events**: Pull request, Push, Issue comment, Issues.
5. **Create**, then note the **App ID** and generate a **private key** (downloads
   a `.pem`).
6. **Install** the App and select the repositories AICR should review.

Encode the private key as base64 for `.env`:

```bash
# Linux
base64 -w0 app.private-key.pem
# macOS
base64 -i app.private-key.pem
# Windows PowerShell
[Convert]::ToBase64String([IO.File]::ReadAllBytes('app.private-key.pem'))
```

Store the result as `AICR_GITHUB_APP_PRIVATE_KEY`. AICR accepts raw PEM or
base64 PEM in that env var.

#### GitHub PAT (legacy alternative)

If you cannot use a GitHub App, create a personal access token:

- **Classic**: GitHub → Settings → Developer settings → Personal access tokens →
  Tokens (classic) → select **`repo`** scope.
- **Fine-grained** (recommended): select target repos and grant Contents
  **Read-only**, Pull requests **Read and write**, Issues **Read and write**,
  Metadata **Read-only**.

Store the token as `AICR_GITHUB_TOKEN` and add a **repository-level webhook** to
each repo (a PAT has no App-level webhook).

#### GitHub PR report

The PR conversation contains a consolidated review with the target, author and
reviewer mentions, and problem count. This excerpt shows the report's opening
section. See [output channels](/en/integrations/output-channels/) for publishing
and routing options.

<figure>
  <a href="/images/integrations/github-pr-report-en.png" aria-label="GitHub PR report: open full screenshot" style="display:block;position:relative;overflow:hidden;aspect-ratio:1224 / 800;border-radius:0.5rem;">
    <img src="/images/integrations/github-pr-report-en.png" alt="AICR review comment in a GitHub PR with the review target, author and reviewer mentions, and problem count" width="2163" height="1734" loading="lazy" decoding="async" style="display:block;position:absolute;width:176.715686%;max-width:none;height:auto;left:-30.882353%;top:-49%;margin:0;" />
  </a>
  <figcaption>Cropped preview. <a href="/images/integrations/github-pr-report-en.png">Open full screenshot</a>.</figcaption>
</figure>

#### GitHub managed issue

Managed issues contain the review target and problem details. The English
example shows the report body; the
[managed problem-issue lifecycle](/en/integrations/output-channels/#managed-problem-issue-lifecycle)
describes updates and resolution handling.

<figure>
  <a href="/images/integrations/github-managed-issue-en.png" aria-label="GitHub managed issue: open full screenshot" style="display:block;position:relative;overflow:hidden;aspect-ratio:1360 / 950;border-radius:0.5rem;">
    <img src="/images/integrations/github-managed-issue-en.png" alt="AICR managed issue report in GitHub with the commit, author, branch, problem severity and analysis" width="1380" height="1781" loading="lazy" decoding="async" style="display:block;position:absolute;width:101.470588%;max-width:none;height:auto;left:-0.735294%;top:-3.157895%;margin:0;" />
  </a>
  <figcaption>Cropped preview. <a href="/images/integrations/github-managed-issue-en.png">Open full screenshot</a>.</figcaption>
</figure>

### GitLab

```yaml
triggers:
  - name: gitlab
    kind: gitlab
    base_url: https://gitlab.com
    token_env: AICR_GITLAB_TOKEN
    webhook_secret_env: AICR_GITLAB_WEBHOOK_SECRET   # sent as x-gitlab-token
```

GitLab verifies inbound webhooks by token comparison (the
`x-gitlab-token` header), not HMAC.

### Multiple profiles on one webhook route

GitHub and GitLab can each define **multiple trigger profiles on the same
route**. Use separate trigger names when repositories need different outbound
tokens, webhook secrets, or file filters; AICR picks the final profile by the
verified credential plus the repository `full_name` from the webhook payload.

```yaml
triggers:
  - name: github-core
    kind: github
    token_env: AICR_GITHUB_CORE_TOKEN
    webhook_secret_env: AICR_GITHUB_CORE_WEBHOOK_SECRET
  - name: github-external
    kind: github
    token_env: AICR_GITHUB_EXTERNAL_TOKEN
    webhook_secret_env: AICR_GITHUB_EXTERNAL_WEBHOOK_SECRET
    include_cr_file: ["**/*.ts", "**/*.tsx"]

workspaces:
  instances:
    core-repo:
      source_repo: { trigger: github-core, repo: "my-org/core-repo" }
    external-repo:
      source_repo: { trigger: github-external, repo: "partner-org/external-repo" }
```

## Trigger providers

Trigger providers don't receive VCS webhooks. Instead, a server-side hook on
the VCS server POSTs minimal metadata (change number, author, client) to AICR,
and AICR uses its **own** configured credentials to fetch the diff. The hook
endpoint is authenticated by the server API key (`X-API-Key` header), not HMAC.

### Perforce (P4)

Use the signed-in service account for source reads. Send change notifications to
`/triggers/p4` or `/triggers/<workspace>/p4`. The supplied script uses a machine API
key with `review:create` and access to the selected workspace. A request without a
repository must have exactly one matching binding. Set `AICR_DEPOT_PATH` if several match.

For a new submission, AICR reads the author and affected files from P4. If no
file is visible after applying the configured mappings, exclusions and change
limits, the hook returns HTTP 200 with `state: ignored` and
`reasonCode: p4_outside_view`. No review is queued. A redelivered notification
for a previously accepted submission keeps its original review ID.

For a submitted change with no explicit base, AICR checks the preceding 128
CL numbers on the same depot path first. If none match, it searches the full
prior range. This keeps the same baseline for streams with infrequent changes.

To check for missing submissions, add `polling: { interval_seconds: 300 }` under
the repository. Omit it to use triggers alone. The first check records the latest
submitted CL without reviewing older changes. For a new binding, use `start_after`
only after checking which submissions and costs the catch-up will include.
Existing watermarks survive restarts and take precedence over this setting.
Admin flags a missing first check or an overdue check after two intervals plus
60 seconds. Each binding has its own first-check timer. Reloading unrelated
settings keeps that timer running. A failed checkpoint for one repository does
not suspend the others.

The service processes up to four changes per cycle, oldest first. A backlog
over 20 pauses processing. After reviewing the range, set `catch_up_through` to
the last approved submitted CL, at or below the observed head. Extend it only
after verifying the previous batch. Remove the approval once caught up.
In **Projects**, expand the P4 indicator to see the watermark, recent checks,
errors, admissions and filtered CLs. The last 64 decisions link to available reviews.
An empty poll establishes connectivity only. Check an actual reviewed change and
its delivery receipts before concluding that the workflow has recovered.

```yaml
plugin_platform:
  schema_version: "1.0.0"
  defaults: {}
  workspaces:
    engine:
      p4_repositories:
        engine:
          port: ssl:perforce.example.com:1666
          user: aicr-service
          stream_name: //depot/main
          depot_prefix: //depot/main
          fixed_view:
            client: aicr-fixed-engine
            mappings: ["//depot/main/... //aicr-fixed-engine/..."]
```

Verify the P4 server's SSL fingerprint independently and provision [P4TRUST](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_trust.html) for the service account. The service stops accessing the server on unknown or changed fingerprints. The deployment script keeps `/app/data/p4trust` and sets `P4TICKETS` to `/app/data/private/p4tickets`.

The repository's `user` is passed via `p4 -u` and takes precedence over `P4USER`. Restrict the ticket file to the runtime user. For managed renewal, set `AICR_P4_LOGIN_PORT` and `AICR_P4_LOGIN_USER` to the configured port and account. Prefer a protected absolute path in `AICR_P4_LOGIN_PASSWORD_FILE`. When that variable is unset, the service can still use `P4PASSWORD`. It sends the password through standard input only during renewal. Use the same runtime identity to check `p4 info -s`, [p4 login -s](https://help.perforce.com/helix-core/server-apps/cmdref/current/Content/CmdRef/p4_login.html), the latest submitted change and a file in the fixed view. Keep passwords and tickets out of logs and command arguments.

New issue cards distinguish a network failure (`errors.vcs_p4_network`) from a renewal conflict (`errors.vcs_p4_ticket_lock`). On Linux with `/usr/bin/flock`, use a private ticket directory that supports file locks and hard links. After a process exits, renewal can resume only if the service acquires the lock and verifies the marker belongs to that lock file. Leave `.renew.guard` in place. On other hosts or with an older marker, check for active writers before intervening. Age alone does not establish that the owner exited.

Use `pathPrefix` to narrow searches in large repositories. Direct bindings restrict the directory on the server and accept a trailing slash. Fixed views with imports or remapping still check all mappings. Concurrent queries in the same node and permission scope can share a pending read of the same submitted page. Each query computes its own matches and the page is discarded after the read. CodeGraph stages up to four files at a time per submitted tree. Shelves and reads with a shared byte limit remain sequential.

Register the trigger with `p4 triggers`:

```text
aicr-review change-commit //depot/main/... "/path/to/p4-trigger.sh %change% %user% %client%"
```

Keep `%user%` and `%client%` in the trigger command — they are forwarded to
AICR as the changelist author and submitter client for report attribution. The
AICR adapter's configured P4 workspace is only the analysis client and is not
used as display-facing submitter metadata.

Copy `example/p4-trigger.sh` to the **P4 server host** (not the AICR container),
make it executable (`chmod +x`), and set these environment variables there:

| Variable | Required | Description |
| --- | --- | --- |
| `AICR_URL` | Yes | AICR server address, e.g. `http://10.64.8.2:8090` |
| `AICR_API_KEY` | Yes | Machine API key authorized for review creation in the target workspace. |
| `AICR_DEPOT_PATH` | No | Exact configured depot prefix, stream or repository ID. Required when the route is ambiguous. |
| `AICR_P4_COLLECT_FILES` | No | Default `0`. Keep disabled so the p4d trigger does not run `p4 describe` and does not require local `p4 trust`. |
| `AICR_P4PORT` | No | Required only when `AICR_P4_COLLECT_FILES=1`; must be explicit, e.g. `ssl:p4.example.com:1666`. |
| `AICR_P4USER` | No | Optional user override for the opt-in collect mode; otherwise the script uses trigger `%user%`, then `P4USER` (never implicit OS `root`). |
| `AICR_P4CLIENT` | No | Optional client override for the opt-in collect mode; otherwise trigger `%client%`, then `P4CLIENT`. |
| `AICR_P4PASSWD` | No | Optional password/ticket for the opt-in collect mode; use only with an explicit service user if your P4 security level requires login. |
| `AICR_P4_AUTO_TRUST` | No | Optional `1`/`true` for the opt-in collect mode; default `0`. Otherwise run `p4 trust` once as the trigger OS user. |

The script does **not** run `p4 describe` by default, preventing p4d-side SSL
trust prompts from blocking submits. It logs failures locally and exits
successfully so the async reviewer never blocks the submit path.

Test the endpoint manually once the server is running:

```bash
# With API key (required when server.auth is enabled):
curl -X POST http://localhost:8080/triggers/p4 \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_API_KEY" \
  -d '{"change":"12345","user":"testuser","depot_path":"//depot/main","files":["//depot/main/src/main.cpp"]}'
```

A successful response returns `{"accepted": true, ...}`.

### Subversion (SVN)

```yaml
triggers:
  - name: svn-main
    kind: svn
    repository_url: "https://svn.example.com/repos/project/trunk"  # required
    username_env: AICR_SVN_USER         # optional
    password_env: AICR_SVN_PASSWORD     # optional
    trust_server_cert: false            # keep false unless you pin trust externally
    revision_url_template: "https://svn.example.com/viewvc/project?view=revision&revision={{revision}}"
    watch_path: ["src/", "include/"]
    include_cr_file: ["**/*.cpp", "**/*.h"]
    exclude_cr_file: ["**/*.gen.cpp"]
```

`repository_url` is **required** for `/triggers/svn`. The post-commit hook
forwards only revision metadata; AICR uses the server-side `repository_url`
plus its own SVN credentials to fetch the diff. Payload repository URL fields
are ignored so an inbound hook cannot switch the reviewed repository.

Diff and finding paths are relative to the selected repository scope. For
example, with a scope ending in `/project/trunk`, `src/app.ts` remains
`src/app.ts` in downloaded files and review output. AICR removes SVN revision
labels, keeps copied files at their destination paths, and rejects conflicting
scope metadata before calling the model.

Install a `post-commit` hook in the SVN repository `hooks/` directory:

```bash
#!/bin/bash
REPOS="$1"
REV="$2"
export AICR_URL="http://<aicr-host>:8080"
export AICR_API_KEY="<same value as server.auth.api_key_env>"
/path/to/svn-trigger.sh "$REPOS" "$REV"
```

Copy `example/svn-trigger.sh` to the SVN server host, make it executable
(`chmod +x`). The script needs `jq` and `svnlook` (both present in the SVN
server environment): `svnlook` reads author, log message, and changed paths,
then the script encodes them as JSON and POSTs to `/triggers/svn`. It does not
send a repository URL — AICR always uses the server-side `repository_url`.

Test the endpoint manually once the server is running:

```bash
# With API key (required when server.auth is enabled):
curl -X POST http://localhost:8080/triggers/svn \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_API_KEY" \
  -d '{"revision":"123","author":"testuser","files":["src/app.cpp"]}'
```

A successful response returns `{"accepted": true, ...}`.

## File filtering

All providers share the same three-stage filter pipeline, applied to the
changed-file list before review:

```text
all changed files → watch_path → include_cr_file → exclude_cr_file → files to review
```

| Field | Type | Behavior |
| --- | --- | --- |
| `watch_path` | `string[]` | Only analyze files under these depot/repository-relative sub-paths. Omit = all paths. |
| `include_cr_file` | `string[]` | Glob patterns; a file **must match at least one** to be analyzed. |
| `exclude_cr_file` | `string[]` | Glob patterns; a file matching **any** pattern is **skipped**. |

Glob syntax:

- `**/*.cpp` — matches `foo.cpp`, `src/foo.cpp`, `a/b/c/foo.cpp` (any depth)
- `*.md` — matches file basenames at any depth
- `src/**` — matches everything under `src/`
- `**/*.pb.*` — matches `foo.pb.h`, `foo.pb.cc`, etc.

## Manual re-review via comments

On supported PR/MR comment events, users can request a fresh review without
pushing a new commit:

- `/aicr review`
- `/review`

Repeated commands for the same target are coalesced: the current review
finishes first, then AICR runs one final re-review using the latest event.

## Target links for non-PR reviews

Built-in templates render `target.markdownLink` / `target.displayText` instead
of assuming every review is a PR. Git commit links are derived from
`base_url` + repo + revision automatically. P4 and SVN can provide explicit
URL templates:

```yaml
triggers:
  - name: p4-main
    kind: p4
    change_url_template: "https://swarm.example.com/changes/{{revision}}"
  - name: svn-main
    kind: svn
    revision_url_template: "https://svn.example.com/viewvc/project?view=revision&revision={{revision}}"
```

Template variables are URL-encoded before substitution.
