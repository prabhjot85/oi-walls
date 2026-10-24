import { useMemo } from 'react'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'
import { getAllRollingWindowReadings, type RollingWindowKey } from '../../engine/timeframeAnalysis'

type Direction = 'bullish' | 'bearish' | 'no_consensus' | 'unavailable'

interface SignalResearchPanelProps {
  snapshots: RecordedQuoteSnapshot[]
  activeIndex: number
  symbol?: string
}

const WINDOW_KEYS: RollingWindowKey[] = ['last_5m', 'last_15m', 'last_30m']
const WINDOW_LABELS: Record<RollingWindowKey, string> = {
  last_5m: '5m',
  last_15m: '15m',
  last_30m: '30m',
}
const FORWARD_MINUTES = [5, 15, 30] as const

function inferConsensus(readings: Record<RollingWindowKey, { verdict: string | null }>) {
  const counts = { bullish: 0, bearish: 0, neutral: 0 }
  let available = 0
  for (const key of WINDOW_KEYS) {
    const verdict = readings[key].verdict
    if (!verdict) continue
    available += 1
    if (verdict === 'bullish') counts.bullish += 1
    else if (verdict === 'bearish') counts.bearish += 1
    else counts.neutral += 1
  }
  const direction: Direction = counts.bullish >= 2 ? 'bullish'
    : counts.bearish >= 2 ? 'bearish'
      : available < 2 ? 'unavailable' : 'no_consensus'
  return { direction, counts, available }
}

function formatMove(points: number | null, spotAtSignal: number): string {
  if (points === null) return 'Pending / unavailable'
  const percent = (points / spotAtSignal) * 100
  const prefix = points > 0 ? '+' : ''
  return `${prefix}${points.toFixed(1)} pt (${prefix}${percent.toFixed(2)}%)`
}

