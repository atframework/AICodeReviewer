import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

import { giteaFeedbackPermission } from "@aicr/plugin-integration-gitea";
import { githubFeedbackPermission } from "@aicr/plugin-integration-github";
import { gitlabFeedbackPermission } from "@aicr/plugin-integration-gitlab";
import type { FeedbackPermissionReader } from "@aicr/plugin-sdk/contracts/feedback";
import { isPrivateIpAddress } from "@aicr/runtime";

import type { FeedbackRepository } from "../workers/feedback-access.js";

const readers = new Map<string, FeedbackPermissionReader>([
  ["github", githubFeedbackPermission], ["gitea", giteaFeedbackPermission], ["gitlab", gitlabFeedbackPermission],
]);

/** Reuse a validated, enabled output destination. Never take a host or a
 * credential from a callback, workspace member or permission response. */
export function feedbackRepository(input: {
  workspace: string; provider: string; repositoryId: string; endpoint: URL; allowPrivateNetwork: boolean;
  credential: () => Promise<Record<string, string>>;
}): FeedbackRepository {
  const { workspace, provider, repositoryId, endpoint } = input;
  const instance = endpoint.href.replace(/\/+$/u, "");
  return { provider, repositoryId, instance, async permission(externalId, call) {
    const read = readers.get(provider);
    if (!read || call.scope.workspaceUid !== workspace || !/^[1-9]\d{0,15}$/u.test(externalId) ||
        !Number.isSafeInteger(Number(externalId))) return "none";
    const signal = AbortSignal.any([call.signal, AbortSignal.timeout(5000)]);
    try {
      const host = endpoint.hostname.replace(/^\[|\]$/gu, "");
      const { address, family } = await lookup(host);
      if (!input.allowPrivateNetwork && isPrivateIpAddress(address)) return "none";
      signal.throwIfAborted();
      const headers = await input.credential();
      if (!(headers.authorization || headers["private-token"])) return "unknown";
      return await read(repositoryId, externalId, async (path) => {
        const url = new URL(path, instance + "/");
        if (url.origin !== endpoint.origin || !url.href.startsWith(instance + "/") || url.username || url.password || url.hash) {
          throw new Error("invalid permission path");
        }
        // Pin the checked address to the socket. Keep the original host for
        // SNI and certificate checks, and never follow a redirect with credentials.
        const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
        const response = await new Promise<IncomingMessage>((resolve, reject) => {
          transport(url, { method: "GET", headers: { ...headers, "user-agent": "AICodeReviewer" },
            signal, agent: false, family,
            lookup: (_host, _options, callback) => callback(null, address, family),
          }, resolve).on("error", reject).end();
        });
        const status = response.statusCode ?? 0;
        if (status !== 200) {
          response.destroy();
          return { status, body: undefined };
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          // This endpoint returns a single account. Bound untrusted network
          // responses independently from review or model payloads.
          if (size > 1024 * 1024) throw new Error("invalid permission response");
          chunks.push(chunk);
        }
        return { status, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
      });
    } catch {
      call.signal.throwIfAborted();
      return "unknown";
    }
  } };
}
