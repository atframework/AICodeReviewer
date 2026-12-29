import { crc32 } from "node:zlib";

import { isFeishuImageKey } from "@aicr/plugin-integration-feishu";
import { createSdkError, digestStructured, ErrorCode, type BindingId } from "@aicr/plugin-sdk";
import type { Delivery } from "@aicr/plugin-sdk/contracts/output";
import type { StateStore } from "@aicr/plugin-sdk/contracts/storage";
import { createRestrictedEgress, type ApprovedDestination, type RestrictedEgressOptions } from "@aicr/runtime";

const IMAGE_LIMIT = 1_800_000;
const TOKEN = "/open-apis/auth/v3/tenant_access_token/internal";
const TENANT = "/open-apis/tenant/v2/tenant/query";
const BOT = "/open-apis/bot/v3/info";

interface UploadOptions extends Pick<RestrictedEgressOptions, "fetchImpl" | "dnsLookup"> {
  readonly workspace: string;
  readonly appId: string;
  readonly tenantId: string;
  readonly chatId?: string;
  readonly scope: "im:resource:upload" | "im:resource";
  readonly binding: string;
  readonly getSecret: () => string | undefined;
  readonly assertCurrentDestination?: () => void;
  readonly store: StateStore;
  readonly now: () => number;
}

function checkedPng(input: unknown, maxBytes: unknown) {
  if (!(input instanceof Uint8Array) || input.byteLength > IMAGE_LIMIT || input.byteLength < 57 ||
      (maxBytes !== undefined && (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || input.byteLength > maxBytes))) {
    throw createSdkError(ErrorCode.Denied, "errors.output_budget_exceeded");
  }
  // Inspect only the trusted renderer's final bytes. Don't accept caller-supplied
  // dimensions or use a second decoder on the server's event loop.
  const image = Buffer.from(input);
  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  if (image.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452" ||
      image.toString("hex", image.length - 12) !== "0000000049454e44ae426082" ||
      crc32(image.subarray(12, 29)) !== image.readUInt32BE(29) || !width || !height ||
      width > 1500 || height > 4096 || width * height > 5_000_000) {
    throw createSdkError(ErrorCode.Denied, "errors.feishu_invalid_image");
  }
  return image;
}

class UploadDenied extends Error {}

function chatPath(chat: string) {
  if (!/^oc_[A-Za-z0-9_-]{1,96}$/u.test(chat)) throw new UploadDenied();
  return "/open-apis/im/v1/chats/" + chat;
}

export function feishuAuthRoutes(chat?: string): Record<string, "GET" | "POST"> {
  return { [TOKEN]: "POST", [BOT]: "GET", ...(chat
    ? { [chatPath(chat)]: "GET", [chatPath(chat) + "/members/is_in_chat"]: "GET" }
    : { [TENANT]: "GET" }) };
}

export async function feishuAppToken(
  request: NonNullable<Parameters<RestrictedEgressOptions["resolveCredential"]>[3]>,
  appId: string, tenantId: string, secret: string, chatId?: string,
) {
  const token = JSON.parse(await request(TOKEN, { json: JSON.stringify({ app_id: appId, app_secret: secret }) }));
  if (token?.code !== 0 || typeof token.tenant_access_token !== "string" ||
      !/^[A-Za-z0-9._~-]{1,2048}$/u.test(token.tenant_access_token) || !Number.isSafeInteger(token.expire) ||
      token.expire < 1 || (token.tenant_key !== undefined && token.tenant_key !== tenantId)) throw new UploadDenied();
  const bearer: string = token.tenant_access_token;
  // App sends have a pinned internal group. Verify its tenant and bot
  // membership directly. A webhook upload has no chat ID to check.
  if (chatId) {
    const path = chatPath(chatId);
    const chat = JSON.parse(await request(path, { bearer }));
    if (chat?.code !== 0 || chat.data?.external !== false || chat.data?.tenant_key !== tenantId) throw new UploadDenied();
    const member = JSON.parse(await request(path + "/members/is_in_chat", { bearer }));
    if (member?.code !== 0 || member.data?.is_in_chat !== true) throw new UploadDenied();
  } else {
    const tenant = JSON.parse(await request(TENANT, { bearer }));
    if (tenant?.code !== 0 || tenant.data?.tenant?.tenant_key !== tenantId) throw new UploadDenied();
  }
  const bot = JSON.parse(await request(BOT, { bearer }));
  if (bot?.code !== 0 || bot.bot?.activate_status !== 2) throw new UploadDenied();
  return bearer;
}

