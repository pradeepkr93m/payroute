import type { CardInput, CardSummary } from './types.js';
import type { ErrorCode } from './errors.js';

/**
 * PayRoute runs in test mode only. It accepts the public test card numbers
 * below and nothing else, so no real card data can enter it.
 *
 * The numbers are Stripe's published test cards, used here as a PSP-neutral
 * catalog: each adapter turns a scenario into whatever its own sandbox expects
 * (a Stripe test PaymentMethod, an Adyen test card, a Checkout.com token).
 * A production orchestrator would take a vault or network token instead of a
 * card number; see "Decisions and trade-offs" in the README.
 */

export type CardScenario =
  | 'success'
  | 'requires_action'
  | Extract<
      ErrorCode,
      'card_declined' | 'insufficient_funds' | 'expired_card' | 'incorrect_cvc' | 'fraud_suspected' | 'processing_error'
    >;

export interface TestCard {
  number: string;
  brand: 'visa' | 'mastercard' | 'amex';
  country: string;
  scenario: CardScenario;
  /** Stripe test PaymentMethod for this card. */
  stripePaymentMethod: string;
}

const card = (
  number: string,
  brand: TestCard['brand'],
  country: string,
  scenario: CardScenario,
  stripePaymentMethod: string,
): TestCard => ({ number, brand, country, scenario, stripePaymentMethod });

export const TEST_CARDS: readonly TestCard[] = [
  card('4242424242424242', 'visa', 'US', 'success', 'pm_card_visa'),
  card('5555555555554444', 'mastercard', 'US', 'success', 'pm_card_mastercard'),
  card('378282246310005', 'amex', 'US', 'success', 'pm_card_amex'),
  card('4000008260000000', 'visa', 'GB', 'success', 'pm_card_gb'),
  card('4000002760000016', 'visa', 'DE', 'success', 'pm_card_de'),
  card('4000002500000003', 'visa', 'FR', 'success', 'pm_card_fr'),
  card('4000005280000002', 'visa', 'NL', 'success', 'pm_card_nl'),
  card('4000003560000008', 'visa', 'IN', 'success', 'pm_card_in'),
  card('4000003920000003', 'visa', 'JP', 'success', 'pm_card_jp'),
  card('4000000000000002', 'visa', 'US', 'card_declined', 'pm_card_visa_chargeDeclined'),
  card('4000000000009995', 'visa', 'US', 'insufficient_funds', 'pm_card_visa_chargeDeclinedInsufficientFunds'),
  card('4000000000000069', 'visa', 'US', 'expired_card', 'pm_card_chargeDeclinedExpiredCard'),
  card('4000000000000127', 'visa', 'US', 'incorrect_cvc', 'pm_card_chargeDeclinedIncorrectCvc'),
  card('4100000000000019', 'visa', 'US', 'fraud_suspected', 'pm_card_radarBlock'),
  card('4000000000000119', 'visa', 'US', 'processing_error', 'pm_card_chargeDeclinedProcessingError'),
  card('4000002760003184', 'visa', 'DE', 'requires_action', 'pm_card_authenticationRequired'),
];

const BY_NUMBER = new Map(TEST_CARDS.map((c) => [c.number, c]));

export function findTestCard(number: string): TestCard | undefined {
  return BY_NUMBER.get(number);
}

export function luhnValid(number: string): boolean {
  if (!/^\d{12,19}$/.test(number)) return false;
  let sum = 0;
  let double = false;
  for (let i = number.length - 1; i >= 0; i--) {
    let digit = Number(number[i]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * A tiny BIN table: longest-prefix match on the card number. A real system
 * would call a BIN database; this interface is where it would plug in.
 */
export interface BinInfo {
  brand: string;
  country: string | null;
}

const BIN_TABLE: Array<{ prefix: string; country: string }> = TEST_CARDS.map((c) => ({
  // Stripe's country test cards differ from position 7 on, so match 8 digits.
  prefix: c.number.slice(0, 8),
  country: c.country,
})).sort((a, b) => b.prefix.length - a.prefix.length);

export function brandOf(number: string): string {
  if (/^4/.test(number)) return 'visa';
  if (/^(5[1-5]|2[2-7])/.test(number)) return 'mastercard';
  if (/^3[47]/.test(number)) return 'amex';
  return 'unknown';
}

export function lookupBin(number: string): BinInfo {
  const exact = findTestCard(number);
  if (exact) return { brand: exact.brand, country: exact.country };
  const hit = BIN_TABLE.find((row) => number.startsWith(row.prefix));
  return { brand: brandOf(number), country: hit?.country ?? null };
}

export function summarizeCard(input: CardInput): CardSummary {
  const bin = lookupBin(input.number);
  return {
    brand: bin.brand,
    last4: input.number.slice(-4),
    bin: input.number.slice(0, 6),
    binCountry: bin.country,
  };
}
