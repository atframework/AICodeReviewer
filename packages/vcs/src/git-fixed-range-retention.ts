import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const maximum = 16 * 1024 * 1024;
const bundleHash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface FixedRange {
  readonly base: string;
  readonly head: string;
  readonly root?: boolean;
}

export interface BundleReceipt extends FixedRange {
  readonly key: string;
  readonly prefix: string;
  readonly bytes: number;
}

function demandFixedRange(range: FixedRange): void {
  if (!oid.test(range.base) || !oid.test(range.head) || range.base.length !== range.head.length) {
    throw new TypeError("Expected two fixed Git commit identities.");
  }
  const format = range.head.length === 40 ? "sha1" : "sha256";
  if (range.root && range.base !== createHash(format).update("tree 0\0").digest("hex")) {
    throw new TypeError("The root comparison must use its format's empty tree identity.");
  }
}

function fixedRefs(range: FixedRange, prefix: string) {
  return [...(range.root ? [] : [{ name: `${prefix}/base`, commit: range.base }]), { name: `${prefix}/head`, commit: range.head }];
}

async function git(cwd: string, args: readonly string[], options?: {
  readonly stdin?: string; readonly byteLimit?: number; readonly signal?: AbortSignal;
}): Promise<Buffer> {
  const max = options?.byteLimit ?? 65_536;
  const timeout = options?.signal ?? AbortSignal.timeout(45_000);
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, signal: timeout, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" } });
    const chunks: Buffer[] = [];
    let total = 0;
    let capped = false;
    let spawnFailure: Error | undefined;
    child.stdin.on("error", () => { /* The process exit also reports a rejected input. */ });
    child.stdout.on("data", (chunk: Buffer) => {
      if (capped) return;
      total += chunk.length;
      if (total > max) {
        capped = true;
        child.kill();
      } else chunks.push(chunk);
    });
    child.once("error", error => { spawnFailure = error; });
    child.once("close", code => {
      if (capped) reject(new RangeError("The fixed Git bundle exceeds the retained object limit."));
      else if (spawnFailure) reject(spawnFailure);
      else if (code === 0) resolve(Buffer.concat(chunks, total));
      else reject(new Error(`Git ${args[0]} failed for the authorized fixed range.`));
    });
    child.stdin.end(options?.stdin);
  });
}

export async function retainFixedGitRange(input: {
  readonly repository: string;
  readonly range: FixedRange;
  readonly authorize: () => Promise<void>;
  readonly save: (bytes: Buffer) => Promise<string | undefined>;
  readonly byteLimit?: number;
  readonly signal?: AbortSignal;
}): Promise<BundleReceipt | undefined> {
  demandFixedRange(input.range);
  await input.authorize();
  if ((await git(input.repository, ["rev-parse", "--is-shallow-repository"])).toString().trim() !== "false") {
    throw new Error("A complete local Git history is required to retain a self-contained review source.");
  }
  const prefix = `refs/aicr-fixed/${randomUUID()}`;
  const refs = fixedRefs(input.range, prefix);
  await git(input.repository, ["update-ref", "--stdin"], { stdin: refs.map(({ name, commit }) => `create ${name} ${commit}\n`).join("") });
  try {
    const bytes = await git(input.repository, ["bundle", "create", "-", ...refs.map(ref => ref.name)],
      { byteLimit: Math.min(input.byteLimit ?? maximum, maximum), ...(input.signal ? { signal: input.signal } : {}) });
    await input.authorize();
    const key = await input.save(bytes);
    if (key === undefined) return undefined;
    if (key !== bundleHash(bytes)) throw new Error("Stored Git bundle digest did not match the fixed review source.");
    return { ...input.range, key, prefix, bytes: bytes.byteLength };
  } finally {
    await git(input.repository, ["update-ref", "--stdin"], { stdin: refs.map(({ name, commit }) => `delete ${name} ${commit}\n`).join("") });
  }
}

export async function recoverFixedGitRange(input: {
  readonly repository: string;
  readonly stagingDir: string;
  readonly receipt: BundleReceipt;
  readonly authorize: () => Promise<void>;
  readonly load: (key: string) => Promise<Buffer | null>;
}): Promise<void> {
  const { receipt } = input;
  demandFixedRange(receipt);
  if (!/^[a-f0-9]{64}$/u.test(receipt.key) || !/^refs\/aicr-fixed\/[a-f0-9-]{36}$/u.test(receipt.prefix) ||
      !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0 || receipt.bytes > maximum) throw new Error("Invalid fixed source receipt.");
  await input.authorize();
  const bytes = await input.load(receipt.key);
  if (!bytes || bytes.length !== receipt.bytes || bundleHash(bytes) !== receipt.key) throw new Error("The retained Git source is unavailable or damaged.");
  const path = join(input.stagingDir, `aicr-retained-${randomUUID()}.bundle`);
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  try {
    const refs = (await git(input.repository, ["bundle", "list-heads", path])).toString().trim().split(/\r?\n/u).sort();
    const expected = fixedRefs(receipt, receipt.prefix).map(({ commit, name }) => `${commit} ${name}`).sort();
    if (refs.length !== expected.length || refs.some((ref, index) => ref !== expected[index])) throw new Error("Bundle references differ from the accepted fixed Git range.");
    await git(input.repository, ["bundle", "verify", path]);
    await input.authorize();
    await git(input.repository, ["bundle", "unbundle", path]);
    for (const commit of new Set(fixedRefs(receipt, receipt.prefix).map(ref => ref.commit))) {
      if ((await git(input.repository, ["cat-file", "-t", commit])).toString().trim() !== "commit") {
        throw new Error("The recovered Git range is not a pair of commits.");
      }
    }
  } finally { await unlink(path); }
}
