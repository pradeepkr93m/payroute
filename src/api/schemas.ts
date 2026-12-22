import { z } from 'zod';
import { findTestCard, luhnValid } from '../domain/cards.js';

const currency = z
  .string()
  .regex(/^[A-Za-z]{3}$/, 'must be a three-letter ISO 4217 code')
  .transform((c) => c.toUpperCase());

/** Minor units: 1050 is 10.50 GBP, 1000 is 1000 JPY. */
const amount = z.number().int().positive().max(100_000_000);

export const cardSchema = z
  .object({
    number: z
      .string()
      .transform((n) => n.replace(/[\s-]/g, ''))
      .refine(luhnValid, 'is not a valid card number')
      .refine((n) => findTestCard(n) !== undefined, 'is not a test card; PayRoute only accepts published test cards'),
    expMonth: z.number().int().min(1).max(12),
    expYear: z.number().int().min(2000).max(2100),
    cvc: z.string().regex(/^\d{3,4}$/),
    holderName: z.string().max(100).optional(),
  })
  .strict();

export const createPaymentSchema = z
  .object({
    amount,
    currency,
    card: cardSchema,
    captureMethod: z.enum(['automatic', 'manual']).default('manual'),
    merchantReference: z.string().max(100).optional(),
    description: z.string().max(200).optional(),
  })
  .strict();

export const captureSchema = z.object({ amount: amount.optional() }).strict();

export const createRefundSchema = z
  .object({
    paymentId: z.string().min(1),
    amount: amount.optional(),
    reason: z.string().max(200).optional(),
  })
  .strict();

export const mockBehaviorSchema = z
  .object({
    mode: z
      .enum(['normal', 'down', 'rate_limited', 'timeout_before_processing', 'timeout_after_processing', 'timeout_unresolved'])
      .optional(),
    latencyMs: z.number().int().min(0).max(30_000).optional(),
    failureRate: z.number().min(0).max(1).optional(),
  })
  .strict();