export function SignalResearchPanel({ snapshots, activeIndex, symbol = 'NIFTY' }: SignalResearchPanelProps) {
  const analysis = useMemo(() => {
    const rolling = snapshots.map((_, index) => getAllRollingWindowReadings(snapshots, index))
    const consensus = rolling.map(inferConsensus)
    const current = consensus[activeIndex]
    let persistenceStart = activeIndex
    if (current && (current.direction === 'bullish' || current.direction === 'bearish')) {
      while (persistenceStart > 0) {
        const previous = persistenceStart - 1
        const gapMs = Date.parse(snapshots[persistenceStart].at) - Date.parse(snapshots[previous].at)
        if (gapMs > 150_000 || consensus[previous].direction !== current.direction) break
        persistenceStart = previous
      }
    }

    const events = [] as Array<{
      index: number
      at: string
      direction: 'bullish' | 'bearish'
      counts: { bullish: number; bearish: number; neutral: number }
      spot: number
      after: Record<number, number | null>
      afterGap: boolean
    }>
    for (let index = 0; index < snapshots.length; index += 1) {
      const reading = consensus[index]
      if (reading.direction !== 'bullish' && reading.direction !== 'bearish') continue
      const previousGap = index > 0 && Date.parse(snapshots[index].at) - Date.parse(snapshots[index - 1].at) > 150_000
      if (index > 0 && consensus[index - 1].direction === reading.direction && !previousGap) continue
      const after: Record<number, number | null> = {}
      for (const minutes of FORWARD_MINUTES) {
        const target = Date.parse(snapshots[index].at) + minutes * 60_000
        const resultIndex = snapshots.findIndex((point, candidate) => candidate > index && Date.parse(point.at) >= target)
        if (resultIndex < 0 || Date.parse(snapshots[resultIndex].at) - target > 120_000) {
          after[minutes] = null
        } else {
          after[minutes] = snapshots[resultIndex].spot - snapshots[index].spot
        }
      }
      events.push({
        index,
        at: snapshots[index].at,
        direction: reading.direction,
        counts: reading.counts,
        spot: snapshots[index].spot,
        after,
        afterGap: Boolean(previousGap),
      })
    }
    return { rolling, consensus, current, persistenceStart, events }
  }, [snapshots, activeIndex])

  if (snapshots.length < 2 || !analysis.current) return null

  const { current } = analysis
  const readingName = current.direction === 'unavailable' ? 'Insufficient data'
    : current.direction === 'no_consensus' ? 'No clear consensus' : current.direction
  const agreed = current.direction === 'bullish' ? current.counts.bullish
    : current.direction === 'bearish' ? current.counts.bearish : 0
  const heldMinutes = Math.max(0, Math.round((Date.parse(snapshots[activeIndex].at) - Date.parse(snapshots[analysis.persistenceStart].at)) / 60_000))
  const heldCaptures = activeIndex - analysis.persistenceStart + 1
  const tableEvents = analysis.events.slice(-10).reverse()

  return (
    <section className="signal-research-panel" aria-label="Positioning agreement and historical follow-through">
      <div className="signal-agreement-row">
        <div className={`signal-consensus ${current.direction}`}>
          <span className="signal-kicker">Rolling-window agreement · 5m / 15m / 30m</span>
          <strong>{readingName}</strong>
          <span>{current.direction === 'bullish' || current.direction === 'bearish'
            ? `${agreed}/3 windows agree · held ${heldMinutes} min across ${heldCaptures} captures`
            : `${current.counts.bullish} bullish · ${current.counts.bearish} bearish · ${current.counts.neutral} neutral · ${current.available}/3 available`}</span>
        </div>
        <div className="signal-window-statuses">
          {WINDOW_KEYS.map((key) => {
            const reading = analysis.rolling[activeIndex][key]
            return <div key={key} className={`signal-window-status ${reading.verdict ?? 'unavailable'}`}>
              <span>{WINDOW_LABELS[key]}</span><strong>{reading.verdict ?? '—'}</strong>
            </div>
          })}
        </div>
      </div>
      <details className="followthrough-details">
        <summary>Historical follow-through · next 5 / 15 / 30 min ({analysis.events.length} consensus changes)</summary>
        <p className="followthrough-note">Research view: each row is the first capture with at least 2 of 3 rolling windows in agreement. Values show {symbol} spot movement after that capture, not option P&amp;L. Pending horizons and gaps are left blank.</p>
        {tableEvents.length === 0 ? <div className="followthrough-empty">No bullish or bearish 2-of-3 consensus changes in this session yet.</div> : (
          <div className="followthrough-table-wrap">
            <table className="followthrough-table">
              <thead><tr><th>Time</th><th>Signal</th><th>Spot</th>{FORWARD_MINUTES.map((minutes) => <th key={minutes}>+{minutes}m</th>)}</tr></thead>
              <tbody>{tableEvents.map((event) => <tr key={`${event.at}-${event.direction}`}>
                <td>{new Date(event.at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })}{event.afterGap && <span className="followthrough-gap" title="Previous capture was more than 2.5 minutes earlier"> · gap</span>}</td>
                <td className={`followthrough-direction ${event.direction}`}>{event.direction} · {event.direction === 'bullish' ? event.counts.bullish : event.counts.bearish}/3</td>
                <td>{event.spot.toLocaleString('en-IN', { maximumFractionDigits: 2 })}</td>
                {FORWARD_MINUTES.map((minutes) => {
                  const move = event.after[minutes]
                  const favorable = move === null ? null : event.direction === 'bullish' ? move >= 0 : move <= 0
                  return <td key={minutes} className={favorable === null ? 'pending' : favorable ? 'favorable' : 'unfavorable'}>{formatMove(move, event.spot)}</td>
                })}
              </tr>)}</tbody>
            </table>
          </div>
        )}
        {analysis.events.length > 10 && <div className="followthrough-note">Showing the 10 most recent consensus changes for this session.</div>}
      </details>
    </section>
  )
}
