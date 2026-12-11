import { useEffect, useMemo, useState, type MouseEvent } from 'react'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'
import { buildPositioningSnapshot } from '../../engine/classify'
import { buildPremiumBasedPositioningSnapshot, buildSinceOpenFlowSeries, subtractSinceOpenFlows, withSinceOpenFlow } from '../../engine/sinceOpenFlow'
import type { SinceOpenFlowSnapshot } from '../../engine/sinceOpenFlow'
import { findDeltaRocSurges, type DeltaRocSurge } from '../../engine/deltaRocSurge'
import type { PositioningComparisonWindow } from './TimeframeOverview'
import type { InstrumentSymbol } from '../../types/market'

type Sentiment = 'bullish' | 'bearish' | 'neutral' | 'unavailable'

interface PositioningTimelineProps {
  snapshots: RecordedQuoteSnapshot[]
  previousCloseSnapshot: RecordedQuoteSnapshot | null
  activeIndex: number
  onSelectIndex: (index: number) => void
  selectedWindow: PositioningComparisonWindow
  onSelectWindow: (window: PositioningComparisonWindow) => void
  openingBaselineLabel: string | null
  symbol?: string
  instrument?: InstrumentSymbol
  showFlowSurges?: boolean
  showDeltaRocSurges?: boolean
}

interface FlowSurgeMarker {
  symbol: InstrumentSymbol
  at: string
  direction: 'bullish' | 'bearish'
  fiveMinuteCr: number
  fifteenMinuteCr: number
}

