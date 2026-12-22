/**
 * Normalized error codes. Adapters map each PSP's decline and error codes to
 * one of these, and the category decides what the orchestrator may do next.
 *
 * - issuer:  the card's issuer said no. Retrying at another PSP reaches the
 *            same issuer, looks like card testing, and does not help.
 * - request: our request was invalid. Another PSP will reject it too.
 * - psp_config: this PSP cannot take the payment (bad keys, currency not
 *            enabled). It was not processed, so another PSP may.
 * - psp_infra: the PSP is unavailable, overloaded or slow. Whether a retry
 *            elsewhere is safe depends on whether the request was processed,
 *            which the adapter reports separately (failed vs unknown).
 */

export type ErrorCategory = 'issuer' | 'request' | 'psp_config' | 'psp_infra';

export const ERROR_CODES = {
  card_declined: { category: 'issuer', message: 'The card was declined.' },
  insufficient_funds: { category: 'issuer', message: 'The card has insufficient funds.' },
  expired_card: { category: 'issuer', message: 'The card has expired.' },
  incorrect_cvc: { category: 'issuer', message: 'The security code is incorrect.' },
  do_not_honor: { category: 'issuer', message: 'The issuer declined the payment (do not honor).' },
  fraud_suspected: { category: 'issuer', message: 'The payment was declined as suspected fraud.' },
  authentication_required: { category: 'issuer', message: 'The issuer requires customer authentication.' },
  invalid_request: { category: 'request', message: 'The request was rejected as invalid.' },
  psp_auth_error: { category: 'psp_config', message: 'The PSP rejected our credentials.' },
  unsupported_by_psp: { category: 'psp_config', message: 'The PSP does not support this payment.' },
  psp_unavailable: { category: 'psp_infra', message: 'The PSP could not be reached.' },
  psp_timeout: { category: 'psp_infra', message: 'The PSP did not answer in time.' },
  rate_limited: { category: 'psp_infra', message: 'The PSP rate-limited the request.' },
  processing_error: { category: 'psp_infra', message: 'The PSP reported a processing error.' },
} as const satisfies Record<string, { category: ErrorCategory; message: string }>;

export type ErrorCode = keyof typeof ERROR_CODES;

export function categoryOf(code: ErrorCode): ErrorCategory {
  return ERROR_CODES[code].category;
}

/** Error returned by the API itself (validation, idempotency, state). */
export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
