import { z } from "zod";

import type { BindingId, BodyRef, Call, Receipt } from "../schemas/index.js";

export const httpMethodSchema = z.enum(["POST", "PUT", "PATCH"]);
export type Method = z.infer<typeof httpMethodSchema>;

export const deliveryInputSchema = z.object({
  resultRef: z.string().min(1),
  resultVersion: z.string().min(1),
  target: z.string().min(1),
  action: z.string().min(1),
  policy: z.record(z.string(), z.unknown()).default({}),
}).strict();

export type DeliveryInput = z.infer<typeof deliveryInputSchema>;

export const intentSchema = z.object({
  id: z.string().min(1),
  instanceId: z.string().min(1),
  destination: z.string().min(1),
  targetObject: z.string().min(1),
  action: z.string().min(1),
  contentVersion: z.string().min(1),
  idempotencyKey: z.string().min(1),
  credentialPurpose: z.string().min(1),
  digest: z.string().min(1),
  bodyRef: z.string().min(1).optional(),
  partIndex: z.number().int().nonnegative().optional(),
  partCount: z.number().int().positive().optional(),
}).strict();

export type Intent = z.infer<typeof intentSchema>;

export interface StoredIntent extends Intent {
  readonly storedAt: number;
  readonly attempts: number;
  readonly lastState: "pending" | "confirmed" | "rejected" | "unknown";
  readonly sendHandle?: string;
}

export interface Delivery {
  prepare(input: DeliveryInput, call: Call): Promise<Intent>;
  send(intent: StoredIntent, call: Call): Promise<Receipt>;
  reconcile?(intent: StoredIntent, call: Call): Promise<Receipt>;
}

export interface EgressPrepareInput {
  readonly resultRef: string;
  readonly destination: BindingId;
  readonly credential: BindingId;
  readonly method: Method;
  readonly template: BindingId;
  readonly body?: BodyRef;
}

export interface Egress {
  prepare(input: EgressPrepareInput, call: Call): Promise<Intent>;
  dispatch(input: { readonly intentId: string; readonly digest: string }, call: Call): Promise<Receipt>;
  status?(input: { readonly intentId: string; readonly digest: string }, call: Call): Promise<Receipt>;
}
