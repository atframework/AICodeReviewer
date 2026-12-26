/**
 * Playwright webServer bootstrap for the new AICR Plugin Platform CLI.
 * Launches `node packages/cli/dist/index.js serve` against an isolated temp SQLite DB
 * with a temporary Git repository and a loopback model on 127.0.0.1.
 */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

import { hashPassword } from "../../plugins/auth/local/dist/index.js";
import { readPluginArtifact } from "../../packages/plugin-host/dist/index.js";
import { Port, SDK_VERSION } from "../../packages/plugin-sdk/dist/index.js";
import { PluginDataBlob } from "../../packages/plugin-sdk/dist/contracts/storage.js";

const dataDir = resolve("build/tmp/playwright-platform-data");
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });
const repository = join(dataDir, "review-fixture");
mkdirSync(repository);
const git = (...args) => execFileSync("git", args, { cwd: repository, windowsHide: true });
git("init", "-b", "main");
git("config", "user.name", "AICR Browser Test");
git("config", "user.email", "browser@example.invalid");
writeFileSync(join(repository, "sample.ts"), "export const greeting = 'hello';\n");
const skillPath = join(repository, ".agents", "skills", "greeting-policy");
mkdirSync(skillPath, { recursive: true });
writeFileSync(join(skillPath, "SKILL.md"), "---\nname: greeting-policy\ndescription: Inspect the greeting\ndisable-model-invocation: true\n---\nBROWSER_CONFIRMED_GREETING_POLICY\n");
git("add", ".");
git("commit", "-m", "initial fixture");
writeFileSync(join(repository, "sample.ts"), "export const greeting = 'hello aicr';\n");
git("commit", "-am", "review fixture");

const configPath = join(dataDir, "platform.yaml");
const pluginId = "browser.fixture";
const pluginPermissions = ["ingress:webhook", PluginDataBlob.Permission];
const pluginWorkspaces = ["plugins-desktop", "plugins-narrow"];
const pluginDir = join(dataDir, "trigger");
mkdirSync(pluginDir);
writeFileSync(join(pluginDir, "aicr.plugin.json"), JSON.stringify({
  id: pluginId, version: "1.0.0", sdk: `^${SDK_VERSION}`, wire: [1], entry: "./index.mjs",
  configSchema: "./config.schema.json", provides: [{ port: Port.Trigger, id: "fixture", version: 1 }], permissions: pluginPermissions,
  requires: [{ port: Port.BlobStore, version: 1 }],
  data: [{ id: "browser-data", schemaVersion: 1, kind: "durable", storage: "filesystem" }],
}));
writeFileSync(join(pluginDir, "config.schema.json"), JSON.stringify({
  $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", additionalProperties: false,
  required: ["path"], properties: { path: { type: "string" } },
}));
writeFileSync(join(pluginDir, "index.mjs"), `export default { async activate(ctx) {
  ctx.provide("trigger", "fixture", {
    async routes() { return [{ method: "GET", path: ctx.config.path, authMode: "none", timeoutMs: 5000, maxBodyBytes: 1024, contentTypes: [] }]; },
    async normalize() { return []; },
    async ack() { return { status: 200, body: { ready: true } }; },
  });
} };`);
const { digest } = readPluginArtifact(pluginDir);
mkdirSync(join(dataDir, "plugin-artifacts"));
renameSync(pluginDir, join(dataDir, "plugin-artifacts", digest.slice("sha256:".length)));
writeFileSync(join(dataDir, "plugins.lock.json"), JSON.stringify({
  lockVersion: 1, sdkVersion: SDK_VERSION, plugins: [{
    pluginId, version: "1.0.0", digest, trust: "in_process", allowedPermissions: pluginPermissions,
    allowedWorkspaces: pluginWorkspaces, allowedDestinations: [],
  }],
}));
const pluginConfig = pluginWorkspaces.map((workspace) => `    ${workspace}:
      retention: { plugin_uninstall_days: 2 }
      plugin_instances:
        trigger:
          plugin_id: ${pluginId}
          version: "1.0.0"
          config: { path: /integration/${workspace} }
`).join("");

