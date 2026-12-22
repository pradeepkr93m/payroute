import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * A fetch wrapper that sorts transport failures into the two cases that
 * matter for failover:
 *
 * - not_sent: the connection was never made (refused, DNS failure, connect
 *   timeout). The PSP cannot have seen the request.
 * - ambiguous: the request may have reached the PSP (read timeout, reset
 *   connection). It may or may not have been processed.
 */
export type HttpResult =
  | { ok: true; status: number; body: unknown }
  | { ok: false; failure: 'not_sent' | 'ambiguous'; timedOut: boolean; message: string };

const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'EHOSTUNREACH']);

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export async function pspRequest(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<HttpResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const error = err as Error & { cause?: { code?: string } };
    const code = error.cause?.code;
    if (code && NOT_SENT_CODES.has(code)) {
      return { ok: false, failure: 'not_sent', timedOut: code === 'UND_ERR_CONNECT_TIMEOUT', message: code };
    }
    const timedOut = error.name === 'TimeoutError' || error.name === 'AbortError';
    return { ok: false, failure: 'ambiguous', timedOut, message: timedOut ? 'timeout' : error.message };
  }
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Some PSP errors are plain text; keep the string.
  }
  return { ok: true, status: response.status, body };
}

export function hmacHex(key: string | Buffer, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

export function hmacBase64(key: string | Buffer, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('base64');
}

/** Constant-time string comparison that tolerates different lengths. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
