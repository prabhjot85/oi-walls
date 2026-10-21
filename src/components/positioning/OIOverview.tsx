import type { StrikeRow } from '../../types/options'
import { formatShares } from '../../utils/format'

export function OIOverview({ strikes, spot, hasBaseline }: { strikes: StrikeRow[]; spot: number; hasBaseline: boolean }) {
  const callOi = strikes.reduce((sum, row) => sum + (row.call?.oi ?? 0), 0)
  const putOi = strikes.reduce((sum, row) => sum + (row.put?.oi ?? 0), 0)
  const callChange = strikes.reduce((sum, row) => sum + (row.call?.deltaOi ?? 0), 0)
  const putChange = strikes.reduce((sum, row) => sum + (row.put?.deltaOi ?? 0), 0)
  const pcr = callOi ? putOi / callOi : undefined
  const callTop = [...strikes].filter((row) => row.call).sort((a, b) => (b.call?.oi ?? 0) - (a.call?.oi ?? 0)).slice(0, 3)
  const putTop = [...strikes].filter((row) => row.put).sort((a, b) => (b.put?.oi ?? 0) - (a.put?.oi ?? 0)).slice(0, 3)
  return <section className="oi-overview">
    <div className="volatility-heading"><div><strong>Open interest map</strong><span>Selected expiry · {strikes.length} strikes</span></div><span className="context-pill">Descriptive</span></div>
    <div className="oi-metrics">
      <article><small>Put / call OI ratio</small><strong>{pcr?.toFixed(2) ?? '—'}</strong><span>OI within the displayed strike range</span></article>
      <article><small>Call ΔOI</small><strong>{hasBaseline ? formatShares(callChange) : '—'}</strong><span>Selected comparison baseline</span></article>
      <article><small>Put ΔOI</small><strong>{hasBaseline ? formatShares(putChange) : '—'}</strong><span>Selected comparison baseline</span></article>
    </div>
    <div className="oi-levels">
      <div><strong>Largest call OI</strong>{callTop.map((row) => <span key={row.strike} className={row.strike >= spot ? 'oi-call' : ''}>{row.strike.toLocaleString('en-IN')} · {formatShares(row.call!.oi)}</span>)}</div>
      <div><strong>Largest put OI</strong>{putTop.map((row) => <span key={row.strike} className={row.strike <= spot ? 'oi-put' : ''}>{row.strike.toLocaleString('en-IN')} · {formatShares(row.put!.oi)}</span>)}</div>
    </div>
    <p className="context-caveat">PCR and high-OI strikes are chain context, not guaranteed support/resistance. The ratio covers the displayed strikes and selected expiry only.</p>
  </section>
}
