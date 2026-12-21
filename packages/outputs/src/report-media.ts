import { createHash } from "node:crypto";
import type { FetchLike, ResponseLike } from "./index.js";
import { publicationMedia, PublicationReconciliationError } from "./publication-journal.js";

/** Only the two application clients supply the fixed platform endpoint and tenant identity. */
export async function uploadReportMedia(fetch: FetchLike, tenant: string, png: Buffer,
  destination: () => Promise<{ url: string; token?: string }>, provider: "wecom" | "feishu") {
  const digest = createHash("sha256").update(provider).update(tenant).update(png).digest("hex");
  return publicationMedia(digest, provider === "wecom" ? 71 * 3600_000 : Infinity, async () => {
    const { url, token } = await destination();
    const form = new FormData();
    const feishu = provider === "feishu";
    if (feishu) form.set("image_type", "message");
    form.set(feishu ? "image" : "media", new Blob([new Uint8Array(png)], { type: "image/png" }), "review.png");
    // FetchLike describes JSON sends. Use the same injected transport for the multipart upload.
    const send = fetch as (url: string, init: RequestInit) => Promise<ResponseLike>;
    let response: ResponseLike;
    try {
      response = await send(url, { method: "POST", body: form, redirect: "error", signal: AbortSignal.timeout(15_000),
        ...(token ? { headers: { Authorization: "Bearer " + token } } : {}) });
    } catch { throw new PublicationReconciliationError("image_upload_unknown"); }
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500 && response.status !== 408) return;
      throw new PublicationReconciliationError("image_upload_unknown");
    }
    const raw = await response.json().catch(() => undefined) as
      { code?: number; errcode?: number; data?: { image_key?: string }; media_id?: string } | undefined;
    const code = feishu ? raw?.code : raw?.errcode;
    if (typeof code === "number" && code !== 0) return;
    const key = feishu ? raw?.data?.image_key : raw?.media_id;
    if ((feishu && code !== 0) || typeof key !== "string" || !/^[A-Za-z0-9_=-]{1,512}$/u.test(key)) {
      throw new PublicationReconciliationError("image_upload_unknown");
    }
    return key;
  });
}
