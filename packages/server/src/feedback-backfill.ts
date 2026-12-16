import { contentHashOf, type AppConfig } from "@aicr/core";
import type { ReviewFeedbackStore } from "@aicr/store";
import { z } from "zod";
import { bindReviewFeedback, interceptReviewFeedback, targetScope, type ReviewFeedbackTarget } from "./review-feedback.js";
import { parseUniqueJson } from "./unique-json.js";
import { verifyWebhookSignature, type VcsWebhookConfig } from "./webhook-common.js";

/** Trusted host supplies a complete page of original webhook deliveries, ordered by its immutable sequence. */
export interface FeedbackArchive {
  readonly id: string;
  read(after: number, limit: number, signal: AbortSignal): Promise<{
    readonly deliveries: readonly { position: number; name: string; body: string; credential: string }[];
    readonly more: boolean;
  }>;
}

const pageSchema = z.strictObject({
  deliveries: z.array(z.strictObject({ position: z.int().positive(), name: z.string().min(1).max(64),
    body: z.string().max(1048576), credential: z.string().min(1).max(4096) })).max(50),
  more: z.boolean(),
});

export async function backfillReviewFeedback(store: ReviewFeedbackStore, trigger: AppConfig["triggers"][number],
  webhook: VcsWebhookConfig, target: ReviewFeedbackTarget, archive: FeedbackArchive, active: () => Promise<boolean>,
  signal?: AbortSignal) {
  const config = bindReviewFeedback(trigger, webhook, store, active);
  const scope = targetScope(trigger, config, target);
  const binding = config.feedback;
  const secret = config.webhookSecret;
  if (!binding || !scope || !secret || !/^[\w.-]{1,96}$/u.test(archive.id)) return;
  const stream = contentHashOf([scope, archive.id, config.repoRef, trigger.review_feedback?.allowed_user_ids]);
  let cursor = await store.feedbackCursor(stream);
  let pages = 0;
  const timeout = AbortSignal.timeout(10000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const current = async () => !stop.aborted && await active() && !stop.aborted;
  const replay = { ...config, feedback: { ...binding,
    authorize: async (request: Parameters<typeof binding.authorize>[0]) =>
      request.scope === scope && await binding.authorize(request) && await current(),
  } };
  const result = (state: "complete" | "more" | "interrupted") => ({ state, pages, cursor });
  try {
    while (pages < 4 && await current()) {
      let cancel!: () => void;
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(new Error("Feedback page interrupted"));
        stop.addEventListener("abort", cancel, { once: true });
      });
      const input = await Promise.race([archive.read(cursor, 50, stop), cancelled])
        .finally(() => stop.removeEventListener("abort", cancel));
      const { deliveries, more } = pageSchema.parse(input);
      if (!await current() || (!deliveries.length && more)) return result("interrupted");
      let next = cursor;
      let remaining = 2 * 1024 * 1024;
      const events = [];
      for (const entry of deliveries) {
        remaining -= Buffer.byteLength(entry.body);
        if (remaining < 0 || entry.position <= next || (trigger.kind === "gitlab"
          ? entry.credential !== secret : !verifyWebhookSignature(entry.body, secret, entry.credential))) {
          return result("interrupted");
        }
        next = entry.position;
        events.push({ name: entry.name, payload: parseUniqueJson(entry.body) });
      }
      // The receiver uses the same message/version keys as live traffic. No command fallback or analysis callback.
      for (const event of events) {
        if (!await current()) return result("interrupted");
        await interceptReviewFeedback(trigger.kind, event.name, event.payload, replay);
      }
      if (!await current()) return result("interrupted");
      if (!events.length) return result("complete");
      if (!await store.advanceFeedbackCursor(stream, cursor, next)) return result("interrupted");
      cursor = next;
      pages++;
      if (!more) return result("complete");
    }
    return result(pages === 4 ? "more" : "interrupted");
  } catch {
    // A retry starts at the last completed page. Never expose a credential, event or reader error.
    return result("interrupted");
  }
}
