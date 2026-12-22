import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { PspAdapter } from '../adapters/types.js';
import type { HealthStore } from '../health/health.js';
import type { CardSummary, PspId, RoutingCandidate, RoutingDecision } from '../domain/types.js';

/**
 * Rule-based routing. Rules are checked in order and the first match gives
 * the PSP preference list; the default route applies when none match. Each
 * PSP in the list is then filtered by what it supports and by its health.
 */

const ruleSchema = z.object({
  name: z.string().min(1),
  when: z
    .object({
      currencies: z.array(z.string().length(3)).optional(),
      binCountries: z.array(z.string().length(2)).optional(),
      cardBrands: z.array(z.string()).optional(),
      minAmount: z.number().int().nonnegative().optional(),
      maxAmount: z.number().int().positive().optional(),
    })
    .strict(),
  route: z.array(z.string().min(1)).min(1),
});

export const routingConfigSchema = z.object({
  rules: z.array(ruleSchema),
  defaultRoute: z.array(z.string().min(1)).min(1),
});

export type RoutingRule = z.infer<typeof ruleSchema>;
export type RoutingConfig = z.infer<typeof routingConfigSchema>;

export interface RoutingInput {
  amount: number;
  currency: string;
  card: CardSummary;
}

export function loadRoutingConfig(path: string): RoutingConfig {
  return routingConfigSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function ruleMatches(rule: RoutingRule, input: RoutingInput): boolean {
  const { when } = rule;
  if (when.currencies && !when.currencies.includes(input.currency)) return false;
  if (when.binCountries && (!input.card.binCountry || !when.binCountries.includes(input.card.binCountry))) return false;
  if (when.cardBrands && !when.cardBrands.includes(input.card.brand)) return false;
  if (when.minAmount !== undefined && input.amount < when.minAmount) return false;
  if (when.maxAmount !== undefined && input.amount > when.maxAmount) return false;
  return true;
}

export class Router {
  constructor(
    private config: RoutingConfig,
    private readonly adapters: ReadonlyMap<PspId, PspAdapter>,
    private readonly health: HealthStore,
  ) {}

  get rules(): RoutingConfig {
    return this.config;
  }

  async decide(input: RoutingInput): Promise<RoutingDecision> {
    const rule = this.config.rules.find((r) => ruleMatches(r, input));
    const route = rule?.route ?? this.config.defaultRoute;

    const candidates: RoutingCandidate[] = [];
    const healthy: PspId[] = [];
    const halfOpen: PspId[] = [];
    const circuitOpen: PspId[] = [];

    for (const psp of new Set(route)) {
      const adapter = this.adapters.get(psp);
      if (!adapter) {
        candidates.push({ psp, eligible: false, reason: 'not configured' });
        continue;
      }
      if (!adapter.supportsCurrency(input.currency)) {
        candidates.push({ psp, eligible: false, reason: `does not support ${input.currency}` });
        continue;
      }
      const health = await this.health.get(psp);
      if (health.circuit === 'open') {
        circuitOpen.push(psp);
        candidates.push({ psp, eligible: false, reason: `circuit open after ${health.consecutiveFailures} failures` });
      } else if (health.circuit === 'half_open') {
        // Recovering PSPs go after healthy ones, so they get probed without
        // putting the first attempt of every payment at risk.
        halfOpen.push(psp);
        candidates.push({ psp, eligible: true, reason: 'circuit half-open, probing' });
      } else {
        healthy.push(psp);
        candidates.push({ psp, eligible: true });
      }
    }

    let order = [...healthy, ...halfOpen];
    if (order.length === 0 && circuitOpen.length > 0) {
      // Fail open: a payment that might work beats a certain refusal.
      order = circuitOpen;
      for (const c of candidates) {
        if (circuitOpen.includes(c.psp)) {
          c.eligible = true;
          c.reason = 'all circuits open, trying anyway';
        }
      }
    }

    return { rule: rule?.name ?? 'default', candidates, order };
  }
}
