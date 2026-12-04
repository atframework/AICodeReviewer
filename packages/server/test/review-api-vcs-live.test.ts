import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { appConfigSchema } from "@aicr/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { bootstrapServerApp } from "../src/bootstrap.js";
import { closeServerApp, createServerApp } from "../src/index.js";
import { serveAsync } from "../src/node-serve.js";
import { freeLoopbackPort } from "./fixtures/loopback-port.js";

const svn = process.env.AICR_SVN_TEST_EXECUTABLE;
const p4d = process.env.AICR_P4D_TEST_EXECUTABLE;
const secret = createHash("sha256").update("machine-api-vcs-fixture").digest("base64url");
const headers = { authorization: `Bearer aicr_v1.ci.${secret}`, "x-forwarded-proto": "https" };
const apiPath = "/api/v1/workspaces/fixture/reviews";

interface SourceFixture {
  readonly trigger: object;
  readonly repo: string;
  readonly branches: Readonly<Record<string, object>>;
  readonly head?: string;
  readonly target?: Readonly<Record<string, string>>;
  readonly advance: () => Promise<void>;
}

function origin(server: Server): string {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback listener.");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
}

async function scratch(kind: string): Promise<string> {
  const parent = resolve("build/tmp/review-api-vcs-live");
  await mkdir(parent, { recursive: true });
  return mkdtemp(join(parent, kind + "-"));
}

async function review(directory: string, source: SourceFixture): Promise<void> {
  const head = source.head ?? "1";
  const prompts: string[] = [];
  const model = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    prompts.push(Buffer.concat(chunks).toString());
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: '{"summary":"Fixed review fixture."}' } }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }));
  });
  await new Promise<void>(done => model.listen(0, "127.0.0.1", done));
  try {
    const config = appConfigSchema.parse({
      triggers: [source.trigger], agent: { default: "native-llm" },
      review_api: { enabled: true, tokens: [{ id: "ci", principal: "ci", scopes: ["review:create", "review:read"],
        secret: { value: secret }, workspaces: ["fixture"] }] },
      workspaces: { instances: { fixture: { source_repo: { trigger: "primary", repo: source.repo },
        review_api: { branches: source.branches } } } },
      storage: { database: { kind: "sqlite", sqlite: { path: join(directory, "app.sqlite") } } },
      llm: { providers: [{ id: "loopback", kind: "openai_compatible", base_url: `${origin(model)}/v1` }],
        default_model_chain: "default", model_chain: { default: [{ provider: "loopback", model: "fixture", role: "heavy" }] },
        model_catalog: { enabled: false } },
    });
    const bootstrap = async () => bootstrapServerApp({ config, baseDir: directory, baseSystemPrompt: "Review the fixed change.\n{{TASK_CONTEXT}}" });
    const listen = async (app: Awaited<ReturnType<typeof bootstrap>>) => serveAsync(createServerApp(app),
      { port: 0, hostname: "127.0.0.1", proxy: { trustProxy: "loopback" } });
    const started = await bootstrap();
    let path: string;
    let accepted: { request_id: string };
    try {
      const listener = await listen(started);
      try {
        const submit = (name: string, target = { kind: "branch", name } as Readonly<Record<string, string>>) => fetch(origin(listener) + apiPath, { method: "POST",
          headers: { ...headers, "content-type": "application/json", "idempotency-key": name },
          body: JSON.stringify({ target, dry_run: true }),
        });
        if (source.branches.stream) {
          const unsupported = await submit("stream");
          expect(unsupported.status).toBe(503);
          expect(await unsupported.json()).toEqual({ error: { code: "source_unavailable" } });
        }
        const response = await submit("stable", source.target);
        accepted = await response.json() as { request_id: string };
        expect({ status: response.status, resource: accepted }).toMatchObject({ status: 202,
          resource: { resolved_target: { head }, state: "queued" } });
        path = response.headers.get("location")!;
      } finally {
        await close(listener);
      }
    } finally {
      await closeServerApp(started);
    }
    expect(prompts).toHaveLength(0);
    await source.advance();
    const restarted = await bootstrap();
    try {
      const listener = await listen(restarted);
      try {
        await vi.waitFor(async () => {
          const response = await fetch(origin(listener) + path, { headers });
          expect(await response.json()).toMatchObject({ state: "succeeded", request_id: accepted.request_id,
            resolved_target: { head }, result: { total_tokens: 8, request_count: 1 } });
        }, { timeout: 12_000, interval: 300 });
      } finally {
        await close(listener);
      }
    } finally {
      await closeServerApp(restarted);
    }
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("admitted source");
    expect(prompts[0]).not.toContain("later source");
    expect(prompts[0]).not.toContain("sibling scope");
  } finally {
    await close(model);
  }
}

