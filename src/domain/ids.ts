import { randomBytes } from 'node:crypto';

/** Prefixed, sortable-enough ids: pay_..., att_..., re_... */
export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(8).toString('hex')}`;
}
