import { randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { createSdkError, ErrorCode, SdkError } from "@aicr/plugin-sdk";
import { collectSourceBytes, streamSourceCommand } from "@aicr/plugin-sdk/contracts/source";

import type { P4StreamConfig } from "./index.js";

export function p4Failure(diagnostic: string) {
  if (/fingerprint|p4 trust|identification has changed|authenticity .* can't be established|certificate verify failed/iu.test(diagnostic)) {
    return createSdkError(ErrorCode.Denied, "errors.vcs_p4_trust_required");
  }
  if (/password|p4 login|ticket .*expired|not logged in|session has expired|invalid login/iu.test(diagnostic)) {
    return createSdkError(ErrorCode.Denied, "errors.vcs_p4_auth_required");
  }
  if (/permission|access denied|protect table|not permitted/iu.test(diagnostic)) {
    return createSdkError(ErrorCode.Denied, "errors.vcs_p4_access_denied");
  }
  if (/connect|network|timed out|tcp |ssl receive/iu.test(diagnostic)) {
    return createSdkError(ErrorCode.TransportError, "errors.vcs_p4_network");
  }
  if (/ - no such file\(s\)\.?\s*$/iu.test(diagnostic)) {
    return createSdkError(ErrorCode.NotFound, "errors.vcs_p4_file_missing");
  }
  return createSdkError(ErrorCode.TransportError, "errors.vcs_p4_command_failed");
}

async function secureFile(path: string) {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!stat) return false;
  if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
    throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_ticket_permissions");
  }
  return true;
}

export function p4Environment() {
  const env = { ...process.env };
  delete env.P4PASSWORD;
  return env;
}

/** Share a renewal only for the explicitly bound service account and port. */
export function serviceTickets(binary: string, now: () => number) {
  let checkAfter = 0;
  let active: Promise<void> | undefined;
  async function ensure(stream: P4StreamConfig, signal?: AbortSignal) {
    const env = p4Environment();
    const tickets = env.P4TICKETS;
    if (!stream.p4Port || !stream.p4User || stream.p4Port !== env.AICR_P4_LOGIN_PORT ||
        stream.p4User !== env.AICR_P4_LOGIN_USER) return;
    if (!tickets || !isAbsolute(tickets)) throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_ticket_permissions");
    if (now() < checkAfter) return;
    if (active) return active;
    delete env.P4PASSWD;
    const args = ["-p", stream.p4Port, "-u", stream.p4User];
    const execute = async (file: string, input?: Buffer) => {
      const command = input ? ["login"] : ["-ztag", "login", "-s"];
      const result = await collectSourceBytes(streamSourceCommand(binary, [...args, ...command], {
        signal, vcs: "p4", env: { ...env, P4TICKETS: file }, ...(input ? { stdin: input } : {}), failure: p4Failure,
      }), 4_096);
      return result.toString("utf8");
    };
    async function probe(file: string) {
      if (!await secureFile(file)) return 0;
      try {
        const report = await execute(file);
        const lifetime = /(?:TicketExpiration|ticketExpiration)\s+(-?\d+)/u.exec(report)?.[1];
        // Some servers grant non-expiring sessions and omit TicketExpiration.
        return lifetime === undefined || lifetime === "-1" ? undefined : Number(lifetime);
      } catch (error) {
        if (error instanceof SdkError && error.messageKey === "errors.vcs_p4_auth_required") return 0;
        throw error;
      }
    }
    const canRenew = Boolean(env.AICR_P4_LOGIN_PASSWORD_FILE || process.env.P4PASSWORD);
    const valid = (remaining: number | undefined) => remaining === undefined || remaining > (canRenew ? 600 : 0);
    async function renew(file: string) {
      const lock = file + ".renew";
      const staging = file + "." + randomUUID();
      const status = file + ".status.json";
      const record = async (result: string, seconds?: number) => {
        await writeFile(staging, JSON.stringify({ result, checkedAt: now(),
          ...(seconds === undefined ? {} : { expiresAt: now() + seconds * 1_000 }) }), { mode: 0o600 });
        await rename(staging, status);
      };
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      // Contention across processes retries the status check without prompting.
      // Never steal another process's lock on a slow or unreachable server.
      for (let attempt = 0; ; attempt++) {
        try {
          const lease = await open(lock, "wx", 0o600);
          await lease.close();
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 100) {
            throw createSdkError(ErrorCode.TransportError, "errors.vcs_p4_ticket_lock");
          }
          await delay(100, undefined, signal ? { signal } : {});
        }
      }
      try {
        let remaining = await probe(file);
        let result = "active";
        if (!valid(remaining)) {
          if (!canRenew) throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_auth_required");
          const secretFile = env.AICR_P4_LOGIN_PASSWORD_FILE;
          if (secretFile && (!isAbsolute(secretFile) || !await secureFile(secretFile))) {
            throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_ticket_permissions");
          }
          const secret = secretFile ? (await readFile(secretFile, "utf8")).replace(/\r?\n$/u, "") : process.env.P4PASSWORD;
          if (!secret || /[\r\n\0]/u.test(secret)) throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_auth_required");
          if (await secureFile(file)) await copyFile(file, staging);
          else await writeFile(staging, "", { mode: 0o600, flag: "wx" });
          const stdin = Buffer.from(secret + "\n");
          try {
            await execute(staging, stdin);
          } finally {
            stdin.fill(0);
          }
          await chmod(staging, 0o600);
          remaining = await probe(staging);
          if (remaining === 0) throw createSdkError(ErrorCode.Denied, "errors.vcs_p4_auth_required");
          await rename(staging, file);
          result = "renewed";
        }
        await record(result, remaining);
        checkAfter = now() + Math.min(300_000, Math.max(1_000, (remaining ?? 3_600) * 500));
      } catch (error) {
        await record(error instanceof SdkError ? error.messageKey : "errors.vcs_p4_ticket_unavailable").catch(() => undefined);
        throw error;
      } finally {
        await rm(staging, { force: true });
        await rm(lock, { force: true });
      }
    }
    active = renew(tickets).finally(() => { active = undefined; });
    return active;
  }
  return { ensure, invalidate: () => { checkAfter = 0; } };
}
