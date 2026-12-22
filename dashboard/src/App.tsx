import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, formatAmount, type Overview, type Payment, percent, type PspOverview } from './api';

const MOCK_MODES: Array<{ value: string; label: string }> = [
  { value: 'normal', label: 'Normal' },
  { value: 'down', label: 'Down (connection refused)' },
  { value: 'rate_limited', label: 'Rate limited (429)' },
  { value: 'timeout_before_processing', label: 'Timeout, not processed' },
  { value: 'timeout_after_processing', label: 'Timeout, but charged' },
  { value: 'timeout_unresolved', label: 'Timeout, status unknown' },
];

const CIRCUIT_LABEL = { closed: 'Healthy', half_open: 'Recovering', open: 'Circuit open' } as const;

export function App() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [o, p] = await Promise.all([api.overview(), api.payments()]);
      setOverview(o);
      setPayments(p.data);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  const sendDemo = async () => {
    setBusy(true);
    try {
      await api.demo(15);
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const setMode = async (psp: string, mode: string) => {
    await api.setMock(psp, { mode });
    await refresh();
  };

  return (
    <div className="page">
      <header className="header">
        <div>
          <h1>PayRoute: Smart Payment Orchestration &amp; Routing Engine</h1>
          <p className="muted">Routing decisions and PSP health, refreshed every 3 seconds</p>
        </div>
        <button className="primary" onClick={sendDemo} disabled={busy}>
          {busy ? 'Sending…' : 'Send 15 test payments'}
        </button>
      </header>

      {error && <div className="banner">Cannot reach the API: {error}</div>}

      <section className="psps">
        {overview?.psps.map((psp) => <PspCard key={psp.id} psp={psp} onMode={setMode} />)}
      </section>

      <section className="panel">
        <h2>Recent payments</h2>
        {payments.length === 0 ? (
          <p className="muted empty">No payments yet. Send some test payments to see routing at work.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Amount</th>
                <th>Card</th>
                <th>Rule</th>
                <th>Attempts</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {payments.map((p) => (
                <Fragment key={p.id}>
                  <tr className="row" onClick={() => setOpen(open === p.id ? null : p.id)}>
                    <td className="muted">{new Date(p.createdAt).toLocaleTimeString()}</td>
                    <td className="num">{formatAmount(p.amount, p.currency)}</td>
                    <td>
                      {p.card.brand} ·{p.card.last4} <span className="muted">{p.card.binCountry ?? '??'}</span>
                    </td>
                    <td>{p.routing.rule}</td>
                    <td>
                      <div className="chain">
                        {p.attempts.map((a, i) => (
                          <Fragment key={a.id}>
                            {i > 0 && <span className="arrow">→</span>}
                            <span className={`chip ${a.status}`} title={a.errorMessage ?? undefined}>
                              {a.psp}
                            </span>
                          </Fragment>
                        ))}
                      </div>
                    </td>
                    <td>
                      <span className={`status ${p.status}`}>{p.status.replace('_', ' ')}</span>
                    </td>
                  </tr>
                  {open === p.id && (
                    <tr className="detail">
                      <td colSpan={6}>
                        <PaymentDetail payment={p} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {overview && (
        <section className="panel">
          <h2>Routing rules</h2>
          <ol className="rules">
            {overview.routing.rules.map((r) => (
              <li key={r.name}>
                <strong>{r.name}</strong> <span className="muted">{describeWhen(r.when)}</span>
                <div className="route">{r.route.join(' → ')}</div>
              </li>
            ))}
            <li>
              <strong>default</strong>
              <div className="route">{overview.routing.defaultRoute.join(' → ')}</div>
            </li>
          </ol>
        </section>
      )}
    </div>
  );
}

function PspCard({ psp, onMode }: { psp: PspOverview; onMode: (psp: string, mode: string) => void }) {
  const stats = psp.last24h;
  const window = psp.health.window;
  return (
    <article className="card">
      <div className="card-head">
        <h3>{psp.displayName}</h3>
        <span className={`badge ${psp.health.circuit}`}>{CIRCUIT_LABEL[psp.health.circuit]}</span>
      </div>
      <div className="metric">
        <span className="big">{percent(stats.successRate)}</span>
        <span className="muted">processed without infra error (24h)</span>
      </div>
      <Bar value={stats.successRate} />
      <dl className="facts">
        <dt>Issuer approval</dt>
        <dd>{percent(stats.approvalRate)}</dd>
        <dt>Attempts</dt>
        <dd>{stats.attempts}</dd>
        <dt>Infra failures, 15 min</dt>
        <dd>{window.infraFailure}</dd>
        <dt>Avg latency</dt>
        <dd>{stats.avgLatencyMs === null ? '–' : `${stats.avgLatencyMs} ms`}</dd>
      </dl>
      {psp.behavior ? (
        <label className="mock">
          <span className="muted">Simulate</span>
          <select value={psp.behavior.mode} onChange={(e) => onMode(psp.id, e.target.value)}>
            {MOCK_MODES.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="muted mock">Live sandbox</p>
      )}
    </article>
  );
}

function Bar({ value }: { value: number | null }) {
  return (
    <div className="bar" role="img" aria-label={percent(value)}>
      <div className="fill" style={{ width: `${(value ?? 0) * 100}%` }} />
    </div>
  );
}

function PaymentDetail({ payment }: { payment: Payment }) {
  return (
    <div className="detail-grid">
      <div>
        <h4>Routing decision</h4>
        <p className="muted">
          Rule <strong>{payment.routing.rule}</strong>, {payment.card.binCountry ?? 'unknown'} card, {payment.currency}
        </p>
        <ul className="plain">
          {payment.routing.candidates.map((c) => (
            <li key={c.psp}>
              <span className={c.eligible ? 'ok' : 'skip'}>{c.eligible ? '✓' : '✕'}</span> {c.psp}
              {c.reason && <span className="muted"> · {c.reason}</span>}
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h4>Attempts</h4>
        <ul className="plain">
          {payment.attempts.map((a) => (
            <li key={a.id}>
              <span className={`chip ${a.status}`}>{a.psp}</span> {a.status}
              {a.latencyMs !== null && <span className="muted"> · {a.latencyMs} ms</span>}
              {a.resolvedBy === 'status_check' && <span className="muted"> · resolved by status check</span>}
              {a.errorCode && <div className="muted small">{a.errorCode}: {a.errorMessage}</div>}
            </li>
          ))}
        </ul>
        <p className="muted small mono">{payment.id}</p>
      </div>
    </div>
  );
}

function describeWhen(when: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(when.currencies)) parts.push(`currency ${when.currencies.join('/')}`);
  if (Array.isArray(when.binCountries)) parts.push(`card from ${when.binCountries.join('/')}`);
  if (Array.isArray(when.cardBrands)) parts.push(`brand ${when.cardBrands.join('/')}`);
  if (typeof when.minAmount === 'number') parts.push(`amount ≥ ${when.minAmount}`);
  if (typeof when.maxAmount === 'number') parts.push(`amount ≤ ${when.maxAmount}`);
  return parts.join(', ');
}