describe("machine API on real SVN and P4", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.skipIf(!svn)("recovers an admitted SVN alias from SQLite after its branch is removed", async () => {
    const directory = await scratch("svn");
    const repository = join(directory, "repository");
    const url = pathToFileURL(repository).href;
    const tree = join(directory, "tree");
    const svnadmin = join(svn!, "..", process.platform === "win32" ? "svnadmin.exe" : "svnadmin");
    execFileSync(svnadmin, ["create", repository]);
    await mkdir(join(tree, "branches", "stable"), { recursive: true });
    await mkdir(join(tree, "trunk"), { recursive: true });
    await writeFile(join(tree, "branches", "stable", "file.txt"), "admitted source\n");
    await writeFile(join(tree, "trunk", "file.txt"), "sibling scope\n");
    execFileSync(svn!, ["import", "-q", "-m", "initial", tree, url]);
    await review(directory, {
      trigger: { name: "primary", kind: "svn", repository_url: url },
      repo: url, branches: { stable: { svn_path: "branches/stable" } },
      async advance() {
        execFileSync(svn!, ["delete", "-q", "-m", "remove accepted branch", url + "/branches/stable"]);
      },
    });
  }, 45_000);

  it.skipIf(!p4d)("recovers a P4 depot alias with read-only access and keeps the first file revision", async () => {
    const directory = await scratch("p4");
    const serverRoot = join(directory, "server");
    const clientRoot = join(directory, "client");
    await mkdir(serverRoot);
    await mkdir(join(clientRoot, "main"), { recursive: true });
    await mkdir(join(clientRoot, "other"));
    vi.stubEnv("P4ENVIRO", join(directory, "p4env"));
    vi.stubEnv("P4TICKETS", join(directory, "tickets"));
    vi.stubEnv("P4CONFIG", "aicr-no-p4-config");
    vi.stubEnv("P4PASSWD", undefined);
    vi.stubEnv("P4CHARSET", "none");
    const port = `127.0.0.1:${await freeLoopbackPort()}`;
    const p4 = (args: string[], input?: string) => execFileSync("p4", ["-p", port, "-u", "alice", "-c", "submitter", ...args],
      { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...(input ? { input } : {}) });
    const server = spawn(p4d!, ["-r", serverRoot, "-p", port, "-L", join(directory, "p4.log")], { windowsHide: true, stdio: "ignore" });
    const exited = once(server, "exit");
    try {
      for (let attempt = 0; ; attempt++) {
        try { p4(["info", "-s"]); break; }
        catch (error) { if (attempt === 29) throw error; await delay(100); }
      }
      p4(["client", "-i"], `Client: submitter\nOwner: alice\nRoot: ${clientRoot}\nView:\n\t//depot/project/... //submitter/...\n`);
      p4(["user", "-f", "-i"], "User: reviewer\nEmail: reviewer@example.invalid\nFullName: Read-only fixture reviewer\n");
      p4(["protect", "-i"], "Protections:\n\tsuper user alice * //...\n\tread user reviewer * //depot/project/...\n");
      const changed = join(clientRoot, "main", "file.txt");
      const sibling = join(clientRoot, "other", "file.txt");
      await writeFile(changed, "admitted source\n");
      await writeFile(sibling, "sibling scope\n");
      p4(["add", changed, sibling]);
      p4(["submit", "-d", "initial"]);
      await review(directory, {
        trigger: { name: "primary", kind: "p4", port, user: "reviewer", workspace: "api-not-created", depot_path: "//depot/project/..." },
        repo: "//depot/project", branches: { stable: { p4_depot: "//depot/project/main/..." }, stream: { p4_stream: "//stream/main" } },
        async advance() {
          p4(["edit", "//depot/project/main/file.txt"]);
          await writeFile(changed, "later source\n");
          p4(["submit", "-d", "move tip"]);
        },
      });
      expect(p4(["clients", "-e", "api-not-created*"]).trim()).toBe("");
    } finally {
      try { p4(["admin", "stop"]); } catch { server.kill(); }
      finally { server.kill(); }
      await exited;
    }
  }, 60_000);

  it.skipIf(!p4d)("uses the historical stream view for an alias and a numeric changelist", async () => {
    const directory = await scratch("p4-stream");
    const serverRoot = join(directory, "server");
    const clientRoot = join(directory, "client");
    await mkdir(serverRoot);
    await mkdir(join(clientRoot, "app"), { recursive: true });
    await mkdir(join(clientRoot, "excluded"));
    vi.stubEnv("P4ENVIRO", join(directory, "p4env"));
    vi.stubEnv("P4TICKETS", join(directory, "tickets"));
    vi.stubEnv("P4CONFIG", "aicr-no-p4-config");
    vi.stubEnv("P4PASSWD", undefined);
    vi.stubEnv("P4CHARSET", "none");
    const port = `127.0.0.1:${await freeLoopbackPort()}`;
    const p4 = (args: string[], input?: string) => execFileSync("p4", ["-p", port, "-u", "alice", "-c", "submitter", ...args],
      { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...(input ? { input } : {}) });
    const server = spawn(p4d!, ["-r", serverRoot, "-p", port, "-L", join(directory, "p4.log")], { windowsHide: true, stdio: "ignore" });
    const exited = once(server, "exit");
    try {
      for (let attempt = 0; ; attempt++) {
        try { p4(["info", "-s"]); break; }
        catch (error) { if (attempt === 29) throw error; await delay(100); }
      }
      const stream = "//streams/Main";
      p4(["depot", "-i"], "Depot: streams\nType: stream\nStreamDepth: 1\nMap: streams/...\n");
      const streamSpec = (exclude: string) => `Stream: ${stream}\nOwner: alice\nName: Main\nParent: none\nParentView: inherit\nType: mainline\nPaths:\n\tshare ...\n\texclude ${exclude}/...\nRemapped:\n\tsrc/... app/...\n`;
      p4(["stream", "-i"], streamSpec("private"));
      p4(["client", "-i"], `Client: submitter\nOwner: alice\nRoot: ${clientRoot}\nStream: ${stream}\n`);
      const changed = join(clientRoot, "app", "file.txt");
      const excluded = join(clientRoot, "excluded", "outside.txt");
      await writeFile(changed, "admitted source\n");
      await writeFile(excluded, "sibling scope\n");
      p4(["add", `${stream}/src/file.txt`]);
      const head = /Change (\d+) submitted/u.exec(p4(["submit", "-d", "visible change"]))?.[1];
      if (!head) throw new Error("P4 did not return the submitted changelist.");
      p4(["add", `${stream}/excluded/outside.txt`]);
      p4(["submit", "-d", "latest but excluded"]);
      p4(["stream", "-i"], streamSpec("excluded"));
      p4(["user", "-f", "-i"], "User: reviewer\nEmail: reviewer@example.invalid\nFullName: Read-only stream reviewer\n");
      p4(["protect", "-i"], "Protections:\n\tsuper user alice * //...\n\tread user reviewer * //streams/...\n");
      const trigger = { name: "primary", kind: "p4", port, user: "reviewer", depot_path: "//streams/..." };
      await review(directory, {
        trigger, repo: "//streams", branches: { stable: { p4_stream: stream } }, head,
        async advance() {
          p4(["edit", `${stream}/src/file.txt`]);
          await writeFile(changed, "later source\n");
          p4(["submit", "-d", "move reviewed file"]);
          p4(["stream", "-i"], streamSpec("src"));
        },
      });
      const numericDir = join(directory, "numeric");
      await mkdir(numericDir);
      await review(numericDir, {
        trigger, repo: stream, branches: {}, head, target: { kind: "changelist", number: head },
        async advance() { /* The stream was already changed after the original revision. */ },
      });
      expect(p4(["clients", "-e", "aicr-fixed-*"]).trim()).toBe("");
    } finally {
      try { p4(["admin", "stop"]); } catch { server.kill(); }
      finally { server.kill(); }
      await exited;
    }
  }, 90_000);
});