/** This operation authorizes image creation only. The message
 * delivery remains independent, with its own destination and receipt. */
export function createFeishuDiagramUpload(opts: UploadOptions): Delivery {
  const { workspace, appId, tenantId, scope, binding } = opts;
  const id = ("feishu-upload-" + digestStructured([workspace, binding, appId, tenantId, scope])) as BindingId;
  const destination: ApprovedDestination = {
    id, url: "https://open.feishu.cn/open-apis/im/v1/images", allowedMethods: ["POST"],
    multipart: "message-png", credentialRoutes: feishuAuthRoutes(opts.chatId),
  };

  function restricted(png?: Uint8Array) {
    let secretDigest: string | undefined;
    return createRestrictedEgress({
      destinations: new Map([[id, destination]]),
      stateStore: opts.store, now: opts.now,
      ...(opts.fetchImpl && { fetchImpl: opts.fetchImpl }), ...(opts.dnsLookup && { dnsLookup: opts.dnsLookup }),
      maxRequestBytes: IMAGE_LIMIT + 512,
      checkAuthorized(call, target) {
        if (call.scope.workspaceUid !== workspace || target !== id || !binding ||
            !/^cli_[A-Za-z0-9_-]{1,96}$/u.test(appId) || !/^[A-Za-z0-9_.-]{1,128}$/u.test(tenantId) ||
            (scope !== "im:resource:upload" && scope !== "im:resource")) {
          throw createSdkError(ErrorCode.Denied, "errors.egress_destination_not_approved");
        }
        if (call.deadlineMs <= opts.now()) throw createSdkError(ErrorCode.Timeout, "errors.egress_timeout");
        opts.assertCurrentDestination?.();
        if (secretDigest && digestStructured(opts.getSecret()?.trim() ?? "") !== secretDigest) throw new UploadDenied();
      },
      async renderPayload() {
        if (!png) throw createSdkError(ErrorCode.Denied, "errors.feishu_invalid_image");
        return { messagePng: png };
      },
      async resolveCredential(credential, purpose, target, request) {
        try {
          const secret = opts.getSecret()?.trim();
          if (!request || !secret || target !== id || credential !== id || purpose !== "delivery.upload") throw new UploadDenied();
          secretDigest = digestStructured(secret);
          const bearer = await feishuAppToken(request, appId, tenantId, secret, opts.chatId);
          return { authorization: "Bearer " + bearer };
        } catch {
          // Don't propagate a token response, request body or provider error.
          throw new UploadDenied();
        }
      },
      confirmResponse(status, body) {
        if (status !== 200) return;
        const result = JSON.parse(body);
        if (!Number.isSafeInteger(result?.code)) return;
        if (result.code !== 0) return { rejected: true };
        if ((result.tenant_key !== undefined && result.tenant_key !== tenantId) ||
            (result.data?.tenant_key !== undefined && result.data.tenant_key !== tenantId) ||
            !isFeishuImageKey(result.data?.image_key)) return;
        return { remoteRef: result.data.image_key };
      },
    }, id);
  }

  return {
    async prepare(input, call, stage) {
      const png = checkedPng(input.policy["png"], input.policy["maxImageBytes"]);
      return restricted(png).prepare({
        resultRef: input.resultRef, destination: id, credential: id, method: "POST", template: id, maxBodyBytes: IMAGE_LIMIT,
      }, call, stage);
    },
    async send(intent, call) {
      if (intent.destination !== id) throw createSdkError(ErrorCode.Denied, "errors.egress_destination_not_approved");
      try {
        return await restricted().dispatch({ intentId: intent.id, digest: intent.digest }, call);
      } catch (error) {
        if (!(error instanceof UploadDenied)) throw error;
        return {
          id: "rcpt-denied-" + intent.id, operationId: call.operationId, digest: intent.digest, at: opts.now(),
          state: "rejected", reasonCode: "upload_denied",
        };
      }
    },
  };
}
