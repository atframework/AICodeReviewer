import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, expect, it, vi } from "vitest";

import { createTestCall } from "@aicr/plugin-sdk/testing";

import { createP4RevisionSource } from "../src/index.js";
import { p4Environment, p4Failure, serviceTickets } from "../src/service-ticket.js";

afterEach(() => { vi.unstubAllEnvs(); });

it("S02 distinguishes an untrusted server, expired ticket, ACL denial, network and an empty view", async () => {
  for (const [text, reason] of [
    ["The fingerprint cannot be verified", "trust_required"],
    ["Your session has expired, please login again", "auth_required"],
    ["Perforce password (P4PASSWD) invalid or unset.", "auth_required"],
    ["You don't have permission for this operation.", "access_denied"],
    ["TCP connect failed", "network"],
  ] as const) {
    const error = p4Failure(text + " sensitive-detail");
    expect(error.messageKey).toBe("errors.vcs_p4_" + reason);
    expect(JSON.stringify(error)).not.toContain("sensitive-detail");
  }
  const source = createP4RevisionSource({
    repositories: { depot: { depotPrefix: "//depot/allowed", streamName: "//depot/allowed", viewMappings: ["share ..."] } },
    runCommand: async () => Buffer.alloc(0),
  }).source;
  await expect(source.resolve({ repo: "depot", target: { latestSubmitted: true } }, createTestCall()))
    .rejects.toThrow("errors.vcs_p4_view_empty");
  expect(readFileSync("deploy/deploy.sh", "utf8")).not.toMatch(/\bp4\b[^\n]*\btrust\s+-[yf]/u);
});

it("S02 never passes a password to arbitrary repository processes or silently writes a missing ticket", async () => {
  const port = "127.0.0.1:1";
  const repo = { p4Port: port, p4User: "tester", depotPrefix: "//depot/one", streamName: "//depot/one", viewMappings: ["share ..."] };
  vi.stubEnv("AICR_P4_LOGIN_PASSWORD_FILE", undefined).stubEnv("P4PASSWORD", "simulated")
    .stubEnv("AICR_P4_LOGIN_PORT", port).stubEnv("AICR_P4_LOGIN_USER", "tester");
  expect(p4Environment()).not.toHaveProperty("P4PASSWORD");
  vi.stubEnv("P4PASSWORD", undefined);
  const root = resolve("build/tmp/v121-source");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "ticket-"));
  try {
    const path = join(dir, "tickets");
    vi.stubEnv("P4TICKETS", path);
    const session = serviceTickets("unused", Date.now);
    await session.ensure({ ...repo, p4Port: "127.0.0.1:2" });
    expect(existsSync(path + ".status.json")).toBe(false);
    await expect(session.ensure(repo)).rejects.toThrow("errors.vcs_p4_auth_required");
    expect(existsSync(path)).toBe(false);
    expect(existsSync(path + ".renew")).toBe(false);
    expect(JSON.parse(readFileSync(path + ".status.json", "utf8"))).toMatchObject({ result: "errors.vcs_p4_auth_required" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "linux" && existsSync("/usr/bin/flock"))(
  "S02 recovers a killed Linux renewer without taking a live or legacy marker", async () => {
    const root = resolve("build/tmp/v121-source");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "renew-"));
    const path = join(dir, "ticket");
    const lock = path + ".renew";
    const guard = lock + ".guard";
    const p4Port = "127.0.0.1:1";
    const repo = { p4Port, p4User: "tester", depotPrefix: "//depot/one", streamName: "//depot/one", viewMappings: ["share ..."] };
    vi.stubEnv("P4TICKETS", path).stubEnv("AICR_P4_LOGIN_PASSWORD_FILE", undefined).stubEnv("P4PASSWORD", undefined)
      .stubEnv("AICR_P4_LOGIN_PORT", p4Port).stubEnv("AICR_P4_LOGIN_USER", "tester");
    writeFileSync(guard, "", { mode: 0o600 });
    const holder = spawn("/usr/bin/flock", ["--no-fork", guard, process.execPath, "-e",
      "process.stdout.write('ready');setInterval(()=>{},1000)"], { env: {} });
    const exited = once(holder, "close");
    try {
      await once(holder.stdout, "data");
      linkSync(guard, lock);
      const ensure = () => serviceTickets("unused", Date.now).ensure(repo, AbortSignal.timeout(500));
      await expect(ensure()).rejects.toMatchObject({ name: "AbortError" });
      expect(statSync(lock).ino).toBe(statSync(guard).ino);
      holder.kill("SIGKILL");
      await exited;
      // Getting as far as the credential check proves that no live lock remains.
      await expect(ensure()).rejects.toThrow("errors.vcs_p4_auth_required");
      expect(existsSync(lock)).toBe(false);
      writeFileSync(lock, "", { mode: 0o600 });
      await expect(ensure()).rejects.toMatchObject({ name: "AbortError" });
      expect(statSync(lock).ino).not.toBe(statSync(guard).ino);
    } finally {
      holder.kill("SIGKILL");
      await exited;
      rmSync(dir, { recursive: true, force: true });
    }
  });

