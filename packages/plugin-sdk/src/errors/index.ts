import { z } from "zod";

export const RetryClass = {
  Permanent: "permanent",
  Transient: "transient",
  Quota: "quota",
  Cancelled: "cancelled",
  Uncertain: "uncertain",
} as const;

export type RetryClass = (typeof RetryClass)[keyof typeof RetryClass];

export const ErrorCode = {
  InvalidContract: "invalid_contract",
  Denied: "denied",
  LostLease: "lost_lease",
  Expired: "expired",
  Conflict: "conflict",
  NotFound: "not_found",
  Timeout: "timeout",
  Cancelled: "cancelled",
  QuotaExceeded: "quota_exceeded",
  RateLimited: "rate_limited",
  ContextOverflow: "context_overflow",
  UncertainSideEffect: "uncertain_side_effect",
  DependencyMissing: "dependency_missing",
  DependencyCycle: "dependency_cycle",
  VersionMismatch: "version_mismatch",
  DuplicateRegistration: "duplicate_registration",
  HookDenied: "hook_denied",
  HookInvalidPatch: "hook_invalid_patch",
  TransportError: "transport_error",
  FrameTooLarge: "frame_too_large",
  SandboxUnavailable: "sandbox_unavailable",
  InternalError: "internal_error",
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export const retryClassSchema = z.enum([
  RetryClass.Permanent,
  RetryClass.Transient,
  RetryClass.Quota,
  RetryClass.Cancelled,
  RetryClass.Uncertain,
]);

export const errorCodeSchema = z.enum([
  ErrorCode.InvalidContract,
  ErrorCode.Denied,
  ErrorCode.LostLease,
  ErrorCode.Expired,
  ErrorCode.Conflict,
  ErrorCode.NotFound,
  ErrorCode.Timeout,
  ErrorCode.Cancelled,
  ErrorCode.QuotaExceeded,
  ErrorCode.RateLimited,
  ErrorCode.ContextOverflow,
  ErrorCode.UncertainSideEffect,
  ErrorCode.DependencyMissing,
  ErrorCode.DependencyCycle,
  ErrorCode.VersionMismatch,
  ErrorCode.DuplicateRegistration,
  ErrorCode.HookDenied,
  ErrorCode.HookInvalidPatch,
  ErrorCode.TransportError,
  ErrorCode.FrameTooLarge,
  ErrorCode.SandboxUnavailable,
  ErrorCode.InternalError,
]);

export const failureSchema = z.object({
  code: errorCodeSchema,
  messageKey: z.string().min(1),
  args: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  retryClass: retryClassSchema,
  retryAfterMs: z.number().int().nonnegative().optional(),
  diagnosticRef: z.string().min(1).optional(),
}).strict();

export interface Failure {
  readonly code: ErrorCode;
  readonly messageKey: string;
  readonly args: Readonly<Record<string, string | number | boolean>>;
  readonly retryClass: RetryClass;
  readonly retryAfterMs?: number;
  readonly diagnosticRef?: string;
}

export class SdkError extends Error {
  readonly code: ErrorCode;
  readonly messageKey: string;
  readonly args: Readonly<Record<string, string | number | boolean>>;
  readonly retryClass: RetryClass;
  readonly retryAfterMs?: number;
  readonly diagnosticRef?: string;

  constructor(failure: Failure, options?: { readonly cause?: unknown }) {
    super(`${failure.code}:${failure.messageKey}`, options);
    this.name = "SdkError";
    this.code = failure.code;
    this.messageKey = failure.messageKey;
    this.args = { ...failure.args };
    this.retryClass = failure.retryClass;
    if (failure.retryAfterMs !== undefined) {
      this.retryAfterMs = failure.retryAfterMs;
    }
    if (failure.diagnosticRef !== undefined) {
      this.diagnosticRef = failure.diagnosticRef;
    }
  }

  toFailure(): Failure {
    return {
      code: this.code,
      messageKey: this.messageKey,
      args: { ...this.args },
      retryClass: this.retryClass,
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.diagnosticRef !== undefined ? { diagnosticRef: this.diagnosticRef } : {}),
    };
  }
}

export function createSdkError(
  code: ErrorCode,
  messageKey: string,
  options: {
    readonly args?: Readonly<Record<string, string | number | boolean>>;
    readonly retryClass?: RetryClass;
    readonly retryAfterMs?: number;
    readonly diagnosticRef?: string;
    readonly cause?: unknown;
  } = {},
): SdkError {
  const retryClass = options.retryClass ?? defaultRetryClassForCode(code);
  return new SdkError(
    {
      code,
      messageKey,
      args: options.args ?? {},
      retryClass,
      ...(options.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {}),
      ...(options.diagnosticRef !== undefined ? { diagnosticRef: options.diagnosticRef } : {}),
    },
    options.cause !== undefined ? { cause: options.cause } : undefined,
  );
}

export function defaultRetryClassForCode(code: ErrorCode): RetryClass {
  switch (code) {
    case ErrorCode.RateLimited:
    case ErrorCode.Timeout:
    case ErrorCode.TransportError:
      return RetryClass.Transient;
    case ErrorCode.QuotaExceeded:
      return RetryClass.Quota;
    case ErrorCode.Cancelled:
      return RetryClass.Cancelled;
    case ErrorCode.UncertainSideEffect:
      return RetryClass.Uncertain;
    default:
      return RetryClass.Permanent;
  }
}

export function isSdkError(error: unknown): error is SdkError {
  return error instanceof SdkError;
}

/**
 * Normalize an unknown error into an SDK Failure without leaking raw external
 * exception text into public error fields or subsequent prompts.
 */
export function toFailure(error: unknown, diagnosticRef?: string): Failure {
  if (isSdkError(error)) {
    return diagnosticRef && !error.diagnosticRef
      ? { ...error.toFailure(), diagnosticRef }
      : error.toFailure();
  }
  return {
    code: ErrorCode.InternalError,
    messageKey: "errors.internal",
    args: {},
    retryClass: RetryClass.Permanent,
    ...(diagnosticRef ? { diagnosticRef } : {}),
  };
}
