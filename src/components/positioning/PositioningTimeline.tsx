import { useMemo } from 'react'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'
import { buildPositioningSnapshot } from '../../engine/classify'
import type { PositioningComparisonWindow } from './TimeframeOverview'

type Sentiment = 'bullish' | 'bearish' | 'neutral' | 'unavailable'

interface PositioningTimelineProps {
  snapshots: RecordedQuoteSnapshot[]
  activeIndex: number
  onSelectIndex: (index: number) => void
  selectedWindow: PositioningComparisonWindow
  onSelectWindow: (window: PositioningComparisonWindow) => void
  symbol?: string
}

const WINDOWS: { key: PositioningComparisonWindow; label: string; minutes: number }[] = [
  { key: 'open', label: 'Since open', minutes: 0 },
  { key: 'previous_close', label: 'Previous close', minutes: 0 },
  { key: 'last_1m', label: '1 min', minutes: 1 },
  { key: 'last_5m', label: '5 min', minutes: 5 },
  { key: 'last_15m', label: '15 min', minutes: 15 },
  { key: 'last_30m', label: '30 min', minutes: 30 },
]

const COLORS: Record<Sentiment, string> = {
  bullish: '#62a8f6',
  bearish: '#fb7185',
  neutral: '#f4c66a',
  unavailable: '#59636a',
}

