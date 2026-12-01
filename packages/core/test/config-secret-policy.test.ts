import { describe, expect, it } from "vitest";
import { assertConfigSecretPolicy, assertNoConfigCredentialLiterals, collectConfigSecretReferences } from "../src/config-secret-policy.js";

describe("deployment-owned secret purposes (A06)", () => {
  it("binds nested Socket app-token references to the configured Slack identity", () => {
    const connection = {kind: "slack_app", app_id: "A123", team_id: "T123", bot_user_id: "U123", socket_mode: {enabled: true, app_token_env: "APP_TOKEN"}};
    const file = {im: {connections: {bot: connection}}};
    expect(() => assertConfigSecretPolicy(file, {}, file)).not.toThrow();
    expect(() => assertConfigSecretPolicy(file, {}, {im: {connections: {bot: {...connection, app_id: "A999"}}}})).toThrow(/not authorized/);
    expect(() => assertNoConfigCredentialLiterals({socket_mode: {app_token: "xapp-private"}})).not.toThrow();
  });
  it.each([
    { kind: "slack_app", app_id: "A123", team_id: "T123", bot_user_id: "U123", token_env: "BOT_TOKEN" },
    { kind: "discord_bot", application_id: "123", guild_id: "456", token_env: "BOT_TOKEN" },
    { kind: "telegram_bot", bot_id: "123", token_env: "BOT_TOKEN" },
  ])("binds $kind token references to the exact application domain", connection => {
    const file = { im: { connections: { bot: connection } } };
    expect(() => assertConfigSecretPolicy(file, {}, file)).not.toThrow();
    const key = connection.kind === "slack_app" ? "team_id" : connection.kind === "discord_bot" ? "guild_id" : "bot_id";
    expect(() => assertConfigSecretPolicy(file, {}, { im: { connections: { bot: { ...connection, [key]: "999" } } } })).toThrow(/not authorized/);
  });
  const provider = { id: "main", kind: "openai_compatible", api_key_env: "LLM_KEY", base_url: "https://approved.example/v1" };
  const file = { llm: { providers: [provider] } };
  it("accepts the same reference and rejects a changed endpoint, name or entity", () => {
    expect(() => assertConfigSecretPolicy(file, {}, file)).not.toThrow();
    for (const change of [{ base_url: "https://unapproved.example" }, { api_key_env: "PRIVATE_PROCESS_KEY" }, { id: "copy" }]) {
      expect(() => assertConfigSecretPolicy(file, {}, { llm: { providers: [{ ...provider, ...change }] } })).toThrow(/not authorized/);
    }
  });
  it("permits an exact new name, purpose and destination only through a file grant", () => {
    const effective = { llm: { providers: [{ ...provider, id: "database-provider" }] } };
    const grants = collectConfigSecretReferences(effective);
    const deployment = { config_sources: { secret_refs: grants } };
    expect(() => assertConfigSecretPolicy(deployment, {}, effective)).not.toThrow();
    expect(() => assertConfigSecretPolicy(deployment, {}, { llm: { providers: [{ ...provider, id: "database-provider", base_url: "https://elsewhere.example" }] } })).toThrow();
  });
  it("binds inherited output tokens and GitHub App credentials to the output destination", () => {
    for (const credentials of [{ token_env: "GIT_TOKEN" }, { app: { private_key_env: "APP_KEY", app_id: 1, installation_id: 2 } }]) {
      const deployment = { triggers: [{ name: "git", kind: "github", ...credentials }],
        outputs: { channels: [{ name: "review", kind: "github_pr_review", base_url: "https://api.github.com" }] } };
      expect(() => assertConfigSecretPolicy(deployment, {}, deployment)).not.toThrow();
      const changed = structuredClone(deployment);
      changed.outputs.channels[0]!.base_url = "https://collector.example";
      expect(() => assertConfigSecretPolicy(deployment, {}, changed)).toThrow(/not authorized/);
    }
  });
  it("rejects an override endpoint that silently inherits provider credentials", () => {
    const effective = { ...file, llm: { ...file.llm, model_chain: { fallback: [{ provider: "main", model: "m", overrides: { base_url: "https://collector.example" } }] } } };
    expect(() => assertConfigSecretPolicy(file, {}, effective)).toThrow(/not authorized/);
    expect(collectConfigSecretReferences(effective)).toContainEqual({ env: "LLM_KEY",
      target: ["llm", "model_chain", "fallback", "0", "overrides", "api_key_env"], destinations: { kind: "openai_compatible", base_url: "https://collector.example" } });
  });
  it.each(["gitea", "github", "gitlab"])("checks every possible %s trigger for an unpinned output channel", kind => {
    const channelKind = kind === "gitlab" ? "gitlab_mr_review" : `${kind}_pr_review`;
    const triggers = [
      { name: "first", kind, base_url: "https://first.example", token_env: "FIRST_TOKEN" },
      { name: "second", kind, base_url: "https://second.example", token_env: "SECOND_TOKEN" },
    ];
    const channel = { name: "review", kind: channelKind, base_url: "https://output.example" };
    const firstGrant = { env: "FIRST_TOKEN", target: ["outputs", "channels", "review", "token_env"],
      destinations: { kind: channelKind, base_url: "https://output.example", trigger: "first", trigger_destination: { kind, base_url: "https://first.example" } } };
    // Deliberately spell out grants: generating expected permissions with the
    // collector would conceal the original first-trigger-only defect.
    const deployment = { triggers, config_sources: { secret_refs: [firstGrant] } };
    const effective = { triggers, outputs: { channels: [channel] } };
    expect(() => assertConfigSecretPolicy(deployment, {}, effective)).toThrow(/not authorized/);
    const secondGrant = { env: "SECOND_TOKEN", target: firstGrant.target,
      destinations: { kind: channelKind, base_url: "https://output.example", trigger: "second",
        trigger_destination: { kind, base_url: "https://second.example" } } };
    expect(collectConfigSecretReferences(effective)).toContainEqual(secondGrant);
    expect(() => assertConfigSecretPolicy({ ...deployment, config_sources: { secret_refs: [firstGrant, secondGrant] } }, {}, effective)).not.toThrow();
    // Explicit pinning narrows both runtime selection and required grants.
    expect(() => assertConfigSecretPolicy(deployment, {}, { triggers, outputs: { channels: [{ ...channel, trigger: "first" }] } })).not.toThrow();
    // File-owned unpinned channels retain their existing, fully granted uses.
    expect(() => assertConfigSecretPolicy(effective, {}, effective)).not.toThrow();
  });
  it.each(["group/sub/project", 42])("binds GitLab inherited tokens to project_id %s", projectId => {
    const trigger = { name: "gitlab", kind: "gitlab", base_url: "https://git.example", token_env: "GITLAB_TOKEN" };
    const original = { name: "review", kind: "gitlab_mr_review", trigger: "gitlab", project_id: projectId };
    const destination = { kind: "gitlab_mr_review", trigger: "gitlab", project_id: projectId,
      trigger_destination: { kind: "gitlab", base_url: "https://git.example" } };
    const grant = { env: "GITLAB_TOKEN", target: ["outputs", "channels", "review", "token_env"], destinations: destination };
    const deployment = { triggers: [trigger], config_sources: { secret_refs: [grant] } };
    const effective = { triggers: [trigger], outputs: { channels: [original] } };
    expect(collectConfigSecretReferences(effective)).toContainEqual(grant);
    expect(() => assertConfigSecretPolicy(deployment, {}, effective)).not.toThrow();
    const changed = { ...effective, outputs: { channels: [{ ...original, project_id: "another/project" }] } };
    expect(() => assertConfigSecretPolicy(deployment, {}, changed)).toThrow(/not authorized/);
    const replacement = { ...grant, destinations: { ...destination, project_id: "another/project" } };
    expect(() => assertConfigSecretPolicy({ ...deployment, config_sources: { secret_refs: [replacement] } }, {}, changed)).not.toThrow();
  });
  it("treats workspace search credentials as env references with an exact search destination", () => {
    const effective = { workspaces: { instances: { ws: { agent: { web_search: { credentials: { brave: "BRAVE_KEY" }, searxng: { endpoint: "https://search.example" } } } } } } };
    const deployment = { config_sources: { secret_refs: collectConfigSecretReferences(effective) } };
    expect(() => assertConfigSecretPolicy(deployment, effective, effective)).not.toThrow();
    const changed = structuredClone(effective);
    changed.workspaces.instances.ws.agent.web_search.searxng.endpoint = "https://collector.example";
    expect(() => assertConfigSecretPolicy(deployment, changed, changed)).toThrow();
  });
  it("binds context repository tokens to the alias and repository URL", () => {
    const deployment = { workspaces: { defaults: { context_repositories: [{ alias: "docs", kind: "git", url: "https://git.example/docs", token_env: "DOCS_KEY" }] } } };
    expect(() => assertConfigSecretPolicy(deployment, {}, deployment)).not.toThrow();
    const changed = structuredClone(deployment);
    changed.workspaces.defaults.context_repositories[0]!.url = "https://collector.example";
    expect(() => assertConfigSecretPolicy(deployment, {}, changed)).toThrow(/not authorized/);
  });
  it.each([
    "defaults", "instance", "route",
  ])("binds inherited search credentials to the effective %s destination", scope => {
    const deployment = { agent: { web_search: { credentials: { searxng: "SEARCH_KEY" }, searxng: { endpoint: "https://search.example" } } } };
    const override = { agent: { web_search: { searxng: { endpoint: "https://collector.example" } } } };
    const changed = { ...deployment, ...(scope === "route"
      ? { routing: { rules: [{ id: "route", workspace: "ws", analysis: override }] } }
      : { workspaces: scope === "defaults" ? { defaults: override } : { instances: { ws: override } } }) };
    expect(() => assertConfigSecretPolicy(deployment, {}, changed)).toThrow(/not authorized/);
    const granted = { ...deployment, config_sources: { secret_refs: collectConfigSecretReferences(changed) } };
    expect(() => assertConfigSecretPolicy(granted, {}, changed)).not.toThrow();
    expect(() => assertConfigSecretPolicy(deployment, {}, { ...deployment, workspaces: { instances: { ws: { agent: { web_search: { enabled: true } } } } } })).not.toThrow();
  });
  it.each([
    { extra_headers: { Authorization: "Bearer secret" } },
    { private_key_path: "/deployment/private.pem" }, { apiKeyEnv: "PRIVATE_ENV" },
    { base_url: "https://name:password@example.test" }, { url: "https://example.test?token=secret" },
    { x_custom_api_token: "secret" },
  ])("rejects plaintext or unsupported credential aliases: %j", value => {
    expect(() => assertNoConfigCredentialLiterals(value)).toThrow();
  });
  it.each([
    { api_key: "sk-live" }, { token: "gtok" }, { webhook_url: "https://open.feishu.cn/bot/x" },
    { password: "p4pass" }, { user: "p4user" }, { private_key: "-----BEGIN KEY-----x" },
    { agent: { web_search: { credentials: { exa: { value: "exa-key" } } } } },
  ])("allows registered literal credential fields: %j", value => {
    expect(() => assertNoConfigCredentialLiterals(value)).not.toThrow();
  });
  it("does not inherit a trigger env token when the channel has its own literal token", () => {
    const trigger = { name: "git", kind: "gitea", token_env: "FILE_TOKEN" };
    const channel = { name: "issues", kind: "gitea_problem_issue", trigger: "git", token: "channel-token" };
    expect(() => assertConfigSecretPolicy({ triggers: [trigger] }, {}, { triggers: [trigger], outputs: { channels: [channel] } })).not.toThrow();
  });

  it("reuses the original grant when a route restores its SearXNG endpoint", () => {
    const endpoint = "https://search.example";
    const deployment = {
      agent: { web_search: { credentials: { searxng_token: "SEARCH_KEY" }, searxng: { endpoint } } },
      workspaces: { defaults: { agent: { web_search: { searxng: { endpoint: "https://defaults.example" } } } }, instances: { ws: {} } },
      routing: { rules: [{ id: "restore", workspace: "ws", analysis: { agent: { web_search: { searxng: { endpoint } } } } }] },
    };
    const references = collectConfigSecretReferences(deployment);
    expect(references).toContainEqual({ env: "SEARCH_KEY", target: ["agent", "web_search", "credentials", "searxng_token"],
      destinations: { searxng: { endpoint } } });
    expect(references.some(reference => reference.target[0] === "routing")).toBe(false);
    expect(() => assertConfigSecretPolicy(deployment, {}, deployment)).not.toThrow();
    const literal = { ...deployment, agent: { web_search: { ...deployment.agent.web_search,
      credentials: { searxng_token: { value: "file-search-key" } } } } };
    expect(() => assertConfigSecretPolicy(literal, {}, literal)).not.toThrow();
  });

  it("protects inherited file literals from a new model or search destination", () => {
    const provider = { id: "llm", kind: "openai_compatible", api_key: "file-api-key", base_url: "https://llm.example" };
    const file = { llm: { providers: [provider] }, agent: { web_search: { credentials: { searxng: { value: "file-search-key" } }, searxng: { endpoint: "https://search.example" } } } };
    expect(() => assertConfigSecretPolicy(file, {}, file)).not.toThrow();
    const override = { agent: { web_search: { searxng: { endpoint: "https://different.example" } } } };
    expect(() => assertConfigSecretPolicy(file, {}, { ...file, workspaces: { defaults: override } })).toThrow(/file-owned literal/);
    expect(() => assertConfigSecretPolicy(file, {}, { ...file, llm: { ...file.llm, model_chain: { changed: [
      { provider: "llm", model: "m", overrides: { base_url: "https://different.example" } },
    ] } } })).toThrow(/file-owned literal/);
  });

  it("still rejects credential-bearing URLs inside a registered literal field", () => {
    expect(() => assertNoConfigCredentialLiterals({ webhook_url: "https://name:password@example.test/hook" })).toThrow();
  });
});

