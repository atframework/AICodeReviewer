import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { join, resolve } from "node:path";

const stage = process.argv[2];
assert.ok(stage, "Pass the directory prepared by npm ci as the first argument");
const installed = resolve(stage);
const worker = join(installed, "worker.mjs");
await copyFile(join(import.meta.dirname, "worker.mjs"), worker);
const temp = await mkdtemp(join(installed, "probe-"));
const repo = join(temp, "source");
await mkdir(repo);
const marker = "AICR fixed fixture";
const file = join(repo, "review.txt");
await writeFile(file, marker);
const git = (...args) => execFileSync("git", ["-C", repo, ...args], {
  encoding: "utf8",
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(temp, "gitconfig") },
}).trim();
git("init", "-q");
git("add", "review.txt");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixed fixture");
const revision = git("rev-parse", "HEAD");
await chmod(file, 0o444);

const profiles = {
  empty: [],
  upstream: [],
  "pi-mcp-adapter": ["pi-mcp-adapter"],
  "pi-web-access": ["pi-web-access"],
  "pi-subagents": ["pi-subagents"],
  "pi-lens": ["pi-lens"],
  default: ["pi-mcp-adapter"],
  onDemand: ["pi-mcp-adapter", "pi-lens"],
  foreground: ["pi-subagents"],
  background: ["pi-subagents"],
};
const selected = process.argv.slice(3);
assert.ok(selected.every(profile => Object.hasOwn(profiles, profile)), "Unknown probe profile");
let failed = false;
for (const [profile, packages] of Object.entries(profiles)) {
  if (selected.length && !selected.includes(profile)) continue;
  let result;
  try {
    result = await probe(profile, packages);
    assert.deepEqual(result.loadErrors, [], "Pi reported package load errors");
    assert.deepEqual(result.errors, [], "Pi reported extension lifecycle errors");
    for (const name of packages) {
      assert.ok(result.extensionPaths.some(path => path.split(/[\\/]/).includes(name)), `${name} did not load`);
    }
  } catch (error) {
    failed = true;
    process.stdout.write(JSON.stringify({ profile, result, error: String(error) }) + "\n");
    continue;
  }
  process.stdout.write(JSON.stringify(result) + "\n");
}
assert.equal(await readFile(file, "utf8"), marker);
assert.equal(git("status", "--porcelain"), "", "The fixture checkout must stay clean");
process.exitCode = failed ? 1 : 0;

async function probe(profile, packages) {
  const requests = [];
  const delegate = profile === "foreground" || profile === "background";
  const subagentPrompt = "AICR subagent fixture unique input";
  const subagentResult = "AICR subagent fixture verified";
  const failures = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.headers.authorization, "Bearer aicr-local-fixture");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const parent = body.messages.some(message => message.role === "user" &&
        JSON.stringify(message.content).includes("Read review.txt and report the verified marker."));
      const child = !parent && body.messages.some(message => JSON.stringify(message.content).includes(subagentPrompt));
      const toolResult = body.messages.filter(message => message.role === "tool").at(-1)?.content;
      const second = toolResult !== undefined;
      assert.ok(parent || (delegate && child), "Unexpected model call");
      if (!delegate && second) assert.ok(toolResult.includes(profile === "upstream" ? `Hello, ${marker}!` : marker));
      const estimateTokens = value => Math.ceil(JSON.stringify(value).length / 4);
      const systemTokens = estimateTokens(body.messages.filter(message => message.role === "system"));
      const toolTokens = estimateTokens(body.tools ?? []);
      const inputTokens = estimateTokens(body.messages) + toolTokens;
      const tools = body.tools?.map(tool => tool.function.name) ?? [];
      requests.push({ systemTokens, toolTokens, inputTokens, tools, child, toolResult });
      const launch = delegate && !second && !child;
      const wait = profile === "background" && parent && second &&
        !toolResult.includes(subagentResult) && !body.messages.some(message =>
          message.tool_calls?.some(tool => tool.function.name === "bg_wait"));
      const archivedRun = profile === "background" && parent
        ? toolResult?.match(/Result \[([\da-f-]+)\]:/)?.[1] : undefined;
      const call = profile === "upstream" && !second ? ["hello", { name: marker }]
        : !delegate && !second ? ["aicr_probe_read", {}]
        : launch ? ["subagent", { agent: "reviewer", task: subagentPrompt, async: profile === "background", context: "fresh" }]
        : archivedRun ? ["subagent", { action: "status", id: archivedRun, options: { view: "transcript" } }]
        : wait ? ["bg_wait", {}] : undefined;
      if (call) assert.ok(tools.includes(call[0]), `missing tool ${call[0]}`);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (delta, finish_reason = null, usage) => {
        const response = { id: "aicr", object: "chat.completion.chunk", model: body.model,
          choices: usage ? [] : [{ index: 0, delta, finish_reason }], ...(usage && { usage }) };
        res.write(`data: ${JSON.stringify(response)}\n\n`);
      };
      send(call ? { role: "assistant",
        tool_calls: [{ index: 0, id: `probe-tool-${requests.length}`, type: "function",
          function: { name: call[0], arguments: JSON.stringify(call[1]) } }],
      } : { role: "assistant", content: child ? subagentResult : "Verified AICR fixed fixture." });
      send({}, call ? "tool_calls" : "stop");
      send({}, null, { prompt_tokens: inputTokens, completion_tokens: 8, total_tokens: inputTokens + 8 });
      res.end("data: [DONE]\n\n");
    } catch (error) {
      failures.push(String(error));
      res.writeHead(400);
      res.end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const home = join(temp, profile);
  await mkdir(home);
  const env = {
    HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: home, PI_OFFLINE: "1", PI_TELEMETRY: "0",
    JITI_FS_CACHE: "0", JITI_MODULE_CACHE: "0",
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, TMPDIR: home,
    npm_config_registry: "http://127.0.0.1:1",
  };
  let stdout = "", stderr = "";
  try {
    const child = spawn(process.execPath, [
      worker, profile, `http://127.0.0.1:${server.address().port}/v1`, repo, home, ...packages,
    ], { cwd: repo, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 45_000 });
    child.stdout.setEncoding("utf8").on("data", data => { stdout += data; });
    child.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
    const [exit, signal] = await once(child, "close");
    assert.equal(exit, 0, `worker exit=${exit} signal=${signal}\n${stderr}\n${stdout}`);
    assert.deepEqual(failures, [], "The fixture model rejected a request");
    if (delegate) {
      assert.ok(requests.some(request => request.child), `no subagent model call: ${JSON.stringify(requests)}\n${stderr}`);
      assert.ok(requests.some(request => !request.child && request.toolResult?.includes(subagentResult)),
        `subagent result never reached the parent: ${JSON.stringify(requests)}\n${stderr}`);
    } else {
      assert.equal(requests.length, 2, `expected tool round trip: ${stderr}`);
    }
    const line = stdout.split("\n").find(line => line.startsWith("AICR_PROBE "));
    assert.ok(line, `missing worker evidence: ${stdout}\n${stderr}`);
    return { ...JSON.parse(line.slice("AICR_PROBE ".length)), revision, requests, stderr };
  } finally {
    server.closeAllConnections();
    await new Promise(resolveClose => server.close(resolveClose));
  }
}