const model = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.once("end", () => {
    const { messages, tools: reqTools = [] } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const wireToolName = (logicalName) => {
      const match = reqTools.find((t) =>
        t?.function?.name === logicalName || (t?.function?.description ?? "").startsWith(`[${logicalName}] `)
      );
      return match?.function?.name ?? logicalName;
    };
    const text = messages.filter(({ role }) => role === "user").map(({ content }) => content).join("\n");
    const manual = text.includes("Review repository browser/skill");
    const approved = text.includes("BROWSER_CONFIRMED_GREETING_POLICY");
    const planning = text.includes("Review repository browser/plan");
    const evidence = text.includes("Independently inspect sample.ts at line 1");
    const toolResults = messages.filter(({ role }) => role === "tool").length;
    let tool;
    if (manual && !approved) tool = { name: "aicr.get_review_context", args: {} };
    else if ((planning || evidence) && toolResults === 0) tool = {
      name: "aicr.fetch_more_context", args: { path: "sample.ts", startLine: 1, endLine: 1 },
    };
    else if (planning && toolResults === 1) tool = { name: "aicr.request_evidence_check", args: { path: "sample.ts", line: 1 } };
    const tools = tool ? [{ id: manual ? "review-context" : tool.name + "-" + toolResults, type: "function",
      function: { name: wireToolName(tool.name), arguments: JSON.stringify(tool.args) } }] : [];
    const reply = () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "browser-review", choices: [{ finish_reason: tools.length ? "tool_calls" : "stop", message: {
          content: approved ? "Browser review used the confirmed skill"
            : text.includes("Verify the greeting output.") ? "Browser review after follow-up"
              : evidence ? "Browser evidence check finished" : "Browser test review result",
          ...(tools.length ? { tool_calls: tools } : {}),
        } }],
        usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
      }));
    };
    if ((manual && !approved) || (text.includes("Review repository browser/interactive") && !text.includes("Verify the greeting output."))) {
      setTimeout(reply, 4_000);
    } else reply();
  });
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
const modelEndpoint = `http://127.0.0.1:${model.address().port}/v1`;
const allFixtureWs = "[default, payments-core, docs-sandbox, plugins-desktop, plugins-narrow]";
const modelBindingsYaml = `    model_bindings:
      anthropic-claude:
        provider: openai_compatible
        endpoint: "${modelEndpoint}"
        model: "fixture-primary"
        api_key_env: AICR_FIXTURE_MODEL_KEY
        workspaces: ${allFixtureWs}
        input_per_mtok_micros: 3000000
        output_per_mtok_micros: 15000000
      openai-compatible-backup:
        provider: openai_compatible
        endpoint: "${modelEndpoint}"
        model: "fixture-backup"
        api_key_env: AICR_FIXTURE_MODEL_KEY
        workspaces: ${allFixtureWs}
        input_per_mtok_micros: 1000000
        output_per_mtok_micros: 4000000
`;
writeFileSync(configPath, readFileSync(resolve("example/config.plugin-platform.yaml"), "utf8")
  .replaceAll("\r\n", "\n")
  .replace("  host:\n", `  host:\n${modelBindingsYaml}    local_review_operators:\n      browser-operator:\n        password_hash_env: AICR_BROWSER_OPERATOR_HASH\n        workspaces: [default]\n`)
  .replace("    payments-core:\n", `    payments-core:\n      webhooks:\n        - provider: "github"\n          secret_env: "AICR_FIXTURE_GH_SECRET"\n          repositories: ["org/payments"]\n`)
  .replace("  workspaces:\n", `  workspaces:\n${pluginConfig}    default:\n      git_repositories:\n        browser/review: ./review-fixture\n        browser/interactive: ./review-fixture\n        browser/skill: ./review-fixture\n        browser/plan: ./review-fixture\n`));

const child = spawn(
  process.execPath,
  [
    resolve("packages/cli/dist/index.js"),
    "serve",
    "--config",
    configPath,
    "--data-dir",
    dataDir,
    "--host",
    "127.0.0.1",
    "--port",
    "18080",
    "--model-base-url",
    modelEndpoint,
    "--admin-token",
    "tok_pw_plugin_platform_admin",
    "--api-token",
    "tok_pw_plugin_platform_api",
  ],
  {
    stdio: "inherit",
    windowsHide: true,
    env: {
      ...process.env,
      AICR_BROWSER_OPERATOR_HASH: hashPassword("browser-review-fixture"),
      AICR_ADMIN_USERNAME: "pw-admin",
      AICR_ADMIN_PASSWORD: "pw-admin-secret",
      AICR_FIXTURE_MODEL_KEY: "fixture-secret-key-do-not-leak",
      AICR_FIXTURE_GH_SECRET: "fixture-gh-webhook-secret",
    },
  },
);

const shutdown = () => {
  model.close();
  if (child.exitCode === null) child.kill("SIGTERM");
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
child.on("exit", (code) => {
  model.close();
  process.exit(code ?? 0);
});
