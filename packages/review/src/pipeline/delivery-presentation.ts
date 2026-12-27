import type { Call } from "@aicr/plugin-sdk";
import type { Delivery, Intent, PresentationLimits } from "@aicr/plugin-sdk/contracts/output";
import type { StateCommit } from "@aicr/plugin-sdk/contracts/storage";

import type { DeliveryRecord } from "./review-pipeline.js";

export const DELIVERY_MEDIA = "review_delivery_media";
export const DIAGRAM_ASSETS = "review_diagram_asset";

export interface DeliveryPresentation {
  readonly part: "body" | "upload" | "image";
  readonly format: "mermaid" | "ascii" | "png" | "text";
  readonly limits: PresentationLimits;
  readonly reason?: string;
  readonly digest?: string;
  readonly diagramDigest?: string;
  readonly panelIds?: readonly string[];
  readonly pendingImage?: boolean;
  readonly imageBytes?: number;
  readonly width?: number;
  readonly height?: number;
  readonly revision?: string;
  readonly policyDigest?: string;
  readonly originalReceipt?: string;
  readonly originalRunId?: string;
  readonly scope?: string;
  readonly round?: number;
}

/** The extra methods belong to trusted channel bindings, never to external output plugins. */
export interface ReviewDelivery extends Delivery {
  prepare(...args: Parameters<Delivery["prepare"]>): Promise<Intent & { readonly presentation?: DeliveryPresentation }>;
  beforeWrite?(record: DeliveryRecord, call: Call): Promise<StateCommit | undefined>;
  onReceipt?(record: DeliveryRecord, call: Call): Promise<StateCommit | undefined>;
}

export function narrowLimits(current: PresentationLimits, prior?: PresentationLimits): PresentationLimits {
  if (!prior) return current;
  return {
    maxMessages: Math.min(current.maxMessages, prior.maxMessages),
    maxBodyBytes: Math.min(current.maxBodyBytes, prior.maxBodyBytes),
    maxImageBytes: Math.min(current.maxImageBytes, prior.maxImageBytes),
    formats: current.formats.filter((format) => prior.formats.includes(format)),
  };
}
