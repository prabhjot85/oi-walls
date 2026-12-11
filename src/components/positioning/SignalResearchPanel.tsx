import { useMemo } from 'react'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'
import { getAllRollingWindowReadings, type RollingWindowKey } from '../../engine/timeframeAnalysis'
import type { SinceOpenFlowSnapshot } from '../../engine/sinceOpenFlow'

type Direction = 'bullish' | 'bearish' | 'no_consensus' | 'unavailable'

interface SignalResearchPanelProps {
  snapshots: RecordedQuoteSnapshot[]
  activeIndex: number
  sinceOpenFlows: Array<SinceOpenFlowSnapshot | null>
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

export function SignalResearchPanel({ snapshots, activeIndex, sinceOpenFlows, symbol = 'NIFTY' }: SignalResearchPanelProps) {
  // This session-wide analysis is replay independent. Keep it out of the activeIndex
  // dependency so stepping the replay only updates the selected-minute readout.
  const analysis = useMemo(() => {
    const rolling = snapshots.map((_, index) => getAllRollingWindowReadings(snapshots, index))
    const consensus = rolling.map(inferConsensus)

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
        let low = index + 1
        let high = snapshots.length - 1
        let resultIndex = -1
        while (low <= high) {
          const middle = (low + high) >>> 1
          if (Date.parse(snapshots[middle].at) >= target) {
            resultIndex = middle
            high = middle - 1
          } else low = middle + 1
        }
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
    return { rolling, consensus, events }
  }, [snapshots])

  const current = analysis.consensus[activeIndex]
  const persistenceStart = useMemo(() => {
    if (!current || (current.direction !== 'bullish' && current.direction !== 'bearish')) return activeIndex
    let start = activeIndex
    while (start > 0) {
      const previous = start - 1
      const gapMs = Date.parse(snapshots[start]!.at) - Date.parse(snapshots[previous]!.at)
      if (gapMs > 150_000 || analysis.consensus[previous]!.direction !== current.direction) break
      start = previous
    }
    return start
  }, [activeIndex, analysis.consensus, current, snapshots])

  const deltaTrends = useMemo(() => [15, 20].map((minutes) => {
    const endpoint = snapshots[activeIndex]
    if (!endpoint) return { minutes, slopeCrPerMinute: null, spotPct: null, samples: 0 }
    const endAt = Date.parse(endpoint.at)
    const startAt = endAt - minutes * 60_000
    let low = 0
    let high = activeIndex
    while (low < high) {
      const middle = (low + high) >>> 1
      if (Date.parse(snapshots[middle]!.at) < startAt) low = middle + 1
      else high = middle
    }
    const indices = [] as Array<{ snapshot: RecordedQuoteSnapshot; index: number }>
    for (let index = low; index <= activeIndex; index += 1) indices.push({ snapshot: snapshots[index]!, index })
    const first = indices[0]
    const previous = first ? snapshots[first.index - 1] : null
    if (!first || !previous || Date.parse(first.snapshot.at) - Date.parse(previous.at) > 120_000
      || endAt - Date.parse(first.snapshot.at) < minutes * 60_000 - 120_000
      || indices.length < Math.floor(minutes * 1.2)) {
      return { minutes, slopeCrPerMinute: null, spotPct: null, samples: indices.length }
    }
    const points = indices.map(({ snapshot, index }) => ({
      x: (Date.parse(snapshot.at) - startAt) / 60_000,
      y: sinceOpenFlows[index]?.initiatedCr,
      readPct: sinceOpenFlows[index]?.readPct ?? 0,
    }))
    if (points.some((point) => point.y === undefined || point.readPct < 70)
      || points.some((_, i) => i > 0 && Date.parse(indices[i]!.snapshot.at) - Date.parse(indices[i - 1]!.snapshot.at) > 120_000)) {
      return { minutes, slopeCrPerMinute: null, spotPct: null, samples: points.length }
    }
    const meanX = points.reduce((sum, point) => sum + point.x, 0) / points.length
    const meanY = points.reduce((sum, point) => sum + point.y!, 0) / points.length
    const denominator = points.reduce((sum, point) => sum + (point.x - meanX) ** 2, 0)
    const slopeCrPerMinute = denominator > 0
      ? points.reduce((sum, point) => sum + (point.x - meanX) * (point.y! - meanY), 0) / denominator
      : null
    const spotPct = previous.spot > 0 ? (endpoint.spot / previous.spot - 1) * 100 : null
    return { minutes, slopeCrPerMinute, spotPct, samples: points.length }
  }), [snapshots, activeIndex, sinceOpenFlows])

  if (snapshots.length < 2 || !current) return null

  const readingName = current.direction === 'unavailable' ? 'Insufficient data'
    : current.direction === 'no_consensus' ? 'No clear consensus' : current.direction
  const agreed = current.direction === 'bullish' ? current.counts.bullish
    : current.direction === 'bearish' ? current.counts.bearish : 0
  const heldMinutes = Math.max(0, Math.round((Date.parse(snapshots[activeIndex].at) - Date.parse(snapshots[persistenceStart].at)) / 60_000))
  const heldCaptures = activeIndex - persistenceStart + 1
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
            const reading = analysis.rolling[activeIndex]![key]
            return <div key={key} className={`signal-window-status ${reading.verdict ?? 'unavailable'}`}>
              <span>{WINDOW_LABELS[key]}</span><strong>{reading.verdict ?? '—'}</strong>
            </div>
          })}
        </div>
      </div>
      <div className="delta-trend-research" aria-label="Initiated delta trend over 15 and 20 minutes">
        <div className="delta-trend-heading"><strong>Initiated delta trend</strong><span>Linear slope over recent cumulative-flow readings · research view</span></div>
        <div className="delta-trend-cards">{deltaTrends.map((trend) => {
          const direction = trend.slopeCrPerMinute === null ? 'unavailable' : trend.slopeCrPerMinute > 0 ? 'rising' : trend.slopeCrPerMinute < 0 ? 'falling' : 'flat'
          return <article className={`delta-trend-card ${direction}`} key={trend.minutes}>
            <span>{trend.minutes} min</span>
            <strong>{trend.slopeCrPerMinute === null ? 'Insufficient data' : `${direction} · ${trend.slopeCrPerMinute > 0 ? '+' : ''}${trend.slopeCrPerMinute.toLocaleString('en-IN', { maximumFractionDigits: 0 })} Cr/min`}</strong>
            <small>{trend.spotPct === null ? 'Spot comparison unavailable' : `Spot ${trend.spotPct > 0 ? '+' : ''}${trend.spotPct.toFixed(2)}% over same window`} · {trend.samples} captures</small>
          </article>
        })}</div>
        <p className="delta-trend-note">Rising/falling describes the recent delta path, not a bullish/bearish forecast. Same-window spot movement is shown for comparison; predictive value is not established.</p>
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