function timeLabel(at: string): string {
  return new Date(at).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

function isOpeningCapture(at: string): boolean {
  const time = timeLabel(at)
  return time >= '09:15' && time <= '09:20'
}

function initiatedSinceOpen(snapshot: RecordedQuoteSnapshot, opening: RecordedQuoteSnapshot | null): number | null {
  if (!opening || Date.parse(snapshot.at) < Date.parse(opening.at)) return null
  const openingLegs = new Map(opening.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
  let matched = 0
  const legs = snapshot.legs.map((leg) => {
    const base = openingLegs.get(`${leg.strike}:${leg.optionType}`)
    if (!base) return { ...leg, comparisonAvailable: false }
    matched += 1
    return { ...leg, prevOi: base.oi, prevLtp: base.ltp, comparisonAvailable: true }
  })
  return matched ? buildPositioningSnapshot(legs, snapshot.spot).summary.initiatedCr : null
}

export function PositioningTimeline({ snapshots, activeIndex, onSelectIndex, selectedWindow: windowChoice, onSelectWindow, symbol = 'NIFTY' }: PositioningTimelineProps) {
  const selectedWindow = WINDOWS.find(({ key }) => key === windowChoice)!

  const points = useMemo(() => {
    const openingIndex = snapshots.findIndex(({ at }) => isOpeningCapture(at))
    const openingSnapshot = openingIndex >= 0 ? snapshots[openingIndex] : null
    return snapshots.map((snapshot, index) => {
    const currentTime = Date.parse(snapshot.at)
    const sinceOpenInitiatedCr = initiatedSinceOpen(snapshot, openingSnapshot)
    let baseline = null as RecordedQuoteSnapshot | null
    let useStoredPreviousClose = false

    if (windowChoice === 'previous_close') {
      useStoredPreviousClose = true
    } else if (windowChoice === 'open') {
      if (!openingSnapshot || currentTime < Date.parse(openingSnapshot.at)) {
        return { index, at: snapshot.at, verdict: 'unavailable' as Sentiment, initiatedCr: null as number | null, sinceOpenInitiatedCr, readPct: 0 }
      }
      baseline = openingSnapshot
    } else {
      const target = currentTime - selectedWindow.minutes * 60_000
      let low = 0
      let high = index
      let baselineIndex = -1
      while (low <= high) {
        const mid = (low + high) >>> 1
        if (Date.parse(snapshots[mid].at) <= target) {
          baselineIndex = mid
          low = mid + 1
        } else high = mid - 1
      }
      if (baselineIndex < 0 || target - Date.parse(snapshots[baselineIndex].at) > 2 * 60_000) {
        return { index, at: snapshot.at, verdict: 'unavailable' as Sentiment, initiatedCr: null as number | null, sinceOpenInitiatedCr, readPct: 0 }
      }
      baseline = snapshots[baselineIndex]
    }

    const baseLegs = baseline ? new Map(baseline.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg])) : null
    let matched = 0
    const legs = snapshot.legs.map((leg) => {
      if (useStoredPreviousClose) {
        if (leg.comparisonAvailable !== true) return { ...leg, comparisonAvailable: false }
        matched += 1
        return leg
      }
      const old = baseLegs?.get(`${leg.strike}:${leg.optionType}`)
      if (!old) return { ...leg, comparisonAvailable: false }
      matched += 1
      return { ...leg, prevOi: old.oi, prevLtp: old.ltp, comparisonAvailable: true }
    })
    if (!matched) return { index, at: snapshot.at, verdict: 'unavailable' as Sentiment, initiatedCr: null as number | null, sinceOpenInitiatedCr, readPct: 0 }
    const result = buildPositioningSnapshot(legs, snapshot.spot)
    return {
      index,
      at: snapshot.at,
      verdict: result.verdict as Sentiment,
      initiatedCr: result.summary.initiatedCr,
      sinceOpenInitiatedCr,
      readPct: result.summary.readPct,
    }
  })
  }, [snapshots, selectedWindow.minutes, windowChoice])

  if (snapshots.length < 2) return null

  const firstAt = Date.parse(snapshots[0].at)
  const lastAt = Date.parse(snapshots.at(-1)!.at)
  const range = Math.max(1, lastAt - firstAt)
  const width = 960
  const plotLeft = 10
  const plotRight = 880
  const plotWidth = plotRight - plotLeft
  const plotTop = 14
  const plotBottom = 66
  const spotTop = 104
  const spotBottom = 143
  const deltaTop = 163
  const deltaBottom = 203
  const chartHeight = 236
  const spotValues = snapshots.map(({ spot }) => spot)
  const spotMin = Math.min(...spotValues)
  const spotMax = Math.max(...spotValues)
  const spotRange = Math.max(1, spotMax - spotMin)
  const initiatedValues = points.flatMap(({ sinceOpenInitiatedCr }) => sinceOpenInitiatedCr === null ? [] : [sinceOpenInitiatedCr])
  const initiatedMin = Math.min(0, ...initiatedValues)
  const initiatedMax = Math.max(0, ...initiatedValues)
  const initiatedPad = Math.max((initiatedMax - initiatedMin) * 0.08, 1)
  const yForInitiated = (value: number) => deltaTop + (initiatedMax + initiatedPad - value) / (initiatedMax - initiatedMin + initiatedPad * 2) * (deltaBottom - deltaTop)
  const yFor: Record<Sentiment, number> = { bullish: 20, neutral: 40, bearish: 60, unavailable: 74 }
  const xFor = (at: string) => plotLeft + ((Date.parse(at) - firstAt) / range) * plotWidth
  const yForSpot = (spot: number) => spotTop + ((spotMax - spot) / spotRange) * (spotBottom - spotTop)
  const active = points[Math.min(activeIndex, points.length - 1)]
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => {
    const point = points[Math.round(fraction * (points.length - 1))]
    return { x: xFor(point.at), label: timeLabel(point.at) }
  })
  const gapRegions = snapshots.slice(1).flatMap((snapshot, index) => {
    const previous = snapshots[index]
    const start = Date.parse(previous.at)
    const end = Date.parse(snapshot.at)
    return end - start > 150_000 ? [{ x: xFor(previous.at), width: Math.max(2, xFor(snapshot.at) - xFor(previous.at)), title: `${Math.round((end - start) / 60_000)} minute capture gap` }] : []
  })

  return (
    <section className="positioning-timeline" aria-label="Intraday positioning timeline">
      <div className="positioning-timeline-head">
        <div>
          <h3>Positioning timeline</h3>
          <p>How the inferred direction changed during this session</p>
        </div>
        <div className="timeline-window-control" role="group" aria-label="Timeline comparison window">
          {WINDOWS.map(({ key, label }) => <button key={key} className={windowChoice === key ? 'active' : ''} onClick={() => onSelectWindow(key)}>{label}</button>)}
        </div>
      </div>
      <div className="timeline-current" aria-live="polite">
        <span className={`timeline-current-dot ${active?.verdict ?? 'unavailable'}`} />
        <strong>{active?.verdict === 'unavailable' ? 'No reading' : active?.verdict}</strong>
        <span>{active ? timeLabel(active.at) : '—'} IST</span>
        {snapshots[Math.min(activeIndex, snapshots.length - 1)] && <span>{symbol} {snapshots[Math.min(activeIndex, snapshots.length - 1)].spot.toLocaleString('en-IN', { maximumFractionDigits: 2 })}</span>}
        {active?.initiatedCr !== null && active?.initiatedCr !== undefined && <span>{active.initiatedCr > 0 ? '+' : ''}{active.initiatedCr.toLocaleString('en-IN', { maximumFractionDigits: 0 })} Cr · {active.readPct}% classified</span>}
      </div>
      <div className="timeline-chart-wrap">
        <div className="timeline-chart-labels"><span>Bullish</span><span>Neutral</span><span>Bearish</span><span>No reading</span><span>{symbol} spot</span><span>Since-open Δ (Cr)</span></div>
        <svg className="timeline-chart" viewBox={`0 0 ${width} ${chartHeight}`} role="img" aria-label={`${selectedWindow.label} positioning verdict, ${symbol} spot, and since-open initiated delta timeline`}>
          {[20, 40, 60, 74].map((y, index) => <line key={y} x1={plotLeft} x2={plotRight} y1={y} y2={y} className={`timeline-guide guide-${index}`} />)}
          {gapRegions.map((gap, index) => <g key={index}><rect x={gap.x} y={plotTop} width={gap.width} height={plotBottom - plotTop + 16} className="timeline-gap" /><rect x={gap.x} y={spotTop} width={gap.width} height={spotBottom - spotTop} className="timeline-gap" /><rect x={gap.x} y={deltaTop} width={gap.width} height={deltaBottom - deltaTop} className="timeline-gap"><title>{gap.title}</title></rect></g>)}
          <line x1={plotLeft} x2={plotRight} y1="94" y2="94" className="timeline-spot-divider" />
          <line x1={plotLeft} x2={plotRight} y1={spotTop} y2={spotTop} className="timeline-spot-guide" />
          <line x1={plotLeft} x2={plotRight} y1={spotBottom} y2={spotBottom} className="timeline-spot-guide" />
          <line x1={plotLeft} x2={plotRight} y1={deltaTop} y2={deltaTop} className="timeline-delta-guide" />
          <line x1={plotLeft} x2={plotRight} y1={deltaBottom} y2={deltaBottom} className="timeline-delta-guide" />
          <line x1={plotLeft} x2={plotRight} y1={yForInitiated(0)} y2={yForInitiated(0)} className="timeline-delta-zero" />
          <text x={plotRight + 8} y={spotTop + 3} className="timeline-spot-range-label">{spotMax.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
          <text x={plotRight + 8} y={spotBottom + 3} className="timeline-spot-range-label">{spotMin.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
          <text x={plotRight + 8} y={deltaTop + 3} className="timeline-delta-range-label">{(initiatedMax + initiatedPad).toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
          <text x={plotRight + 8} y={deltaBottom + 3} className="timeline-delta-range-label">{(initiatedMin - initiatedPad).toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
          {points.slice(1).map((point, index) => {
            const previous = points[index]
            const gap = Date.parse(point.at) - Date.parse(previous.at) > 150_000
            if (gap || point.verdict === 'unavailable' || previous.verdict === 'unavailable') return null
            return <line key={`line-${point.index}`} x1={xFor(previous.at)} x2={xFor(point.at)} y1={yFor[previous.verdict]} y2={yFor[point.verdict]} stroke={COLORS[point.verdict]} className="timeline-segment" />
          })}
          {snapshots.slice(1).map((point, index) => {
            const previous = snapshots[index]
            if (Date.parse(point.at) - Date.parse(previous.at) > 150_000) return null
            return <line key={`spot-${index}`} x1={xFor(previous.at)} x2={xFor(point.at)} y1={yForSpot(previous.spot)} y2={yForSpot(point.spot)} className="timeline-spot-segment" />
          })}
          {points.slice(1).map((point, index) => {
            const previous = points[index]
            if (Date.parse(point.at) - Date.parse(previous.at) > 150_000 || point.sinceOpenInitiatedCr === null || previous.sinceOpenInitiatedCr === null) return null
            return <line key={`initiated-${point.index}`} x1={xFor(previous.at)} x2={xFor(point.at)} y1={yForInitiated(previous.sinceOpenInitiatedCr)} y2={yForInitiated(point.sinceOpenInitiatedCr)} className="timeline-delta-segment" />
          })}
          {points.map((point) => point.sinceOpenInitiatedCr === null ? null : <circle key={`initiated-point-${point.index}`} cx={xFor(point.at)} cy={yForInitiated(point.sinceOpenInitiatedCr)} r={point.index === activeIndex ? 3.4 : 1.8} className="timeline-delta-point"><title>{timeLabel(point.at)} · since-open initiated delta {point.sinceOpenInitiatedCr > 0 ? '+' : ''}{point.sinceOpenInitiatedCr.toFixed(0)} Cr</title></circle>)}
          {points.map((point) => <circle
            key={point.index}
            cx={xFor(point.at)}
            cy={yFor[point.verdict]}
            r={point.index === activeIndex ? 4.5 : 2.2}
            fill={COLORS[point.verdict]}
            className="timeline-point"
            tabIndex={0}
            role="button"
            aria-label={`${timeLabel(point.at)} ${point.verdict}, ${point.initiatedCr === null ? 'comparison unavailable' : `${point.initiatedCr.toFixed(0)} crore initiated delta`}`}
            onClick={() => onSelectIndex(point.index)}
            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') onSelectIndex(point.index) }}
          ><title>{timeLabel(point.at)} · {point.verdict}{point.initiatedCr === null ? '' : ` · ${point.initiatedCr.toFixed(0)} Cr · ${point.readPct}% classified`}</title></circle>)}
          {active && <>
            <line x1={xFor(active.at)} x2={xFor(active.at)} y1="8" y2={deltaBottom + 8} className="timeline-cursor" />
            <circle cx={xFor(active.at)} cy={yForSpot(snapshots[Math.min(activeIndex, snapshots.length - 1)].spot)} r="3.5" className="timeline-spot-active" />
            {active.sinceOpenInitiatedCr !== null && <circle cx={xFor(active.at)} cy={yForInitiated(active.sinceOpenInitiatedCr)} r="4" className="timeline-delta-active" />}
          </>}
          {ticks.map((tick, index) => <g key={index}><line x1={tick.x} x2={tick.x} y1="217" y2="220" className="timeline-axis-tick" /><text x={tick.x} y="232" textAnchor={index === 0 ? 'start' : index === ticks.length - 1 ? 'end' : 'middle'} className="timeline-axis-label">{tick.label}</text></g>)}
        </svg>
      </div>
      <div className="timeline-footnote">Select a point to move replay to that capture. {windowChoice === 'open' ? 'Since-open readings require a saved 09:15–09:20 baseline.' : windowChoice === 'previous_close' ? 'Previous-close readings use the broker’s previous-close OI and premium.' : 'Gray gaps mark periods without a nearby comparison baseline.'} Signals are inferred from OI and premium changes.</div>
    </section>
  )
}