interface TwoMinuteFlow {
  initiatedCr: number
  readPct: number
  rateCrPerMinute: number
  accelerating: boolean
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
const VERDICT_Y: Record<Sentiment, number> = { bullish: 20, neutral: 40, bearish: 60, unavailable: 74 }

function timeLabel(at: string): string {
  return new Date(at).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

function isOpeningCapture(at: string): boolean {
  const time = timeLabel(at)
  return time >= '09:15' && time <= '09:20'
}

function baselineAtOrBefore(snapshots: RecordedQuoteSnapshot[], target: number, currentIndex: number): RecordedQuoteSnapshot | null {
  let low = 0
  let high = currentIndex
  let match = -1
  while (low <= high) {
    const middle = (low + high) >>> 1
    if (Date.parse(snapshots[middle]!.at) <= target) { match = middle; low = middle + 1 }
    else high = middle - 1
  }
  if (match < 0 || target - Date.parse(snapshots[match]!.at) > 90_000) return null
  return snapshots[match]!
}

function getTwoMinuteFlows(snapshots: RecordedQuoteSnapshot[], sinceOpenFlows: Array<SinceOpenFlowSnapshot | null>): Array<TwoMinuteFlow | null> {
  return snapshots.map((current, index) => {
    const currentAt = Date.parse(current.at)
    const twoMinutesAgo = baselineAtOrBefore(snapshots, currentAt - 2 * 60_000, index)
    if (!twoMinutesAgo) return null
    const recentIndex = snapshots.indexOf(twoMinutesAgo)
    const recentEnd = sinceOpenFlows[index]
    const recentStart = sinceOpenFlows[recentIndex]
    const recent = recentEnd && recentStart ? subtractSinceOpenFlows(recentEnd, recentStart) : null
    if (!recent || recent.readPct < 50) return null
    const elapsedMinutes = (currentAt - Date.parse(twoMinutesAgo.at)) / 60_000
    if (elapsedMinutes <= 0) return null
    const rateCrPerMinute = recent.initiatedCr / elapsedMinutes

    const fourMinutesAgo = baselineAtOrBefore(snapshots, currentAt - 4 * 60_000, index)
    if (!fourMinutesAgo) return { initiatedCr: recent.initiatedCr, readPct: recent.readPct, rateCrPerMinute, accelerating: false }
    const priorIndex = snapshots.indexOf(fourMinutesAgo)
    const priorEnd = sinceOpenFlows[recentIndex]
    const priorStart = sinceOpenFlows[priorIndex]
    const previous = priorEnd && priorStart ? subtractSinceOpenFlows(priorEnd, priorStart) : null
    if (!previous || previous.readPct < 50) return { initiatedCr: recent.initiatedCr, readPct: recent.readPct, rateCrPerMinute, accelerating: false }
    const previousElapsedMinutes = (Date.parse(twoMinutesAgo.at) - Date.parse(fourMinutesAgo.at)) / 60_000
    if (previousElapsedMinutes <= 0) return { initiatedCr: recent.initiatedCr, readPct: recent.readPct, rateCrPerMinute, accelerating: false }
    const previousRate = previous.initiatedCr / previousElapsedMinutes
    const accelerating = Math.abs(recent.initiatedCr) >= 100
      && Math.sign(rateCrPerMinute) === Math.sign(previousRate)
      && Math.sign(rateCrPerMinute) !== 0
      && Math.abs(rateCrPerMinute) >= Math.abs(previousRate) * 1.5
    return { initiatedCr: recent.initiatedCr, readPct: recent.readPct, rateCrPerMinute, accelerating }
  })
}

export function PositioningTimeline({ snapshots, previousCloseSnapshot, activeIndex, onSelectIndex, selectedWindow: windowChoice, onSelectWindow, openingBaselineLabel, symbol = 'NIFTY', instrument = 'NIFTY', showFlowSurges = true, showDeltaRocSurges = true }: PositioningTimelineProps) {
  const openingIndex = Math.max(0, snapshots.findIndex(({ at }) => isOpeningCapture(at)))
  const selectedWindow = WINDOWS.find(({ key }) => key === windowChoice)!
  const displayWindows = WINDOWS.map((window) => window.key === 'open' && openingBaselineLabel?.includes('opening data missed')
    ? { ...window, label: 'Since first capture' }
    : window)
  const sessionDate = snapshots[0] ? new Date(snapshots[0].at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : ''
  const [surgeMarkers, setSurgeMarkers] = useState<FlowSurgeMarker[]>([])

  useEffect(() => {
    if (!sessionDate) { setSurgeMarkers([]); return }
    const controller = new AbortController()
    const refresh = () => {
      if (document.visibilityState !== 'visible') return
      fetch(`/api/flow-surge?session=${sessionDate}`, { signal: controller.signal })
        .then((response) => response.ok ? response.json() : null)
        .then((body: { events?: FlowSurgeMarker[] } | null) => {
          if (!controller.signal.aborted) setSurgeMarkers((body?.events ?? []).filter((event) => event.symbol === instrument))
        })
        .catch(() => { if (!controller.signal.aborted) setSurgeMarkers([]) })
    }
    void refresh()
    const timer = window.setInterval(refresh, 30_000)
    document.addEventListener('visibilitychange', refresh)
    return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [sessionDate, instrument])
  const deltaRocSurges = useMemo(() => findDeltaRocSurges(snapshots, instrument), [snapshots, instrument])
  const sinceOpenFlows = useMemo(() => buildSinceOpenFlowSeries(snapshots, openingIndex), [snapshots, openingIndex])
  // The timeline line is cumulative since-open initiated delta. These spikes
  // show the signed flow added by each individual capture interval instead.
  const sampleDelta = useMemo(() => snapshots.map((snapshot, index) => {
    if (index === 0) return null
    const current = sinceOpenFlows[index]
    const previous = sinceOpenFlows[index - 1]
    const priorSnapshot = snapshots[index - 1]!
    const elapsed = Date.parse(snapshot.at) - Date.parse(priorSnapshot.at)
    const samePeriod = snapshot.expiry || priorSnapshot.expiry
      ? Boolean(snapshot.expiry && priorSnapshot.expiry && snapshot.expiry === priorSnapshot.expiry)
      : new Date(snapshot.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
        === new Date(priorSnapshot.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    if (!current || !previous || !samePeriod || elapsed <= 0 || elapsed > 2 * 60_000) return null
    const interval = subtractSinceOpenFlows(current, previous)
    return { initiatedCr: interval.initiatedCr, readPct: interval.readPct }
  }), [snapshots, sinceOpenFlows])

  const points = useMemo(() => {
    const openingSnapshot = snapshots[openingIndex] ?? null
    return snapshots.map((snapshot, index) => {
    const currentTime = Date.parse(snapshot.at)
    const sinceOpenInitiatedCr = sinceOpenFlows[index]?.initiatedCr ?? null
    let baseline = null as RecordedQuoteSnapshot | null
    let baselineIndex = -1

    if (windowChoice === 'previous_close') {
      baseline = previousCloseSnapshot
      if (!baseline || (snapshot.expiry && baseline.expiry && snapshot.expiry !== baseline.expiry)) {
        return { index, at: snapshot.at, verdict: 'unavailable' as Sentiment, initiatedCr: null as number | null, sinceOpenInitiatedCr, readPct: 0 }
      }
    } else if (windowChoice === 'open') {
      if (!openingSnapshot || currentTime < Date.parse(openingSnapshot.at)) {
        return { index, at: snapshot.at, verdict: 'unavailable' as Sentiment, initiatedCr: null as number | null, sinceOpenInitiatedCr, readPct: 0 }
      }
      baseline = openingSnapshot
      baselineIndex = openingIndex
    } else {
      const target = currentTime - selectedWindow.minutes * 60_000
      let low = 0
      let high = index
      baselineIndex = -1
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
      const old = baseLegs?.get(`${leg.strike}:${leg.optionType}`)
      if (!old) return { ...leg, comparisonAvailable: false }
      matched += 1
      return { ...leg, prevOi: old.oi, prevLtp: old.ltp, comparisonAvailable: true }
    })
    if (!matched) return { index, at: snapshot.at, verdict: 'unavailable' as Sentiment, initiatedCr: null as number | null, sinceOpenInitiatedCr, readPct: 0 }
    const baseResult = baseline
      ? buildPremiumBasedPositioningSnapshot(snapshot, baseline)
      : buildPositioningSnapshot(legs, snapshot.spot)
    let result = baseResult
    if (windowChoice === 'open' && sinceOpenFlows[index]) result = withSinceOpenFlow(baseResult, sinceOpenFlows[index]!)
    else if (windowChoice.startsWith('last_') && baselineIndex >= 0 && sinceOpenFlows[baselineIndex] && sinceOpenFlows[index]) {
      result = withSinceOpenFlow(baseResult, subtractSinceOpenFlows(sinceOpenFlows[index]!, sinceOpenFlows[baselineIndex]!))
    }
    return {
      index,
      at: snapshot.at,
      verdict: result.verdict as Sentiment,
      initiatedCr: result.summary.initiatedCr,
      sinceOpenInitiatedCr,
      readPct: result.summary.readPct,
    }
  })
  }, [snapshots, previousCloseSnapshot, selectedWindow.minutes, windowChoice, openingIndex, sinceOpenFlows])
  const twoMinuteFlows = useMemo(() => getTwoMinuteFlows(snapshots, sinceOpenFlows), [snapshots, sinceOpenFlows])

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
  const sampleTop = 210
  const sampleBottom = 434
  const chartHeight = 462
  const spotRangeValues = useMemo(() => {
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (const { spot } of snapshots) { min = Math.min(min, spot); max = Math.max(max, spot) }
    return { min: Number.isFinite(min) ? min : 0, max: Number.isFinite(max) ? max : 0 }
  }, [snapshots])
  const spotMin = spotRangeValues.min
  const spotMax = spotRangeValues.max
  const spotRange = Math.max(1, spotMax - spotMin)
  const initiatedValues = useMemo(() => points.flatMap(({ sinceOpenInitiatedCr }) => sinceOpenInitiatedCr === null ? [] : [sinceOpenInitiatedCr]), [points])
  // Keep replay causal: calculate visible-session extremes only through the
  // selected capture, never from later points that replay has not reached.
  const { deltaHighPoint, deltaLowPoint } = useMemo(() => {
    let high: (typeof points)[number] | null = null
    let low: (typeof points)[number] | null = null
    for (let index = 0; index <= activeIndex && index < points.length; index += 1) {
      const point = points[index]!
      if (point.sinceOpenInitiatedCr === null) continue
      if (!high || point.sinceOpenInitiatedCr > high.sinceOpenInitiatedCr!) high = point
      if (!low || point.sinceOpenInitiatedCr < low.sinceOpenInitiatedCr!) low = point
    }
    return { deltaHighPoint: high, deltaLowPoint: low }
  }, [points, activeIndex])
  const initiatedMin = Math.min(0, ...initiatedValues)
  const initiatedMax = Math.max(0, ...initiatedValues)
  const initiatedPad = Math.max((initiatedMax - initiatedMin) * 0.08, 1)
  const yForInitiated = (value: number) => deltaTop + (initiatedMax + initiatedPad - value) / (initiatedMax - initiatedMin + initiatedPad * 2) * (deltaBottom - deltaTop)
  const sampleDeltaMax = Math.max(1, ...sampleDelta.flatMap((reading) => reading ? [Math.abs(reading.initiatedCr)] : []))
  const sampleZeroY = (sampleTop + sampleBottom) / 2
  const yForSampleDelta = (value: number) => sampleZeroY - value / sampleDeltaMax * (sampleBottom - sampleTop) * 0.46
  const yFor = VERDICT_Y
  const xFor = (at: string) => plotLeft + ((Date.parse(at) - firstAt) / range) * plotWidth
  const yForSpot = (spot: number) => spotTop + ((spotMax - spot) / spotRange) * (spotBottom - spotTop)
  const active = points[Math.min(activeIndex, points.length - 1)]
  const activeTwoMinuteFlow = twoMinuteFlows[Math.min(activeIndex, twoMinuteFlows.length - 1)]
  const nearestDeltaPoint = (at: string) => {
    const target = Date.parse(at)
    let low = 0
    let high = points.length - 1
    while (low < high) {
      const middle = (low + high) >>> 1
      if (Date.parse(points[middle]!.at) < target) low = middle + 1
      else high = middle
    }
    const before = points[Math.max(0, low - 1)]
    const after = points[low]
    const nearest = !before ? after : !after ? before
      : Math.abs(Date.parse(before.at) - target) <= Math.abs(Date.parse(after.at) - target) ? before : after
    return nearest?.sinceOpenInitiatedCr === null ? null : nearest ?? null
  }
  const handleTimelineClick = (event: MouseEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return
    const svgX = (event.clientX - bounds.left) / bounds.width * width
    const svgY = (event.clientY - bounds.top) / bounds.height * chartHeight
    const inVerdictLane = svgY >= plotTop && svgY <= plotBottom
    const inDeltaLane = svgY >= deltaTop && svgY <= deltaBottom
    const inSampleDeltaLane = svgY >= sampleTop && svgY <= sampleBottom
    if (svgX < plotLeft || svgX > plotRight || (!inVerdictLane && !inDeltaLane && !inSampleDeltaLane)) return
    const targetAt = firstAt + ((svgX - plotLeft) / plotWidth) * range
    let low = 0
    let high = points.length - 1
    while (low < high) {
      const middle = (low + high) >>> 1
      if (Date.parse(points[middle]!.at) < targetAt) low = middle + 1
      else high = middle
    }
    const previousIndex = Math.max(0, low - 1)
    const nearestIndex = Math.abs(Date.parse(points[previousIndex]!.at) - targetAt) <= Math.abs(Date.parse(points[low]!.at) - targetAt) ? previousIndex : low
    onSelectIndex(nearestIndex)
  }
  const ticks = useMemo(() => [0, 0.25, 0.5, 0.75, 1].map((fraction) => {
    const point = points[Math.round(fraction * (points.length - 1))]
    return { x: xFor(point.at), label: timeLabel(point.at) }
  }), [points, firstAt, range])
  const gapRegions = useMemo(() => snapshots.slice(1).flatMap((snapshot, index) => {
    const previous = snapshots[index]
    const start = Date.parse(previous.at)
    const end = Date.parse(snapshot.at)
    return end - start > 150_000 ? [{ x: xFor(previous.at), width: Math.max(2, xFor(snapshot.at) - xFor(previous.at)), title: `${Math.round((end - start) / 60_000)} minute capture gap` }] : []
  }), [snapshots, firstAt, range])
  // The timeline used to create thousands of individual SVG elements on every
  // replay step. Render the historical paths and sample dots as a handful of
  // SVG paths instead; only the selected-minute marker needs to move.
  const chartPaths = useMemo(() => {
    const verdict: Record<'bullish' | 'bearish' | 'neutral', string[]> = { bullish: [], bearish: [], neutral: [] }
    const spot: string[] = []
    const delta: string[] = []
    const positiveSpikes: string[] = []
    const negativeSpikes: string[] = []
    const dots: string[] = []
    const verdictDots: string[] = []
    const x = (at: string) => plotLeft + ((Date.parse(at) - firstAt) / range) * plotWidth
    const ySpot = (value: number) => spotTop + ((spotMax - value) / spotRange) * (spotBottom - spotTop)
    const yDelta = (value: number) => deltaTop + (initiatedMax + initiatedPad - value) / (initiatedMax - initiatedMin + initiatedPad * 2) * (deltaBottom - deltaTop)
    const circle = (cx: number, cy: number, radius: number) => `M ${(cx - radius).toFixed(1)} ${cy.toFixed(1)} a ${radius} ${radius} 0 1 0 ${(radius * 2).toFixed(1)} 0 a ${radius} ${radius} 0 1 0 ${(-radius * 2).toFixed(1)} 0`
    for (let index = 1; index < points.length; index += 1) {
      const point = points[index]!
      const previous = points[index - 1]!
      const hasGap = Date.parse(point.at) - Date.parse(previous.at) > 150_000
      if (!hasGap && point.verdict !== 'unavailable' && previous.verdict !== 'unavailable') {
        const line = `M ${x(previous.at).toFixed(1)} ${VERDICT_Y[previous.verdict]} L ${x(point.at).toFixed(1)} ${VERDICT_Y[point.verdict]}`
        verdict[point.verdict].push(line)
      }
      if (!hasGap && point.sinceOpenInitiatedCr !== null && previous.sinceOpenInitiatedCr !== null) {
        delta.push(`M ${x(previous.at).toFixed(1)} ${yDelta(previous.sinceOpenInitiatedCr).toFixed(1)} L ${x(point.at).toFixed(1)} ${yDelta(point.sinceOpenInitiatedCr).toFixed(1)}`)
      }
      const sample = sampleDelta[index]
      if (!hasGap && sample && sample.initiatedCr !== 0) {
        const spike = `M ${x(point.at).toFixed(1)} ${sampleZeroY.toFixed(1)} L ${x(point.at).toFixed(1)} ${yForSampleDelta(sample.initiatedCr).toFixed(1)}`
        ;(sample.initiatedCr > 0 ? positiveSpikes : negativeSpikes).push(spike)
      }
    }
    for (let index = 1; index < snapshots.length; index += 1) {
      const point = snapshots[index]!
      const previous = snapshots[index - 1]!
      if (Date.parse(point.at) - Date.parse(previous.at) <= 150_000) {
        spot.push(`M ${x(previous.at).toFixed(1)} ${ySpot(previous.spot).toFixed(1)} L ${x(point.at).toFixed(1)} ${ySpot(point.spot).toFixed(1)}`)
      }
    }
    for (const point of points) {
      if (point.sinceOpenInitiatedCr !== null) dots.push(circle(x(point.at), yDelta(point.sinceOpenInitiatedCr), 1.8))
      verdictDots.push(circle(x(point.at), VERDICT_Y[point.verdict], 2.2))
    }
    return { verdict, spot: spot.join(' '), delta: delta.join(' '), positiveSpikes: positiveSpikes.join(' '), negativeSpikes: negativeSpikes.join(' '), dots: dots.join(' '), verdictDots: verdictDots.join(' ') }
  }, [points, snapshots, sampleDelta, firstAt, range, spotMin, spotRange, initiatedMin, initiatedMax, initiatedPad, plotWidth, plotLeft, spotTop, spotBottom, deltaTop, deltaBottom])
  return (
    <section className="positioning-timeline" aria-label="Intraday positioning timeline">
      <div className="positioning-timeline-head">
        <div>
          <h3>Positioning timeline</h3>
          <p>How the inferred direction changed during this session</p>
        </div>
        <div className="timeline-window-control" role="group" aria-label="Timeline comparison window">
          {displayWindows.map(({ key, label }) => <button key={key} className={windowChoice === key ? 'active' : ''} onClick={() => onSelectWindow(key)}>{label}</button>)}
        </div>
      </div>
      <div className="timeline-current" aria-live="polite">
        <span className={`timeline-current-dot ${active?.verdict ?? 'unavailable'}`} />
        <strong>{active?.verdict === 'unavailable' ? 'No reading' : active?.verdict}</strong>
        <span>{active ? timeLabel(active.at) : '—'} IST</span>
        {snapshots[Math.min(activeIndex, snapshots.length - 1)] && <span>{symbol} {snapshots[Math.min(activeIndex, snapshots.length - 1)].spot.toLocaleString('en-IN', { maximumFractionDigits: 2 })}</span>}
        {active?.initiatedCr !== null && active?.initiatedCr !== undefined && <span>{active.initiatedCr > 0 ? '+' : ''}{active.initiatedCr.toLocaleString('en-IN', { maximumFractionDigits: 0 })} Cr · {active.readPct}% classified</span>}
        {sampleDelta[Math.min(activeIndex, sampleDelta.length - 1)] && <span title="Initiated delta estimated from this capture versus the immediately previous capture; gaps over two minutes are skipped">Sample Δ {sampleDelta[Math.min(activeIndex, sampleDelta.length - 1)]!.initiatedCr > 0 ? '+' : ''}{sampleDelta[Math.min(activeIndex, sampleDelta.length - 1)]!.initiatedCr.toLocaleString('en-IN', { maximumFractionDigits: 0 })} Cr · {sampleDelta[Math.min(activeIndex, sampleDelta.length - 1)]!.readPct}% classified</span>}
        {activeTwoMinuteFlow && <span title={`${activeTwoMinuteFlow.initiatedCr > 0 ? '+' : ''}${activeTwoMinuteFlow.initiatedCr.toFixed(0)} Cr over 2 minutes · ${activeTwoMinuteFlow.readPct}% classified`} className={`timeline-roc-reading ${activeTwoMinuteFlow.rateCrPerMinute > 0 ? 'bullish' : activeTwoMinuteFlow.rateCrPerMinute < 0 ? 'bearish' : ''}`}>
          2-min rate {activeTwoMinuteFlow.rateCrPerMinute > 0 ? '+' : ''}{activeTwoMinuteFlow.rateCrPerMinute.toFixed(0)} Cr/min
          {activeTwoMinuteFlow.accelerating && <strong>Accelerating</strong>}
        </span>}
      </div>
      <div className="timeline-chart-wrap">
        <div className="timeline-chart-labels"><span>Bullish</span><span>Neutral</span><span>Bearish</span><span>No reading</span><span>{symbol} spot</span><span>Accumulated initiated Δ</span><span>Sample Δ · each capture</span></div>
        <svg className="timeline-chart" viewBox={`0 0 ${width} ${chartHeight}`} preserveAspectRatio="none" role="img" onClick={handleTimelineClick} aria-label={`${selectedWindow.label} positioning verdict, ${symbol} spot, accumulated initiated delta, and a separate per-capture delta lane. Click a chart lane to move replay to the nearest capture.`}>
          {[20, 40, 60, 74].map((y, index) => <line key={y} x1={plotLeft} x2={plotRight} y1={y} y2={y} className={`timeline-guide guide-${index}`} />)}
          {gapRegions.map((gap, index) => <g key={index}><rect x={gap.x} y={plotTop} width={gap.width} height={plotBottom - plotTop + 16} className="timeline-gap" /><rect x={gap.x} y={spotTop} width={gap.width} height={spotBottom - spotTop} className="timeline-gap" /><rect x={gap.x} y={deltaTop} width={gap.width} height={deltaBottom - deltaTop} className="timeline-gap" /><rect x={gap.x} y={sampleTop} width={gap.width} height={sampleBottom - sampleTop} className="timeline-gap"><title>{gap.title}</title></rect></g>)}
          <line x1={plotLeft} x2={plotRight} y1="94" y2="94" className="timeline-spot-divider" />
          <line x1={plotLeft} x2={plotRight} y1={spotTop} y2={spotTop} className="timeline-spot-guide" />
          <line x1={plotLeft} x2={plotRight} y1={spotBottom} y2={spotBottom} className="timeline-spot-guide" />
          <line x1={plotLeft} x2={plotRight} y1={deltaTop} y2={deltaTop} className="timeline-delta-guide" />
          <line x1={plotLeft} x2={plotRight} y1={deltaBottom} y2={deltaBottom} className="timeline-delta-guide" />
          <line x1={plotLeft} x2={plotRight} y1={yForInitiated(0)} y2={yForInitiated(0)} className="timeline-delta-zero" />
          <line x1={plotLeft} x2={plotRight} y1={sampleTop} y2={sampleTop} className="timeline-sample-delta-guide" />
          <line x1={plotLeft} x2={plotRight} y1={sampleBottom} y2={sampleBottom} className="timeline-sample-delta-guide" />
          <text x={plotRight + 8} y={spotTop + 3} className="timeline-spot-range-label">{spotMax.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
          <text x={plotRight + 8} y={spotBottom + 3} className="timeline-spot-range-label">{spotMin.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
          <text x={plotRight + 8} y={deltaTop + 3} className="timeline-delta-range-label">{(initiatedMax + initiatedPad).toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
          <text x={plotRight + 8} y={deltaBottom + 3} className="timeline-delta-range-label">{(initiatedMin - initiatedPad).toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
          <text x={plotRight + 8} y={sampleTop + 4} className="timeline-sample-range-label">+{sampleDeltaMax.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
          <text x={plotRight + 8} y={sampleZeroY + 3} className="timeline-sample-range-label">0</text>
          <text x={plotRight + 8} y={sampleBottom + 3} className="timeline-sample-range-label">−{sampleDeltaMax.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
          {(['bullish', 'bearish', 'neutral'] as const).map((direction) => <path key={`verdict-${direction}`} d={chartPaths.verdict[direction].join(' ')} stroke={COLORS[direction]} fill="none" className="timeline-segment" />)}
          <path d={chartPaths.spot} className="timeline-spot-segment" />
          <line x1={plotLeft} x2={plotRight} y1={sampleZeroY} y2={sampleZeroY} className="timeline-sample-delta-zero"><title>Zero baseline for per-capture initiated delta</title></line>
          <path d={chartPaths.positiveSpikes} className="timeline-sample-delta-spike positive"><title>Positive initiated delta added in each individual capture interval; spike height is scaled relative to the largest interval</title></path>
          <path d={chartPaths.negativeSpikes} className="timeline-sample-delta-spike negative"><title>Negative initiated delta added in each individual capture interval; spike height is scaled relative to the largest interval</title></path>
          <path d={chartPaths.delta} className="timeline-delta-segment" />
          <path d={chartPaths.dots} className="timeline-delta-point" />
          <path d={chartPaths.verdictDots} fill="none" stroke="transparent" strokeWidth="8" style={{ cursor: 'pointer' }} />
          {(deltaHighPoint ? [{ point: deltaHighPoint, label: 'High Δ', color: '#ffd166' }, ...(deltaLowPoint && deltaHighPoint.index !== deltaLowPoint.index ? [{ point: deltaLowPoint, label: 'Low Δ', color: '#ff9f8e' }] : [])] : []).map(({ point, label, color }) => <g key={`delta-extreme-${label}`} className="timeline-delta-extreme">
            <line x1={plotLeft} x2={plotRight} y1={yForInitiated(point.sinceOpenInitiatedCr)} y2={yForInitiated(point.sinceOpenInitiatedCr)} stroke={color} strokeWidth="1" strokeDasharray="5 4" opacity="0.58" pointerEvents="none" />
            <circle cx={xFor(point.at)} cy={yForInitiated(point.sinceOpenInitiatedCr)} r="4.5" fill="#101a22" stroke={color} strokeWidth="2" />
            <text x={plotRight + 8} y={yForInitiated(point.sinceOpenInitiatedCr) + 3} textAnchor="start" fill={color} fontSize="8.5" fontWeight="800">{label === 'High Δ' ? 'H' : 'L'} {point.sinceOpenInitiatedCr > 0 ? '+' : ''}{point.sinceOpenInitiatedCr.toFixed(0)}</text>
            <title>{`${label}: ${point.sinceOpenInitiatedCr > 0 ? '+' : ''}${point.sinceOpenInitiatedCr.toFixed(1)} Cr at ${timeLabel(point.at)} IST`}</title>
          </g>)}
          {active?.sinceOpenInitiatedCr !== null && active?.sinceOpenInitiatedCr !== undefined && <g className="timeline-delta-extreme">
            <circle cx={xFor(active.at)} cy={yForInitiated(active.sinceOpenInitiatedCr)} r="4" fill="#101a22" stroke="#ffffff" strokeWidth="2" />
            <text x={xFor(active.at)} y={yForInitiated(active.sinceOpenInitiatedCr) - 8} textAnchor={xFor(active.at) > plotRight - 72 ? 'end' : 'start'} dx={xFor(active.at) > plotRight - 72 ? -7 : 7} fill="#73d8c4" fontSize="9" fontWeight="700">Selected Δ {active.sinceOpenInitiatedCr > 0 ? '+' : ''}{active.sinceOpenInitiatedCr.toFixed(0)}</text>
            <title>{`Selected delta: ${active.sinceOpenInitiatedCr > 0 ? '+' : ''}${active.sinceOpenInitiatedCr.toFixed(1)} Cr at ${timeLabel(active.at)} IST`}</title>
          </g>}
          {active && active.sinceOpenInitiatedCr !== null && activeTwoMinuteFlow?.accelerating && <path
            d={`M ${xFor(active.at)} ${yForInitiated(active.sinceOpenInitiatedCr) - 11} l 5 5 l -5 5 l -5 -5 Z`}
            className={`timeline-roc-marker ${activeTwoMinuteFlow.rateCrPerMinute > 0 ? 'bullish' : 'bearish'}`}>
            <title>{`Selected time: rapid ${activeTwoMinuteFlow.rateCrPerMinute > 0 ? 'bullish' : 'bearish'} initiated-flow increase, ${activeTwoMinuteFlow.rateCrPerMinute > 0 ? '+' : ''}${activeTwoMinuteFlow.rateCrPerMinute.toFixed(0)} Cr/min`}</title>
          </path>}
          {showFlowSurges && surgeMarkers.map((marker) => {
            if (!active || Date.parse(marker.at) > Date.parse(active.at)) return null
            const point = nearestDeltaPoint(marker.at)
            if (!point || Math.abs(Date.parse(point.at) - Date.parse(marker.at)) > 90_000) return null
            return <g key={`flow-surge-${marker.at}`} className={`timeline-surge-marker ${marker.direction}`}>
              <circle cx={xFor(marker.at)} cy={yForInitiated(point.sinceOpenInitiatedCr!)} r="6" />
              <title>{`${timeLabel(marker.at)} · confirmed ${marker.direction} flow burst · 5 min ${marker.fiveMinuteCr > 0 ? '+' : ''}${marker.fiveMinuteCr.toFixed(0)} Cr · 15 min ${marker.fifteenMinuteCr > 0 ? '+' : ''}${marker.fifteenMinuteCr.toFixed(0)} Cr`}</title>
            </g>
          })}
          {showDeltaRocSurges && deltaRocSurges.map((marker: DeltaRocSurge) => {
            if (!active || Date.parse(marker.at) > Date.parse(active.at)) return null
            const point = nearestDeltaPoint(marker.at)
            if (!point || Math.abs(Date.parse(point.at) - Date.parse(marker.at)) > 90_000) return null
            return <path key={`delta-roc-${marker.at}`} d={`M ${xFor(marker.at)} ${yForInitiated(point.sinceOpenInitiatedCr!) - 6} l 6 6 l -6 6 l -6 -6 Z`} className={`timeline-delta-roc-marker ${marker.direction}`}>
              <title>{`${timeLabel(marker.at)} · early ${marker.direction} delta ROC reversal · ${marker.drawdownPct.toFixed(0)}% from ${marker.referenceCr.toFixed(0)} Cr swing point · ${marker.rocCrPerMinute > 0 ? '+' : ''}${marker.rocCrPerMinute.toFixed(0)} Cr/min · ${marker.readPct}% read`}</title>
            </path>
          })}
          {active && <>
            <circle cx={xFor(active.at)} cy={yFor[active.verdict]} r="4.5" fill={COLORS[active.verdict]} stroke="#0d151b" strokeWidth="1"><title>{timeLabel(active.at)} · {active.verdict}{active.initiatedCr === null ? '' : ` · ${active.initiatedCr.toFixed(0)} Cr · ${active.readPct}% classified`}</title></circle>
            <line x1={xFor(active.at)} x2={xFor(active.at)} y1="8" y2={sampleBottom + 8} className="timeline-cursor" />
            <circle cx={xFor(active.at)} cy={yForSpot(snapshots[Math.min(activeIndex, snapshots.length - 1)].spot)} r="3.5" className="timeline-spot-active" />
            {active.sinceOpenInitiatedCr !== null && <circle cx={xFor(active.at)} cy={yForInitiated(active.sinceOpenInitiatedCr)} r="4" className="timeline-delta-active" />}
          </>}
          {ticks.map((tick, index) => <g key={index}><line x1={tick.x} x2={tick.x} y1="441" y2="444" className="timeline-axis-tick" /><text x={tick.x} y="458" textAnchor={index === 0 ? 'start' : index === ticks.length - 1 ? 'end' : 'middle'} className="timeline-axis-label">{tick.label}</text></g>)}
        </svg>
      </div>
      <div className="timeline-footnote">Click any lane to move replay to the nearest capture. <span className="timeline-surge-legend"><i className="sample-positive" />positive sample Δ</span><span className="timeline-surge-legend"><i className="sample-negative" />negative sample Δ</span> The separate bottom lane shows flow added by each capture interval, with its own centered zero and labeled Cr scale. Spike height scales linearly to the largest interval. The upper delta lane remains accumulated since-open flow. Gaps over two minutes are skipped. {activeTwoMinuteFlow?.accelerating && <span className="timeline-surge-legend"><i className="accelerating" />2-min acceleration at selected time</span>} {showFlowSurges && surgeMarkers.length > 0 && <span className="timeline-surge-legend"><i className="bullish" />confirmed 5/15-min flow surges · hollow rings</span>} {showDeltaRocSurges && deltaRocSurges.length > 0 && <span className="timeline-surge-legend"><i className="delta-roc" />early delta ROC reversal · diamonds</span>} {windowChoice === 'open' ? openingBaselineLabel?.includes('opening data missed') ? `Premium-based initiated flow starts from the first saved capture at ${openingBaselineLabel.replace('first capture at ', '').replace(' (opening data missed)', '')}; early-session data is missing. Gaps over 2 minutes are skipped.` : 'Since-open initiated flow sums adjacent OI-plus-premium classifications; gaps over 2 minutes are skipped.' : windowChoice === 'previous_close' ? 'Previous-close readings use the saved prior-session OI and premium snapshot.' : 'Gray gaps mark periods without a nearby comparison baseline; rolling windows sum the same premium-based capture intervals.'} The full event log is in Flow Surge.</div>
    </section>
  )
}
