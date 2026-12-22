export type Circuit = 'closed' | 'open' | 'half_open';

export interface PspOverview {
  id: string;
  displayName: string;
  mode: 'sandbox' | 'simulated';
  behavior: { mode: string; latencyMs: number; failureRate: number } | null;
  health: {
    circuit: Circuit;
    consecutiveFailures: number;
    window: { success: number; decline: number; infraFailure: number; total: number; avgLatencyMs: number | null };
  };
  last24h: {
    attempts: number;
    authorized: number;
    declined: number;
    failed: number;
    unknown: number;
    requiresAction: number;
    successRate: number | null;
    approvalRate: number | null;
    avgLatencyMs: number | null;
  };
}

export interface RoutingRule {
  name: string;
  when: Record<string, unknown>;
  route: string[];
}

export interface Overview {
  psps: PspOverview[];
  routing: { rules: RoutingRule[]; defaultRoute: string[] };
}

export interface Attempt {
  id: string;
  psp: string;
  status: string;
  pspReference: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  latencyMs: number | null;
  resolvedBy: string | null;
}

export interface Payment {
  id: string;
  status: string;
  amount: number;
  currency: string;
  captureMethod: string;
  psp: string | null;
  error: { code: string; message: string } | null;
  card: { brand: string; last4: string; binCountry: string | null };
  routing: { rule: string; candidates: { psp: string; eligible: boolean; reason?: string }[]; order: string[] };
  attempts: Attempt[];
  createdAt: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

export const api = {
  overview: () => request<Overview>('/internal/overview'),
  payments: () => request<{ data: Payment[] }>('/internal/payments?limit=40'),
  demo: (count: number) => request('/internal/demo', { method: 'POST', body: JSON.stringify({ count }) }),
  setMock: (psp: string, body: Record<string, unknown>) =>
    request(`/internal/mock/${psp}`, { method: 'POST', body: JSON.stringify(body) }),
};

const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'VND']);

export function formatAmount(amount: number, currency: string): string {
  const value = ZERO_DECIMAL.has(currency) ? amount : amount / 100;
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value);
}

export function percent(value: number | null): string {
  return value === null ? '–' : `${(value * 100).toFixed(1)}%`;
}
