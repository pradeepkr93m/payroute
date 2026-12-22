import type { HttpResult } from './http.js';
import type { AuthorizeOutcome, OperationOutcome } from './types.js';

type TransportFailure = Extract<HttpResult, { ok: false }>;

/** Shared mapping of transport failures; HTTP responses are mapped per PSP. */
export function transportOutcome(result: TransportFailure): AuthorizeOutcome {
  if (result.failure === 'not_sent') {
    return { kind: 'failed', errorCode: 'psp_unavailable', message: result.message, retryable: true };
  }
  return {
    kind: 'unknown',
    errorCode: result.timedOut ? 'psp_timeout' : 'psp_unavailable',
    message: result.message,
  };
}

export function transportOperationOutcome(result: TransportFailure): OperationOutcome {
  if (result.failure === 'not_sent') {
    return { kind: 'failed', errorCode: 'psp_unavailable', message: result.message };
  }
  return { kind: 'unknown', errorCode: result.timedOut ? 'psp_timeout' : 'psp_unavailable', message: result.message };
}

/**
 * HTTP statuses every PSP here uses the same way. Returns null when the
 * status needs PSP-specific handling.
 */
export function commonHttpOutcome(status: number, message: string): AuthorizeOutcome | null {
  // Rejected before processing: safe to try another PSP.
  if (status === 401 || status === 403) return { kind: 'failed', errorCode: 'psp_auth_error', message, retryable: true };
  if (status === 429) return { kind: 'failed', errorCode: 'rate_limited', message, retryable: true };
  // A 5xx says nothing about whether the payment went through.
  if (status >= 500) return { kind: 'unknown', errorCode: 'processing_error', message };
  return null;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

export function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Narrows an authorization-style error outcome to an operation outcome. */
export function operationError(outcome: AuthorizeOutcome): OperationOutcome {
  if (outcome.kind === 'unknown') return outcome;
  if (outcome.kind === 'failed' || outcome.kind === 'declined') {
    return { kind: 'failed', errorCode: outcome.errorCode, message: outcome.message };
  }
  return { kind: 'unknown', errorCode: 'processing_error', message: 'Unexpected response' };
}
