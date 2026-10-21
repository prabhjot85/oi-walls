import { useMemo } from 'react'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'
import { buildPositioningSnapshot } from '../../engine/classify'
import { formatCr } from '../../utils/format'

function indiaTime(at: string): string {
  return new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
}

type Direction = 'bullish' | 'bearish' | 'neutral'

export function ConfirmationPanel({ history }: { history: RecordedQuoteSnapshot[] }) {
  const series = useMemo(() => {
    const opening = history.find(({ at }) => indiaTime(at) >= '09:15' && indiaTime(at) <= '09:20')
    if (!opening) return { rows: [], opening: null, current: null }
    const openKeys = new Map(opening.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
    const rows = history.filter(({ at }) => at >= opening.at).map((frame) => {
      const legs = frame.legs.map((leg) => {
        const base = openKeys.get(`${leg.strike}:${leg.optionType}`)
        return { ...leg, prevOi: base?.oi ?? leg.oi, prevLtp: base?.ltp ?? leg.ltp, comparisonAvailable: Boolean(base) }
      })
      const snapshot = buildPositioningSnapshot(legs, frame.spot)
      return {
        at: frame.at,
        time: indiaTime(frame.at),
        spot: frame.spot,
        spotMovePct: opening.spot ? (frame.spot - opening.spot) / opening.spot * 100 : 0,
        initiated: snapshot.summary.initiatedCr,
        direction: snapshot.verdict as Direction,
        coverage: snapshot.summary.readPct,
      }
    })
    const current = rows.at(-1) ?? null
    const spotMovePct = current && opening.spot ? (current.spot - opening.spot) / opening.spot * 100 : 0
    const priceDirection: Direction | 'flat' = spotMovePct > 0.05 ? 'bullish' : spotMovePct < -0.05 ? 'bearish' : 'flat'
    const aligned = current && priceDirection !== 'flat' && current.direction !== 'neutral'
      ? (current.direction === priceDirection ? 'aligned' : 'diverging')
      : 'mixed'
    const recent = rows.slice(-5)
    const persistence = current ? recent.filter((row) => row.direction === current.direction).length : 0
    return { rows, opening, current, spotMovePct, priceDirection, aligned, persistence }
  }, [history])

  if (!series.opening || !series.current) return <section className="confirmation-panel"><strong>Price and positioning confirmation</strong><p className="context-empty">No saved 09:15–09:20 opening capture is available. A since-open timeline needs that baseline.</p></section>

  const current = series.current
  const alignedLabel = series.aligned === 'aligned' ? 'Price and positioning aligned'
    : series.aligned === 'diverging' ? 'Price and positioning diverging' : 'Mixed / near-flat'
  const directionLabel = current.direction[0].toUpperCase() + current.direction.slice(1)
  const chart = { width: 900, height: 260, left: 64, right: 68, top: 12, bottom: 28 }
  const plotWidth = chart.width - chart.left - chart.right
  const plotHeight = chart.height - chart.top - chart.bottom
  const spotValues = series.rows.map((row) => row.spotMovePct)
  const spotMin = Math.min(...spotValues)
  const spotMax = Math.max(...spotValues)
  const spotPad = Math.max((spotMax - spotMin) * 0.08, 0.01)
  const ySpotMin = spotMin - spotPad
  const ySpotMax = spotMax + spotPad
  const deltaValues = series.rows.map((row) => row.initiated)
  const deltaMin = Math.min(0, ...deltaValues)
  const deltaMax = Math.max(0, ...deltaValues)
  const deltaPad = Math.max((deltaMax - deltaMin) * 0.08, 1)
  const yDeltaMin = deltaMin - deltaPad
  const yDeltaMax = deltaMax + deltaPad
  const x = (index: number) => chart.left + (series.rows.length < 2 ? 0 : index / (series.rows.length - 1) * plotWidth)
  const ySpot = (value: number) => chart.top + (ySpotMax - value) / (ySpotMax - ySpotMin) * plotHeight
  const yDelta = (value: number) => chart.top + (yDeltaMax - value) / (yDeltaMax - yDeltaMin) * plotHeight
  const spotPath = series.rows.map((row, index) => `${index ? 'L' : 'M'} ${x(index).toFixed(1)} ${ySpot(row.spotMovePct).toFixed(1)}`).join(' ')
  const deltaPath = series.rows.map((row, index) => `${index ? 'L' : 'M'} ${x(index).toFixed(1)} ${yDelta(row.initiated).toFixed(1)}`).join(' ')

  return <section className="confirmation-panel">
    <div className="volatility-heading"><div><strong>Price and positioning confirmation</strong><span>One-minute samples · playhead {current.time} IST · compared with opening capture {indiaTime(series.opening.at)}</span></div><span className={`confirmation-pill ${series.aligned}`}>{alignedLabel}</span></div>
    <div className="confirmation-metrics">
      <article><small>Spot since open</small><strong className={series.spotMovePct >= 0 ? 'positive' : 'negative'}>{series.spotMovePct > 0 ? '+' : ''}{series.spotMovePct.toFixed(2)}%</strong><span>{current.spot.toLocaleString('en-IN')} · ±0.05% treated as near-flat</span></article>
      <article><small>Initiated direction</small><strong className={current.direction === 'bullish' ? 'positive' : current.direction === 'bearish' ? 'negative' : ''}>{directionLabel}</strong><span>{formatCr(current.initiated)} Cr · {current.coverage}% classified</span></article>
      <article><small>Same direction · last 5 captures</small><strong>{series.persistence}/5</strong><span>{series.rows.length < 5 ? 'Early sample; fewer than five points' : `Current read is ${series.persistence} of the last 5 captures`}</span></article>
    </div>
    {current.coverage < 50 && <p className="context-caveat">Low classified coverage: less than half of the observed OI change has a premium-based category. Treat the direction summary cautiously.</p>}
    <div className="confirmation-chart-wrap">
      {series.rows.length < 2 ? <p className="context-empty">The chart appears after at least two captures from the opening baseline.</p> : <svg className="confirmation-chart" viewBox={`0 0 ${chart.width} ${chart.height}`} role="img" aria-label="NIFTY spot and since-open initiated delta on a shared time axis">
        {[0, 1, 2, 3, 4].map((tick) => {
          const fraction = tick / 4
          const y = chart.top + fraction * plotHeight
          const spotValue = ySpotMax - fraction * (ySpotMax - ySpotMin)
          const deltaValue = yDeltaMax - fraction * (yDeltaMax - yDeltaMin)
          return <g key={tick}><line x1={chart.left} x2={chart.width - chart.right} y1={y} y2={y} stroke="#263640" strokeDasharray="3 4" />
            <text x={chart.left - 8} y={y + 4} textAnchor="end" fill="#62caba" fontSize="11">{spotValue.toFixed(2)}%</text>
            <text x={chart.width - chart.right + 8} y={y + 4} textAnchor="start" fill="#8fa6ff" fontSize="11">{deltaValue.toFixed(0)}</text></g>
        })}
        <line x1={chart.left} x2={chart.width - chart.right} y1={yDelta(0)} y2={yDelta(0)} stroke="#65757e" />
        <path d={spotPath} fill="none" stroke="#54c5b4" strokeWidth="2.2" vectorEffect="non-scaling-stroke" />
        <path d={deltaPath} fill="none" stroke="#7e9bff" strokeWidth="2.2" vectorEffect="non-scaling-stroke" />
        {series.rows.map((row, index) => <circle key={row.at} cx={x(index)} cy={ySpot(row.spotMovePct)} r="2.6" fill="#54c5b4"><title>{row.time} IST · spot {row.spot.toLocaleString('en-IN')} ({row.spotMovePct > 0 ? '+' : ''}{row.spotMovePct.toFixed(2)}% from open) · initiated {row.initiated.toFixed(1)} Cr</title></circle>)}
        {[0, 0.25, 0.5, 0.75, 1].map((fraction) => {
          const index = Math.round(fraction * (series.rows.length - 1))
          return <text key={fraction} x={x(index)} y={chart.height - 6} textAnchor={fraction === 0 ? 'start' : fraction === 1 ? 'end' : 'middle'} fill="#91a1aa" fontSize="11">{series.rows[index]?.time}</text>
        })}
        <text x="2" y={chart.top + plotHeight / 2} transform={`rotate(-90 12 ${chart.top + plotHeight / 2})`} fill="#62caba" fontSize="10">Spot change (%)</text>
        <text x={chart.width - 3} y={chart.top + plotHeight / 2} transform={`rotate(90 ${chart.width - 12} ${chart.top + plotHeight / 2})`} fill="#8fa6ff" fontSize="10">Initiated (Cr)</text>
      </svg>}
    </div>
    <div className="confirmation-legend"><span><i className="spot-legend" /> NIFTY spot</span><span><i className="position-legend" /> Since-open initiated delta (Cr)</span></div>
    <p className="context-caveat">“Aligned” means only that the sign of price movement and the positioning classification agree, using a small near-flat band; it is not a probability or trade signal. The chart’s axes use percent from open and Cr, so their line heights are not directly comparable. No VWAP is shown because this capture stores spot, not underlying traded volume.</p>
  </section>
}