const p4d = process.env.AICR_P4D_TEST_EXECUTABLE;
it.skipIf(!p4d)("S02 isolated p4d login, shared renewal, restart and a fixed submitted view", async () => {
  const root = resolve("build/tmp/v121-source");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "p4d-"));
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw Error("missing loopback address");
  const port = "127.0.0.1:" + address.port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const user = "aicrtest";
  const password = randomBytes(20).toString("hex") + "Mock4!";
  const tickets = join(dir, "tickets");
  const env: NodeJS.ProcessEnv = { ...process.env, P4CHARSET: "none", P4PORT: port, P4USER: user, P4TICKETS: join(dir, "bootstrap") };
  for (const key of ["P4CONFIG", "P4PASSWD", "P4PASSWORD", "P4HOST", "P4SSLDIR", "P4AUTH", "P4TARGET"]) delete env[key];
  const daemon = spawn(resolve(p4d!), ["-r", dir, "-p", port, "-J", "off", "-L", join(dir, "log")],
    { env, cwd: dir, windowsHide: true, stdio: "ignore" });
  const exit = once(daemon, "close");
  const client = "test-client";
  function command(args: string[], input?: string) {
    const result = spawnSync("p4", ["-p", port, "-u", user, "-c", client, "-C", "none", ...args], {
      env, cwd: dir, windowsHide: true, timeout: 4000, encoding: "utf8", input,
    });
    if (result.status !== 0) throw Error("isolated p4 command failed: " + args[0] + " " + p4Failure(result.stderr).messageKey);
    return result.stdout;
  }
  try {
    for (let i = 0; ; i++) {
      try { command(["info", "-s"]); break; }
      catch (error) { if (i > 35) throw error; await delay(100); }
    }
    const version = /serverVersion P4D\/\S+?\/(\d{4})\.(\d+)\//u.exec(command(["-ztag", "info", "-s"]));
    if (!version) throw Error("missing isolated P4D version");
    // 2026.2 requires a password before editing the initial user. Older
    // servers require a user record before they allow setting a password.
    const passwordFirst = Number(version[1]) * 100 + Number(version[2]) >= 202602;
    const createUser = () => command(["user", "-i"], "User: " + user + "\nEmail: user@example.invalid\nFullName: Test User\n");
    if (!passwordFirst) createUser();
    command(["passwd"], password + "\n" + password + "\n");
    command(["login"], password + "\n");
    if (passwordFirst) createUser();
    command(["client", "-i"], "Client: " + client + "\nRoot: " + dir + "\nView:\n\t//depot/allowed/... //" + client + "/...\n");
    const file = join(dir, "note.txt");
    writeFileSync(file, process.platform === "win32" ? "verified\r\n" : "verified\n");
    const removed = join(dir, "empty.txt");
    writeFileSync(removed, "");
    command(["add", "-t", "text", file, removed]);
    command(["submit", "-d", "fixture"]);
    vi.stubEnv("P4CHARSET", "none").stubEnv("P4PASSWD", undefined).stubEnv("P4TICKETS", tickets)
      .stubEnv("P4PASSWORD", password).stubEnv("AICR_P4_LOGIN_PASSWORD_FILE", undefined)
      .stubEnv("AICR_P4_LOGIN_PORT", port).stubEnv("AICR_P4_LOGIN_USER", user);
    const repo = { p4Port: port, p4User: user, p4Charset: "none", depotPrefix: "//depot/allowed",
      streamName: "//depot/allowed", viewMappings: ["share ..."] };
    const build = () => createP4RevisionSource({ repositories: { depot: repo }, materializeRootDir: dir });
    const resolveLatest = () => build().source.resolve({ repo: "depot", target: { latestSubmitted: true } }, createTestCall());
    const [a, b] = await Promise.all([resolveLatest(), resolveLatest()]);
    expect(a.headRevision).toBe(b.headRevision);
    expect(existsSync(tickets)).toBe(true);
    if (process.platform !== "win32") expect(statSync(tickets).mode & 0o777).toBe(0o600);
    writeFileSync(tickets, "");
    expect((await resolveLatest()).headRevision).toBe(a.headRevision);
    const status = JSON.parse(readFileSync(tickets + ".status.json", "utf8"));
    expect(status.result).toBe("renewed");
    expect(status.expiresAt).toBeGreaterThan(status.checkedAt);
    vi.stubEnv("P4PASSWORD", undefined);
    const handle = build();
    const pin = await handle.source.resolve({ repo: "depot", target: { latestSubmitted: true } }, createTestCall());
    command(["edit", file]);
    writeFileSync(file, "a different length\n");
    command(["delete", removed]);
    command(["submit", "-d", "replace"]);
    const newer = await handle.source.resolve({ repo: "depot", target: { latestSubmitted: true } }, createTestCall());
    const call = createTestCall();
    const firstCl = Number(pin.headRevision.slice(1));
    const latest = Number(newer.headRevision.slice(1));
    expect(await handle.submittedChanges("depot", undefined, 1, call)).toEqual([latest]);
    expect(await handle.submittedChanges("depot", 0, 21, call)).toEqual([firstCl, latest]);
    expect(await handle.submittedChanges("depot", firstCl, 21, call)).toEqual([latest]);
    const listing = { root: ".", limit: { currency: "USD", maxCalls: 1 },
      pin: { binding: "source", kind: "p4" as const, repository: "depot", version: pin.headRevision, viewDigest: pin.viewDigest,
        proof: { id: "proof", kind: "pin", digest: "digest", byteLength: 0, mediaType: "application/json", scope: "test" } } };
    const first = await handle.source.listTree(listing, call);
    expect(first.items).toMatchObject([{ path: "empty.txt", size: 0 }]);
    expect(first.next).toBeTruthy();
    const second = await handle.source.listTree({ ...listing, cursor: first.next! }, call);
    expect(second.items).toMatchObject([{ path: "note.txt", size: 9 }]);
    expect(second.next).toBeUndefined();
    const current = await handle.source.listTree({ ...listing, pin: { ...listing.pin, version: newer.headRevision } }, call);
    expect(current.items).toMatchObject([{ path: "note.txt", size: 19 }]);
    expect(current.next).toBeUndefined();
    const stats = await handle.source.statMany({ ...listing, paths: ["note.txt", "missing.txt", "empty.txt"] }, call);
    expect(stats).toMatchObject([{ state: "ok", value: second.items[0] }, { state: "missing" }, { state: "ok", value: first.items[0] }]);
    const body = await handle.source.readRange({ repo: "depot", revision: pin.headRevision, path: "note.txt" }, createTestCall());
    expect(body.byteLength).toBe(second.items[0]!.size);
    expect(handle.readCachedBody(body.id)!.toString().trim()).toBe("verified");
    await expect(handle.source.readRange({ repo: "depot", revision: pin.headRevision, path: "../elsewhere" }, createTestCall()))
      .rejects.toThrow();
  } finally {
    daemon.kill("SIGKILL");
    await exit;
    rmSync(dir, { recursive: true, force: true });
  }
}, 70_000);
