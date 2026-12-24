import { execFile, spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const PINNED_TGREP_VERSION = "tgrep 1.2.7";
interface ServeAdvertisement { pid?: number; port?: number; instance?: string }

function completed(status: string, pid: number, port: number): boolean {
  const lines = status.split(/\r?\n/u).map(line => line.trim());
  return status.startsWith("Server status for ") &&
    lines.some(line => /^PID:\s+(\d+)$/u.exec(line)?.[1] === String(pid)) &&
    lines.some(line => /^Port:\s+(\d+)$/u.exec(line)?.[1] === String(port)) &&
    lines.some(line => /^Last successful reconcile: (?!never$).+/u.test(line)) &&
    lines.some(line => /^Indexing:\s+complete$/u.test(line)) &&
    lines.some(line => /^Reconcile:\s+idle$/u.test(line)) &&
    lines.includes("Reconcile pending: no") && lines.includes("Reconcile overdue: no") &&
    lines.includes("Hidden coverage: complete") &&
    !lines.some(line => line.startsWith("Last reconcile error:"));
}

/** Called in the private namespace. Tests can exercise the protocol with the pinned CLI. */
export async function reconcileTgrep(
  executable: string,
  checkout: string,
  index: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const args = ["--index-path", index, checkout];
  const advertisement = join(index, "serve.json");
  await rm(advertisement, { force: true });
  const child = spawn(executable, ["serve", "--no-watch", "--no-ignore", ...args], { stdio: "ignore" });
  let exited = false;
  const closed = new Promise<void>(resolve => {
    child.once("error", () => { exited = true; });
    child.once("close", () => { exited = true; resolve(); });
  });
  try {
    while (!exited) {
      signal.throwIfAborted();
      const raw = await readFile(advertisement, "utf8").catch(() => "");
      let current: ServeAdvertisement | null = null;
      try { current = JSON.parse(raw || "null") as ServeAdvertisement | null; } catch { /* Wait for the advertisement. */ }
      if (current?.pid !== undefined && current.pid === child.pid &&
          Number.isInteger(current.port) && current.port! > 0 && typeof current.instance === "string" && current.instance) {
        const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
        const result = await exec(executable, ["status", ...args], { signal: probeSignal, maxBuffer: 16 * 1024 })
          .catch(() => undefined);
        if (!exited && result && completed(result.stdout, current.pid, current.port!) &&
            await readFile(advertisement, "utf8").catch(() => "") === raw) return;
      }
      await delay(60, undefined, { signal });
    }
    throw new Error("tgrep reconcile process exited before publishing");
  } finally {
    if (!exited) child.kill("SIGKILL");
    await closed;
    await rm(advertisement, { force: true });
  }
}

if (process.argv[1] === "aicr-tgrep-builder") {
  const [mode, checkout, index, budget] = process.argv.slice(2);
  void (async () => {
    const version = await exec("tgrep", ["--version"], { timeout: 2000 });
    if (version.stdout.trim() !== PINNED_TGREP_VERSION) throw new Error("unsupported tgrep version");
    if (mode === "probe") return;
    if (!checkout || !index || !budget) throw new Error("invalid runner arguments");
    const signal = AbortSignal.timeout(Number(budget));
    if (mode === "seed") {
      await exec("tgrep", ["index", "--no-ignore", "--hidden", "--index-path", index, checkout], { signal });
    } else if (mode === "reconcile") {
      await reconcileTgrep("tgrep", checkout, index, signal);
    } else {
      throw new Error("invalid runner arguments");
    }
  })().catch(() => { process.exitCode = 1; });
}