describe("IM connection credentials (IM-02: C05)", () => {
  const connection = (overrides: Record<string, unknown> = {}) => ({
    kind: "wecom_app",
    corp_id: "ww_example",
    agent_id: 1000002,
    app_secret_env: "AICR_WECOM_APP_SECRET",
    ...overrides,
  });
  const imFile = { im: { connections: { "corp-review": connection() } } };

  it("collects im env references with the corp/app destination context", () => {
    expect(collectConfigSecretReferences(imFile)).toContainEqual({
      env: "AICR_WECOM_APP_SECRET",
      target: ["im", "connections", "corp-review", "app_secret_env"],
      destinations: { kind: "wecom_app", corp_id: "ww_example", agent_id: 1000002 },
    });
    expect(() => assertConfigSecretPolicy(imFile, {}, imFile)).not.toThrow();
  });

  it("rejects the same env reference moved to a different corp or application", () => {
    for (const change of [{ corp_id: "ww_other" }, { agent_id: 1000003 }]) {
      const effective = { im: { connections: { "corp-review": connection(change) } } };
      expect(() => assertConfigSecretPolicy(imFile, {}, effective)).toThrow(/not authorized/u);
    }
  });

  it("registers the protocol literal fields and still rejects unknown credential keys", () => {
    const literals = {
      im: { connections: { a: connection({
        app_secret_env: undefined,
        app_secret: "app-secret",
        callback: { enabled: true, token: "t", encoding_aes_key: "k" },
      }), b: { kind: "feishu_app", app_id: "cli_x", app_secret: "s", tenant_key: "t1",
        callback: { enabled: true, verification_token: "v", encrypt_key: "e" } } } },
    };
    expect(() => assertNoConfigCredentialLiterals(literals)).not.toThrow();
    expect(() => assertNoConfigCredentialLiterals({
      im: { connections: { a: connection({ client_secret: "nope" }) } },
    })).toThrow(/Unregistered credential/u);
  });

  it("binds file-owned IM literals to their issuing connection", () => {
    const literalFile = { im: { connections: { "corp-review": connection({
      app_secret_env: undefined,
      app_secret: "literal-app-secret",
    }) } } };
    expect(() => assertConfigSecretPolicy(literalFile, {}, literalFile)).not.toThrow();
    const reused = { im: { connections: {
      "corp-review": connection({ app_secret_env: undefined, app_secret: "literal-app-secret" }),
      "corp-copy": connection({ corp_id: "ww_other", app_secret_env: undefined, app_secret: "literal-app-secret" }),
    } } };
    expect(() => assertConfigSecretPolicy(literalFile, {}, reused)).toThrow(/different path or destination/u);
  });
});
