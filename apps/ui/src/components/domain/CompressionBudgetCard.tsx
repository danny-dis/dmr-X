import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/primitives/Button';
import { Card } from '@/components/primitives/Card';
import { compressionStudioClient } from '@/lib/compression-studio-client';
import type { BudgetMeasurement } from '@/types/compression-studio';

const number = (value: number | null) => value === null ? 'Unknown' : value.toLocaleString();
const date = (value: number | null) => value === null ? 'Unknown' : new Date(value).toLocaleString();

function MeasurementTable({ rows, caption }: { rows: BudgetMeasurement[]; caption: string }) {
  return <div className="overflow-x-auto">
    <table className="w-full text-left text-sm">
      <caption className="text-left text-fg-muted mb-2">{caption}</caption>
      <thead><tr className="border-b border-border">
        <th scope="col" className="p-2">Provider / scope</th>
        <th scope="col" className="p-2">Unit</th>
        <th scope="col" className="p-2">Remaining / limit</th>
        <th scope="col" className="p-2">State / source</th>
        <th scope="col" className="p-2">Reset / observed</th>
      </tr></thead>
      <tbody>{rows.map(row => <tr key={row.id} className="border-b border-border">
        <th scope="row" className="p-2 font-normal">{row.providerId}<br />{row.scope} · {row.modelCount} models</th>
        <td className="p-2">{row.unit}</td>
        <td className="p-2">{number(row.remaining)} / {number(row.limit)}</td>
        <td className="p-2">{row.state}<br />{row.source}</td>
        <td className="p-2">{date(row.resetAtMs)}<br />{date(row.observedAtMs)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function CompressionBudgetCard() {
  const query = useQuery({ queryKey: ['compression-studio', 'budget-facts'],
    queryFn: compressionStudioClient.budgets, staleTime: 0, refetchInterval: 60_000, retry: false });
  const data = query.data;
  return <Card padding="md" className="space-y-4 min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-base font-semibold text-fg">Free-tier budgets &amp; risk</h2>
      <Button size="sm" variant="secondary" loading={query.isFetching} onClick={() => void query.refetch()}>Refresh facts</Button>
    </div>
    <p className="text-sm text-fg-muted">
      Monthly entitlement: Unknown. Catalog budgets are planning estimates, not account allowances.
      Equal rate limits do not establish a shared pool. Unknown prices, missing limits and keyless access do not mean free or uncapped.
      Terms and account eligibility are unverified; review provider terms before production use.
    </p>
    {query.isLoading && <p role="status">Loading budget facts…</p>}
    {query.isError && <p role="alert">Budget facts unavailable: {query.error.message}. Refresh to retry; no entitlement was assumed.</p>}
    {data && !query.isError && <>
      <p className="text-xs text-fg-muted">Snapshot: {date(data.generatedAtMs)}. This view does not reserve capacity or guarantee routing admission.</p>
      {data.truncated && <p role="status">Partial snapshot: the bounded query omitted additional rows. No aggregate entitlement is shown.</p>}
      {data.providers.length === 0 ? <p role="status">No classified provider models are available. Entitlement and pooling remain unknown.</p> :
        <div className="overflow-x-auto"><table className="w-full text-left text-sm">
          <caption className="text-left text-fg-muted mb-2">Provider facts (catalog / runtime; no legal or pricing verification)</caption>
          <thead><tr className="border-b border-border">
            <th scope="col" className="p-2">Provider</th><th scope="col" className="p-2">Free-tier evidence</th>
            <th scope="col" className="p-2">Monthly token estimate</th><th scope="col" className="p-2">Pooling / terms risk</th>
          </tr></thead>
          <tbody>{data.providers.map(provider => <tr key={provider.id} className="border-b border-border">
            <th scope="row" className="p-2 font-normal">{provider.name}<br />{provider.modelCount} models · {provider.healthy ? 'Health flag: healthy' : 'Health flag: unhealthy'}</th>
            <td className="p-2">{provider.freeTier === 'catalog-listed' ? 'Catalog lists a free tier' : provider.freeTier === 'not-listed' ? 'Not listed in catalog' : 'Unknown'}<br />Account eligibility unverified</td>
            <td className="p-2">{number(provider.monthlyTokenEstimate)}<br />{provider.monthlyTokenEstimate === null ? 'Not an uncapped allowance' : 'Largest model estimate only; not additive'}</td>
            <td className="p-2">{provider.pooling === 'unknown' ? 'Pool identity unknown' : 'Explicit runtime pool IDs observed'}<br />Terms risk: unverified</td>
          </tr>)}</tbody>
        </table></div>}
      <section aria-label="Observed quota pools" className="space-y-2">
        <h3 className="font-semibold text-sm">Observed quota pools</h3>
        <p className="text-xs text-fg-muted">Only explicit runtime identities are grouped, separately by unit, scope and reset window. Shared measurements use the minimum remaining balance, never the sum. Concurrency is an administrative limit, not a free-token allowance. Stale balances are withheld.</p>
        {data.pools.length ? <MeasurementTable rows={data.pools} caption="Explicit pools — not a monthly entitlement total" /> :
          <p role="status" className="text-sm">No authoritative pool identity was observed. Model budgets are not pooled by guessing from RPM or TPM.</p>}
      </section>
      {data.unpooledObservations.length > 0 && <details>
        <summary className="cursor-pointer text-sm">Unpooled observations ({data.unpooledObservations.length}) — do not add these balances</summary>
        <MeasurementTable rows={data.unpooledObservations} caption="Response/tuple measurements; upstream sharing is unknown" />
      </details>}
    </>}
  </Card>;
}
