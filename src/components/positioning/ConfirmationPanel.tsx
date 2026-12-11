import { useEffect, useMemo, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'
import { buildPositioningSnapshot } from '../../engine/classify'
import { buildPremiumBasedPositioningSnapshot, subtractSinceOpenFlows, withSinceOpenFlow, type SinceOpenFlowSnapshot } from '../../engine/sinceOpenFlow'
import { findDeltaRocSurges, type DeltaRocSurge } from '../../engine/deltaRocSurge'
import { formatCr } from '../../utils/format'
import type { InstrumentSymbol } from '../../types/market'

function indiaTime(at: string): string {
  return new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
}

function indiaTimeWithSeconds(at: string): string {
  return new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

type Direction = 'bullish' | 'bearish' | 'neutral'
type SampledCandle = { bucket: number; open: number; high: number; low: number; close: number; rowIndex: number }
type Alignment = 'aligned' | 'diverging' | 'mixed'
interface FlowSurgeMarker {
  symbol: InstrumentSymbol
  at: string
  direction: 'bullish' | 'bearish'
  fiveMinuteCr: number
  fifteenMinuteCr: number
}

interface ChartHoverPoint { rowIndex: number; pane: 'spot' | 'delta' }

function trailingBaselineIndex<T extends { at: string }>(rows: readonly T[], endIndex: number, minutes: number): number | null {
  const target = Date.parse(rows[endIndex]!.at) - minutes * 60_000
  let low = 0
  let high = endIndex
  let baseline = -1
  while (low <= high) {
    const middle = (low + high) >>> 1
    if (Date.parse(rows[middle]!.at) <= target) { baseline = middle; low = middle + 1 }
    else high = middle - 1
  }
  if (baseline < 0 || target - Date.parse(rows[baseline]!.at) > 2 * 60_000) return null
  return baseline
}

function compareWindow(current: RecordedQuoteSnapshot, history: RecordedQuoteSnapshot[], minutes: number, sinceOpenFlows: Array<SinceOpenFlowSnapshot | null>, currentIndex: number) {
  const target = Date.parse(current.at) - minutes * 60_000
  let low = 0
  let high = currentIndex - 1
  let baseline: RecordedQuoteSnapshot | null = null
  let baselineIndex = -1
  while (low <= high) {
    const middle = (low + high) >>> 1
    if (Date.parse(history[middle]!.at) <= target) { baseline = history[middle]!; baselineIndex = middle; low = middle + 1 }
    else high = middle - 1
  }
  if (!baseline || target - Date.parse(baseline.at) > 2 * 60_000) return null
  let snapshot = buildPremiumBasedPositioningSnapshot(current, baseline)
  const endFlow = sinceOpenFlows[currentIndex]
  const startFlow = sinceOpenFlows[baselineIndex]
  if (endFlow && startFlow) snapshot = withSinceOpenFlow(snapshot, subtractSinceOpenFlows(endFlow, startFlow))
  const priceMovePct = baseline.spot ? (current.spot - baseline.spot) / baseline.spot * 100 : 0
  const priceDirection: Direction | 'flat' = priceMovePct > 0.05 ? 'bullish' : priceMovePct < -0.05 ? 'bearish' : 'flat'
  const deltaDirection = snapshot.verdict as Direction
  const alignment: Alignment = priceDirection !== 'flat' && deltaDirection !== 'neutral'
    ? priceDirection === deltaDirection ? 'aligned' : 'diverging'
    : 'mixed'
  return { alignment, direction: deltaDirection, coverage: snapshot.summary.readPct }
}

export function ConfirmationPanel({ history, activeIndex, sinceOpenFlows, symbol = 'NIFTY', instrument = 'NIFTY', showFlowSurges = true, showDeltaRocSurges = true, onStepReplayMinute, canStepBack = false, canStepForward = false, onSelectIndex }: { history: RecordedQuoteSnapshot[]; activeIndex: number; sinceOpenFlows: Array<SinceOpenFlowSnapshot | null>; symbol?: string; instrument?: InstrumentSymbol; showFlowSurges?: boolean; showDeltaRocSurges?: boolean; onStepReplayMinute?: (direction: -1 | 1) => void; canStepBack?: boolean; canStepForward?: boolean; onSelectIndex?: (index: number) => void }) {
  const [showSpot, setShowSpot] = useState(true)
  const [spotOverlay, setSpotOverlay] = useState(true)
  const [chartStyle, setChartStyle] = useState<'line' | 'candles'>('line')
  const [candleInterval, setCandleInterval] = useState(1)
  const [chartRange, setChartRange] = useState<{ start: number; end: number; followLive: boolean } | null>(null)
  const [selectionDrag, setSelectionDrag] = useState<{ startX: number; currentX: number } | null>(null)
  const [chartHover, setChartHover] = useState<ChartHoverPoint | null>(null)
  const [surgeMarkers, setSurgeMarkers] = useState<FlowSurgeMarker[]>([])
  const sessionDate = history[0] ? new Date(history[0].at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : ''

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
  const fullSeries = useMemo(() => {
    // Ignore malformed legacy rows instead of letting one incomplete capture
    // take down the whole dashboard during replay.
    const isUsableFrame = (frame: RecordedQuoteSnapshot | undefined): frame is RecordedQuoteSnapshot =>
      Boolean(frame && typeof frame.at === 'string' && Number.isFinite(Date.parse(frame.at))
        && Number.isFinite(frame.spot) && Array.isArray(frame.legs))
    const trueOpeningIndex = history.findIndex((frame) => isUsableFrame(frame)
      && indiaTime(frame.at) >= '09:15' && indiaTime(frame.at) <= '09:20')
    const partialOpening = trueOpeningIndex < 0
    const openingIndex = trueOpeningIndex >= 0 ? trueOpeningIndex : history.findIndex(isUsableFrame)
    const opening = openingIndex >= 0 ? history[openingIndex] : null
    if (!opening) return { rows: [], opening: null, partialOpening }
    const openKeys = new Map(opening.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
    const rows = history.map((frame, index) => ({ frame, index }))
      .filter(({ frame }) => isUsableFrame(frame) && frame.at >= opening.at)
      .map(({ frame, index }) => {
      const legs = frame.legs.map((leg) => {
        const base = openKeys.get(`${leg.strike}:${leg.optionType}`)
        return { ...leg, prevOi: base?.oi ?? leg.oi, prevLtp: base?.ltp ?? leg.ltp, comparisonAvailable: Boolean(base) }
      })
      const baseSnapshot = buildPositioningSnapshot(legs, frame.spot)
      const snapshot = sinceOpenFlows[index] ? withSinceOpenFlow(baseSnapshot, sinceOpenFlows[index]!) : baseSnapshot
      return {
        at: frame.at,
        sourceIndex: index,
        time: indiaTime(frame.at),
        spot: frame.spot,
        spotMovePct: opening.spot ? (frame.spot - opening.spot) / opening.spot * 100 : 0,
        initiated: snapshot.summary.initiatedCr,
        direction: snapshot.verdict === 'bullish' || snapshot.verdict === 'bearish' ? snapshot.verdict : 'neutral',
        coverage: snapshot.summary.readPct,
      }
      })
    return { rows, opening, partialOpening }
  }, [history, sinceOpenFlows])
  const visibleHistory = useMemo(() => history.slice(0, activeIndex + 1), [history, activeIndex])
  const series = useMemo(() => {
    const rows = fullSeries.rows.filter((row) => row.sourceIndex <= activeIndex)
    const opening = fullSeries.opening
    const current = rows.at(-1) ?? null
    if (!opening) return { rows, opening: null, current, partialOpening: fullSeries.partialOpening, spotMovePct: 0, priceDirection: 'flat' as const, aligned: 'mixed' as const, persistence: 0, alignmentPersistence: 0, oneMinute: null, windows: [] }
    const spotMovePct = current && opening.spot ? (current.spot - opening.spot) / opening.spot * 100 : 0
    const priceDirection: Direction | 'flat' = spotMovePct > 0.05 ? 'bullish' : spotMovePct < -0.05 ? 'bearish' : 'flat'
    const aligned = current && priceDirection !== 'flat' && current.direction !== 'neutral'
      ? (current.direction === priceDirection ? 'aligned' : 'diverging')
      : 'mixed'
    const recent = rows.slice(-5)
    const persistence = current ? recent.filter((row) => row.direction === current.direction).length : 0
    const alignmentPersistence = current
      ? recent.filter((row) => {
        const price: Direction | 'flat' = row.spotMovePct > 0.05 ? 'bullish' : row.spotMovePct < -0.05 ? 'bearish' : 'flat'
        return price === current.direction && row.direction !== 'neutral'
      }).length
      : 0
    const endpoint = visibleHistory.at(-1)
    const oneMinute = current && endpoint ? compareWindow(endpoint, history, 1, sinceOpenFlows, activeIndex) : null
    const windows = current && endpoint ? [5, 15].map((minutes) => compareWindow(endpoint, history, minutes, sinceOpenFlows, activeIndex)) : []
    return { rows, opening, current, spotMovePct, priceDirection, aligned, persistence, alignmentPersistence, oneMinute, windows, partialOpening: fullSeries.partialOpening }
  }, [fullSeries, visibleHistory, activeIndex, history, sinceOpenFlows])
  const deltaRocSurges = useMemo(() => findDeltaRocSurges(history, instrument), [history, instrument])
  if (!series.opening || !series.current) return <section className="confirmation-panel"><strong>Price and positioning confirmation</strong><p className="context-empty">No saved option-chain captures are available for this session yet.</p></section>

  const current = series.current
  const alignedLabel = series.aligned === 'aligned' ? 'Price and positioning aligned'
    : series.aligned === 'diverging' ? 'Price and positioning diverging' : 'Mixed / near-flat'
  const directionLabel = (current.direction ?? 'neutral')[0].toUpperCase() + (current.direction ?? 'neutral').slice(1)
  const rollingConfirmed = series.windows.length === 2 && series.windows.every((window) =>
    window?.alignment === 'aligned' && window.direction === current.direction && window.coverage >= 50)
  const earlyWindowAgrees = series.oneMinute?.alignment === 'aligned'
    && series.oneMinute.direction === current.direction && series.oneMinute.coverage >= 50
  const fiveMinuteAgreesOrUnavailable = !series.windows[0]
    || (series.windows[0].alignment === 'aligned' && series.windows[0].direction === current.direction && series.windows[0].coverage >= 50)
  const earlyCandidate = !series.partialOpening && current.time >= '09:20' && series.aligned === 'aligned' && earlyWindowAgrees && fiveMinuteAgreesOrUnavailable
    && series.alignmentPersistence === 5 && current.coverage >= 50
  const entryCandidate = !series.partialOpening && series.aligned === 'aligned' && rollingConfirmed && series.alignmentPersistence === 5 && current.coverage >= 50
  const entrySide = current.direction === 'bearish' ? 'Call-side premium selling' : 'Put-side premium selling'
  const opposingWindows = series.windows.length === 2 && series.windows.every((window) =>
    window?.alignment === 'aligned' && window.direction !== current.direction)
  const exitWatch = opposingWindows || series.aligned === 'diverging'
  const actionHeadline = series.partialOpening
    ? 'Partial session · opening capture missing'
    : entryCandidate
    ? `${current.direction.toUpperCase()} · stronger confirmation · ${entrySide} candidate`
    : earlyCandidate
      ? `EARLY ${current.direction.toUpperCase()} · ${entrySide} candidate`
      : exitWatch ? 'Alignment weakened · review open exposure' : 'Wait · confirmation is incomplete'
  const chart = { width: 900, height: 300, left: 64, right: 68, bottom: 28 }
  const plotWidth = chart.width - chart.left - chart.right
  const spotTop = 12
  const spotHeight = 92
  const deltaTop = 128
  const deltaHeight = 118
  const plotBottom = deltaTop + deltaHeight
  const sessionStartMinute = 9 * 60 + 15
  const sessionEndMinute = 15 * 60 + 40
  const minuteAt = (at: string) => {
    const [hours, minutes] = indiaTime(at).split(':').map(Number)
    return hours! * 60 + minutes!
  }
  const secondsAt = (at: string) => {
    const [hours, minutes, seconds] = indiaTimeWithSeconds(at).split(':').map(Number)
    return hours! * 3600 + minutes! * 60 + seconds!
  }
  const activeRange = chartRange && minuteAt(current.at) >= chartRange.start ? chartRange : null
  const playheadMinute = minuteAt(current.at)
  const liveRangePadding = activeRange?.followLive ? activeRange.end - activeRange.start : 0
  // When a zoom selection reaches the replay/live edge, preserve its selected
  // lookback and add an equal amount of empty time to the right. This keeps
  // the current trace endpoint centered instead of pressed against the edge.
  const viewStartMinute = activeRange?.followLive
    ? playheadMinute - liveRangePadding
    : activeRange?.start ?? sessionStartMinute
  const viewEndMinute = activeRange?.followLive
    ? playheadMinute + liveRangePadding
    : activeRange?.end ?? sessionEndMinute
  const plotRows = series.rows.filter((row) => minuteAt(row.at) >= viewStartMinute && minuteAt(row.at) <= viewEndMinute)
  const spotCandles: SampledCandle[] = []
  const deltaCandles: SampledCandle[] = []
  const intervalMs = candleInterval * 60_000
  for (let index = 0; index < plotRows.length; index += 1) {
    const row = plotRows[index]!
    const bucket = Math.floor(Date.parse(row.at) / intervalMs)
    const previous = plotRows[index - 1]
    const adjacent = previous && Date.parse(row.at) - Date.parse(previous.at) <= intervalMs
    for (const [candles, value] of [[spotCandles, row.spot], [deltaCandles, row.initiated]] as const) {
      const open = adjacent ? (candles === spotCandles ? previous!.spot : previous!.initiated) : value
      const existing = candles.at(-1)
      if (existing?.bucket === bucket) {
        existing.high = Math.max(existing.high, value)
        existing.low = Math.min(existing.low, value)
        existing.close = value
        existing.rowIndex = index
      } else {
        candles.push({ bucket, open, high: Math.max(open, value), low: Math.min(open, value), close: value, rowIndex: index })
      }
    }
  }
  const spotValues = plotRows.map((row) => row.spotMovePct)
  const spotMin = spotValues.length ? Math.min(...spotValues) : 0
  const spotMax = spotValues.length ? Math.max(...spotValues) : 0
  const spotPad = Math.max((spotMax - spotMin) * 0.08, 0.01)
  const ySpotMin = spotMin - spotPad
  const ySpotMax = spotMax + spotPad
  const deltaValues = plotRows.map((row) => row.initiated)
  const deltaHighIndex = deltaValues.reduce((best, value, index) => value > deltaValues[best]! ? index : best, 0)
  const deltaLowIndex = deltaValues.reduce((best, value, index) => value < deltaValues[best]! ? index : best, 0)
  const deltaHigh = plotRows[deltaHighIndex] ?? current
  const deltaLow = plotRows[deltaLowIndex] ?? current
  const deltaMin = Math.min(0, ...deltaValues)
  const deltaMax = Math.max(0, ...deltaValues)
  const deltaPad = Math.max((deltaMax - deltaMin) * 0.08, 1)
  const yDeltaMin = deltaMin - deltaPad
  const yDeltaMax = deltaMax + deltaPad
  const xAt = (at: string) => {
    // Retain sub-minute precision so the :00 and :30 samples don't occupy the
    // same x-coordinate in the full-session chart.
    const fraction = Math.max(0, Math.min(1, (secondsAt(at) - viewStartMinute * 60) / Math.max(1, (viewEndMinute - viewStartMinute) * 60)))
    return chart.left + fraction * plotWidth
  }
  const x = (index: number) => {
    const row = plotRows[index]
    return row ? xAt(row.at) : chart.left
  }
  const ySpot = (value: number) => spotTop + (ySpotMax - value) / (ySpotMax - ySpotMin) * spotHeight
  const ySpotInChart = (value: number) => spotOverlay
    ? deltaTop + (ySpotMax - value) / (ySpotMax - ySpotMin) * deltaHeight
    : ySpot(value)
  const yDelta = (value: number) => deltaTop + (yDeltaMax - value) / (yDeltaMax - yDeltaMin) * deltaHeight
  const spotPath = plotRows.map((row, index) => `${index ? 'L' : 'M'} ${x(index).toFixed(1)} ${ySpotInChart(row.spotMovePct).toFixed(1)}`).join(' ')
  const deltaPath = plotRows.map((row, index) => `${index ? 'L' : 'M'} ${x(index).toFixed(1)} ${yDelta(row.initiated).toFixed(1)}`).join(' ')
  const divergenceAt = (index: number) => {
    const row = plotRows[index]
    if (!row) return null
    const targetAt = Date.parse(row.at) - 5 * 60_000
    let baselineIndex = -1
    for (let candidate = index - 1; candidate >= 0; candidate -= 1) {
      if (Date.parse(plotRows[candidate]!.at) <= targetAt) { baselineIndex = candidate; break }
    }
    const baseline = plotRows[baselineIndex]
    if (!baseline || targetAt - Date.parse(baseline.at) > 2 * 60_000 || !baseline.spot) return null
    const spotChangePct = (row.spot - baseline.spot) / baseline.spot * 100
    const deltaChangeCr = row.initiated - baseline.initiated
    if (Math.abs(spotChangePct) < 0.05 || Math.abs(deltaChangeCr) < 1) return null
    return (spotChangePct > 0) !== (deltaChangeCr > 0) ? { row, spotChangePct, deltaChangeCr } : null
  }
  const divergenceBands = plotRows.slice(1).flatMap((_, offset) => {
    const index = offset + 1
    const currentDivergence = divergenceAt(index)
    const previousDivergence = divergenceAt(index - 1)
    if (!currentDivergence || !previousDivergence) return []
    const left = x(index - 1)
    const right = x(index)
    return [{ index, left, width: Math.max(right - left, 1), ...currentDivergence }]
  })
  const candleWidth = Math.max(2, Math.min(10, plotWidth / Math.max(1, (viewEndMinute - viewStartMinute) / candleInterval) * 1.2))
  const plottedSurges = showFlowSurges ? surgeMarkers.flatMap((marker) => {
    if (!current || Date.parse(marker.at) > Date.parse(current.at)) return []
    let rowIndex = 0
    for (let index = 1; index < plotRows.length; index += 1) {
      if (Math.abs(Date.parse(plotRows[index].at) - Date.parse(marker.at)) < Math.abs(Date.parse(plotRows[rowIndex].at) - Date.parse(marker.at))) rowIndex = index
    }
    const row = plotRows[rowIndex]
    return row && Math.abs(Date.parse(row.at) - Date.parse(marker.at)) <= 90_000 ? [{ marker, rowIndex, row }] : []
  }) : []
  const plottedDeltaRocSurges = showDeltaRocSurges ? deltaRocSurges.flatMap((marker: DeltaRocSurge) => {
    if (!current || Date.parse(marker.at) > Date.parse(current.at)) return []
    let rowIndex = 0
    for (let index = 1; index < plotRows.length; index += 1) {
      if (Math.abs(Date.parse(plotRows[index].at) - Date.parse(marker.at)) < Math.abs(Date.parse(plotRows[rowIndex].at) - Date.parse(marker.at))) rowIndex = index
    }
    const row = plotRows[rowIndex]
    return row && Math.abs(Date.parse(row.at) - Date.parse(marker.at)) <= 90_000 ? [{ marker, rowIndex, row }] : []
  }) : []
  const pointerChartPoint = (event: ReactPointerEvent<SVGSVGElement>) => {
    const svg = event.currentTarget
    try {
      const matrix = svg.getScreenCTM()
      if (matrix) {
        const point = svg.createSVGPoint()
        point.x = event.clientX
        point.y = event.clientY
        const local = point.matrixTransform(matrix.inverse())
        return { x: local.x, y: local.y }
      }
    } catch {
      // Fall back to the element's bounds if SVG screen transforms are unavailable.
    }
    const bounds = svg.getBoundingClientRect()
    if (bounds.width <= 0 || bounds.height <= 0) return { x: chart.left, y: spotTop }
    return { x: (event.clientX - bounds.left) / bounds.width * chart.width, y: (event.clientY - bounds.top) / bounds.height * chart.height }
  }
  const clampPlotX = (value: number) => Math.max(chart.left, Math.min(chart.width - chart.right, value))
  const minuteForPlotX = (value: number) => viewStartMinute + (clampPlotX(value) - chart.left) / plotWidth * Math.max(1, viewEndMinute - viewStartMinute)
  const onChartPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return
    const point = pointerChartPoint(event)
    if (point.y < spotTop || point.y > plotBottom) return
    const x = clampPlotX(point.x)
    if (x <= chart.left || x >= chart.width - chart.right) return
    setChartHover(null)
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch {
      // Selection still works while dragging within the chart when pointer capture is unavailable.
    }
    setSelectionDrag({ startX: x, currentX: x })
  }
  const onChartPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const point = pointerChartPoint(event)
    if (selectionDrag) {
      setSelectionDrag((drag) => drag ? { ...drag, currentX: clampPlotX(point.x) } : null)
      return
    }
    if (point.x < chart.left || point.x > chart.width - chart.right || point.y < spotTop || point.y > plotBottom) {
      setChartHover(null)
      return
    }
    let rowIndex = 0
    for (let index = 1; index < plotRows.length; index += 1) {
      if (Math.abs(x(index) - point.x) < Math.abs(x(rowIndex) - point.x)) rowIndex = index
    }
    const pane: ChartHoverPoint['pane'] | null = !showSpot
      ? 'delta'
      : spotOverlay
        ? Math.abs(point.y - ySpotInChart(plotRows[rowIndex]!.spotMovePct)) <= Math.abs(point.y - yDelta(plotRows[rowIndex]!.initiated)) ? 'spot' : 'delta'
        : point.y <= spotTop + spotHeight ? 'spot' : point.y >= deltaTop ? 'delta' : null
    if (pane === null) { setChartHover(null); return }
    setChartHover({ rowIndex, pane })
  }
  const onChartPointerUp = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!selectionDrag) return
    const pointer = pointerChartPoint(event)
    const releaseX = clampPlotX(pointer.x)
    const startMinute = minuteForPlotX(selectionDrag.startX)
    const releaseMinute = minuteForPlotX(releaseX)
    if (Math.abs(releaseMinute - startMinute) < 5) {
      const targetAt = Date.parse(history[0]!.at) + releaseMinute * 60_000 - sessionStartMinute * 60_000
      let nearestIndex = 0
      for (let index = 1; index < history.length; index += 1) {
        if (Math.abs(Date.parse(history[index]!.at) - targetAt) < Math.abs(Date.parse(history[nearestIndex]!.at) - targetAt)) nearestIndex = index
      }
      onSelectIndex?.(nearestIndex)
      setSelectionDrag(null)
      setChartHover(null)
      return
    }
    const currentMinute = minuteAt(current.at)
    const firstMinute = Math.min(currentMinute, minuteForPlotX(selectionDrag.startX))
    const secondMinute = Math.min(currentMinute, releaseMinute)
    const start = Math.round(Math.min(firstMinute, secondMinute))
    const end = Math.round(Math.max(firstMinute, secondMinute))
    if (end - start >= 5) setChartRange({
      start: Math.max(sessionStartMinute, start),
      end: Math.min(sessionEndMinute, end),
      // A selection touching the replay edge becomes a centered view that
      // follows the playhead; historical selections stay fixed.
      followLive: currentMinute - end <= 1,
    })
    setSelectionDrag(null)
    setChartHover(null)
  }
  const formatMinute = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(Math.round(minute % 60)).padStart(2, '0')}`
  const hoveredRow = chartHover ? plotRows[chartHover.rowIndex] ?? null : null
  const hoveredFullIndex = hoveredRow ? fullSeries.rows.findIndex((row) => row.sourceIndex === hoveredRow.sourceIndex) : -1
  const hoverBaselineIndex = hoveredFullIndex >= 0 ? trailingBaselineIndex(fullSeries.rows, hoveredFullIndex, 15) : null
  const hoverBaseline = hoverBaselineIndex === null ? null : fullSeries.rows[hoverBaselineIndex]!
  const hoveredPriceChange = hoveredRow && hoverBaseline
    ? { points: hoveredRow.spot - hoverBaseline.spot, percent: hoverBaseline.spot ? (hoveredRow.spot - hoverBaseline.spot) / hoverBaseline.spot * 100 : 0 }
    : null
  let hoveredShortBuildups: Array<{ strike: number; optionType: 'CE' | 'PE'; deltaCr: number }> = []
  let hoveredShortBuildStatus: 'ready' | 'history' | 'gap' = 'history'
  if (hoverBaselineIndex !== null && hoveredFullIndex >= 0 && hoverBaseline) {
    const hasGap = fullSeries.rows.slice(hoverBaselineIndex + 1, hoveredFullIndex + 1).some((row, offset) => {
      const previous = fullSeries.rows[hoverBaselineIndex + offset]!
      return Date.parse(row.at) - Date.parse(previous.at) > 2 * 60_000
    })
    const startReading = sinceOpenFlows[hoverBaseline.sourceIndex]
    const endReading = hoveredRow ? sinceOpenFlows[hoveredRow.sourceIndex] : null
    if (hasGap) hoveredShortBuildStatus = 'gap'
    else if (startReading && endReading) {
      hoveredShortBuildStatus = 'ready'
      hoveredShortBuildups = [...endReading.byShortBuildup]
        .map(([key, amount]) => {
          const [strike, optionType] = key.split(':')
          return { strike: Number(strike), optionType: optionType as 'CE' | 'PE', deltaCr: Math.max(0, amount - (startReading.byShortBuildup.get(key) ?? 0)) }
        })
        .filter((row) => row.deltaCr > 0)
        .sort((a, b) => b.deltaCr - a.deltaCr)
        .slice(0, 3)
    }
  }
  const hoverTooltipLeft = hoveredRow ? Math.max(18, Math.min(82, xAt(hoveredRow.at) / chart.width * 100)) : 50

  return <section className="confirmation-panel">
    <div className="volatility-heading"><div><strong>Price and positioning confirmation</strong><span>{activeRange ? `${activeRange.followLive ? 'Centered zoom' : 'Selected window'} · ${formatMinute(viewStartMinute)}–${formatMinute(viewEndMinute)} IST` : 'Full-session axis · 09:15–15:40 IST'} · playhead {current.time} IST · accumulated capture-to-capture flow since {indiaTime(series.opening.at)}{series.partialOpening ? ' (first saved capture; opening data missed)' : ''}</span></div><div className="confirmation-actions"><div className="confirmation-style-toggle" aria-label="Chart style"><button type="button" aria-pressed={chartStyle === 'line'} onClick={() => setChartStyle('line')}>Lines</button><button type="button" aria-pressed={chartStyle === 'candles'} onClick={() => setChartStyle('candles')}>Candles</button></div><div className="confirmation-style-toggle" role="group" aria-label="Spot chart layout"><button type="button" aria-pressed={!spotOverlay} disabled={!showSpot} onClick={() => setSpotOverlay(false)}>Separate</button><button type="button" aria-pressed={spotOverlay} disabled={!showSpot} onClick={() => setSpotOverlay(true)}>Overlay</button></div><button type="button" className="confirmation-toggle" onClick={() => setChartRange(null)} disabled={!chartRange}>Reset zoom</button>{chartStyle === 'candles' && <div className="candle-interval-control" aria-label="Candle interval"><span>Interval</span><button type="button" aria-label="Decrease candle interval" disabled={candleInterval <= 1} onClick={() => setCandleInterval((minutes) => Math.max(1, minutes - 1))}>−</button><strong>{candleInterval} min</strong><button type="button" aria-label="Increase candle interval" disabled={candleInterval >= 60} onClick={() => setCandleInterval((minutes) => Math.min(60, minutes + 1))}>+</button></div>}<button type="button" className="confirmation-toggle" onClick={() => setShowSpot((visible) => !visible)}>{showSpot ? 'Hide spot' : 'Show spot'}</button><span className={`confirmation-pill ${series.aligned}`}>{alignedLabel}</span></div></div>
    {series.partialOpening && <p className="context-caveat">Opening capture is missing. Readings below compare against the first saved capture at {indiaTime(series.opening.at)} IST; this partial-session baseline cannot confirm the full-session direction or produce an entry candidate.</p>}
    <div className="confirmation-metrics">
      <article><small>{series.partialOpening ? 'Spot since first capture' : 'Spot since open'}</small><strong className={series.spotMovePct >= 0 ? 'positive' : 'negative'}>{series.spotMovePct > 0 ? '+' : ''}{series.spotMovePct.toFixed(2)}%</strong><span>{current.spot.toLocaleString('en-IN')} · ±0.05% treated as near-flat</span></article>
      <article title="Since-open and rolling windows use the same OI-plus-premium classifier."><small>Initiated direction · premium-based</small><strong className={current.direction === 'bullish' ? 'positive' : current.direction === 'bearish' ? 'negative' : ''}>{directionLabel}</strong><span>{formatCr(current.initiated)} Cr · {current.coverage}% classified</span></article>
      <article><small>Same direction · last 5 captures</small><strong>{series.persistence}/5</strong><span>{series.rows.length < 5 ? 'Early sample; fewer than five points' : `Current read is ${series.persistence} of the last 5 captures`}</span></article>
    </div>
    <div className={`confirmation-action-card ${entryCandidate ? 'candidate' : exitWatch ? 'exit-watch' : 'waiting'}`}>
      <div className="confirmation-action-title"><small>Paper-trade decision aid · experimental</small><strong>{actionHeadline}</strong></div>
      <div><span>Entry check</span><p>{series.partialOpening
        ? `No entry candidate: opening data was missed. This partial reading compares price and positioning only from the first saved capture at ${indiaTime(series.opening.at)} IST.`
        : entryCandidate
        ? `Since-open, 5-minute and 15-minute price/positioning reads agree, with ${series.alignmentPersistence}/5 recent captures aligned. Review the ${entrySide.toLowerCase()} idea against your strike, premium and risk limits.`
        : earlyCandidate
          ? `Early read: since-open and 1-minute readings agree, the available 5-minute read is not opposing, and all 5 recent captures align. This is lower-confidence; use it as an early paper candidate while waiting for the 5-minute and 15-minute checks to mature.`
          : 'Early candidate requires since-open + 1-minute agreement and 5/5 aligned recent captures from 09:20 onward. The stronger tier also requires the 5-minute and 15-minute reads to agree.'}</p></div>
      <div><span>Exit review</span><p>{exitWatch
        ? 'Price and positioning are no longer aligned, or the short windows point the other way. Review any open paper exposure and your preset premium stop.'
        : `If using this bias for a paper position, review it if both short windows turn against the entry direction or your preset premium stop is reached.`}</p></div>
      <small className="confirmation-action-note">Directional context only; early candidates have less confirmation. This does not choose a strike, size, or stop and is not validated as a profitable strategy.</small>
    </div>
    {current.coverage < 50 && <p className="context-caveat">Low classified coverage: less than half of the observed OI change has a usable premium-based category. Treat the direction summary cautiously.</p>}
    {onStepReplayMinute && <div className="confirmation-replay-controls" aria-label="Replay controls"><span>Replay · {current.time} IST</span><button type="button" className="replay-step" aria-label="Step replay back 30 seconds" title="Step replay back 30 seconds" disabled={!canStepBack} onClick={() => onStepReplayMinute(-1)}>−30 sec</button><button type="button" className="replay-step" aria-label="Step replay forward 30 seconds" title="Step replay forward 30 seconds" disabled={!canStepForward} onClick={() => onStepReplayMinute(1)}>+30 sec</button></div>}
    <div className="confirmation-chart-wrap">
      {plotRows.length < 2 ? <p className="context-empty">The chart appears after at least two captures in the selected period.</p> : <svg className={`confirmation-chart ${selectionDrag ? 'selecting' : ''}`} viewBox={`0 0 ${chart.width} ${chart.height}`} role="img" aria-label={`${symbol} spot and initiated delta ${spotOverlay ? 'overlaid in one pane with separate scales' : 'in separate panes'}; click to select replay time including later captures, or drag to select a time range`} onPointerDown={onChartPointerDown} onPointerMove={onChartPointerMove} onPointerUp={onChartPointerUp} onPointerCancel={() => setSelectionDrag(null)} onPointerLeave={() => setChartHover(null)}>
        <rect x={chart.left} y={spotTop} width={plotWidth} height={plotBottom - spotTop} fill="transparent" pointerEvents="all" />
        {[0, 1, 2, 3, 4].map((tick) => {
          const fraction = tick / 4
          const spotY = spotOverlay ? deltaTop + fraction * deltaHeight : spotTop + fraction * spotHeight
          const deltaY = deltaTop + fraction * deltaHeight
          const spotValue = ySpotMax - fraction * (ySpotMax - ySpotMin)
          const deltaValue = yDeltaMax - fraction * (yDeltaMax - yDeltaMin)
          return <g key={tick}>
            {showSpot && <>{!spotOverlay && <line x1={chart.left} x2={chart.width - chart.right} y1={spotY} y2={spotY} stroke="#263640" strokeDasharray="3 4" />}<text x={chart.left - 8} y={spotY + 4} textAnchor="end" fill="#45d483" fontSize="11">{spotValue.toFixed(2)}%</text></>}
            <line x1={chart.left} x2={chart.width - chart.right} y1={deltaY} y2={deltaY} stroke="#263640" strokeDasharray="3 4" />
            <text x={chart.width - chart.right + 8} y={deltaY + 4} textAnchor="start" fill="#ff7373" fontSize="11">{deltaValue.toFixed(0)}</text>
          </g>
        })}
        {divergenceBands.map(({ index, left, width, row, spotChangePct, deltaChangeCr }) => <rect
          key={`five-minute-divergence-${index}`}
          x={left} y={spotOverlay ? deltaTop : spotTop}
          width={width}
          height={spotOverlay ? deltaHeight : plotBottom - spotTop}
          className="confirmation-divergence-band">
          <title>{`${row.time} IST · 5-minute trend divergence · spot ${spotChangePct > 0 ? '+' : ''}${spotChangePct.toFixed(2)}% while initiated delta ${deltaChangeCr > 0 ? '+' : ''}${deltaChangeCr.toFixed(0)} Cr`}</title>
        </rect>)}
        <line x1={chart.left} x2={chart.width - chart.right} y1={yDelta(0)} y2={yDelta(0)} stroke="#65757e" />
        {showSpot && <>
          {chartStyle === 'line' ? <>
            <path d={spotPath} fill="none" stroke="#45d483" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
            {plotRows.map((row, index) => <circle key={row.at} cx={x(index)} cy={ySpotInChart(row.spotMovePct)} r="2.2" fill="#45d483"><title>{row.time} IST · {symbol} {row.spot.toLocaleString('en-IN')} · {row.spotMovePct > 0 ? '+' : ''}{row.spotMovePct.toFixed(2)}% from {series.partialOpening ? 'first capture' : 'open'}</title></circle>)}
          </> : spotCandles.map((candle) => {
            const row = plotRows[candle.rowIndex]!
            const openY = ySpotInChart((candle.open - series.opening!.spot) / series.opening!.spot * 100)
            const closeY = ySpotInChart((candle.close - series.opening!.spot) / series.opening!.spot * 100)
            const highY = ySpotInChart((candle.high - series.opening!.spot) / series.opening!.spot * 100)
            const lowY = ySpotInChart((candle.low - series.opening!.spot) / series.opening!.spot * 100)
            const color = candle.close > candle.open ? '#54c5b4' : candle.close < candle.open ? '#ff8c7a' : '#91a1aa'
            return <g key={`spot-${candle.bucket}`}>
              <line x1={x(candle.rowIndex)} x2={x(candle.rowIndex)} y1={highY} y2={lowY} stroke={color} strokeWidth="1" />
              <rect x={x(candle.rowIndex) - candleWidth / 2} y={Math.min(openY, closeY)} width={candleWidth} height={Math.max(1, Math.abs(closeY - openY))} fill={color} stroke={color} strokeWidth="0.7">
            <title>{row.time} IST · sampled {candleInterval}-minute {symbol} candle · O {candle.open.toLocaleString('en-IN')} · H {candle.high.toLocaleString('en-IN')} · L {candle.low.toLocaleString('en-IN')} · C {candle.close.toLocaleString('en-IN')}</title>
              </rect>
            </g>
          })}
          {minuteAt(current.at) >= viewStartMinute && minuteAt(current.at) <= viewEndMinute && <circle cx={x(plotRows.length - 1)} cy={ySpotInChart(current.spotMovePct)} r="4" fill="#45d483" stroke="#ffffff" strokeWidth="1.5"><title>{`Current ${symbol} spot ${current.spot.toLocaleString('en-IN')} · ${current.spotMovePct > 0 ? '+' : ''}${current.spotMovePct.toFixed(2)}% from open at ${current.time} IST`}</title></circle>}
        </>}
        {chartStyle === 'line' ? <path d={deltaPath} fill="none" stroke="#ff7373" strokeWidth="2.5" vectorEffect="non-scaling-stroke" /> : deltaCandles.map((candle) => {
          const row = plotRows[candle.rowIndex]!
          const openY = yDelta(candle.open)
          const closeY = yDelta(candle.close)
          const highY = yDelta(candle.high)
          const lowY = yDelta(candle.low)
          const color = candle.close > candle.open ? '#54c5b4' : candle.close < candle.open ? '#ff8c7a' : '#91a1aa'
          return <g key={`delta-${candle.bucket}`}>
            <line x1={x(candle.rowIndex)} x2={x(candle.rowIndex)} y1={highY} y2={lowY} stroke={color} strokeWidth="1" />
            <rect x={x(candle.rowIndex) - candleWidth / 2} y={Math.min(openY, closeY)} width={candleWidth} height={Math.max(1, Math.abs(closeY - openY))} fill={color} stroke={color} strokeWidth="0.7">
              <title>{row.time} IST · initiated delta sampled {candleInterval}-minute candle · O {candle.open.toFixed(1)} · H {candle.high.toFixed(1)} · L {candle.low.toFixed(1)} · C {candle.close.toFixed(1)} Cr</title>
            </rect>
          </g>
        })}
        {[{ row: deltaHigh, label: 'High Δ', color: '#ffd166' }, ...(deltaLowIndex === deltaHighIndex ? [] : [{ row: deltaLow, label: 'Low Δ', color: '#ff9f8e' }])].map(({ row, label, color }) => {
          const rowIndex = plotRows.indexOf(row)
          const markerX = x(rowIndex)
          const markerY = yDelta(row.initiated)
          return <g key={label} className="confirmation-delta-extreme">
            <line x1={chart.left} x2={chart.width - chart.right + 2} y1={markerY} y2={markerY} stroke={color} strokeWidth="1" strokeDasharray="5 4" opacity="0.58" vectorEffect="non-scaling-stroke" />
            <circle cx={markerX} cy={markerY} r="4.5" fill="#101a22" stroke={color} strokeWidth="2" />
            <text x={chart.width - chart.right + 8} y={markerY + 3.5} textAnchor="start" fill={color} fontSize="9.5" fontWeight="800">{label === 'High Δ' ? 'H' : 'L'} {row.initiated > 0 ? '+' : ''}{formatCr(row.initiated)}</text>
            <title>{`${label}: ${row.initiated > 0 ? '+' : ''}${row.initiated.toFixed(1)} Cr at ${row.time} IST`}</title>
          </g>
        })}
        {minuteAt(current.at) >= viewStartMinute && minuteAt(current.at) <= viewEndMinute && <g className="confirmation-delta-current">
          <line x1={chart.left} x2={chart.width - chart.right + 2} y1={yDelta(current.initiated)} y2={yDelta(current.initiated)} stroke="#ffffff" strokeWidth="1.2" strokeDasharray="5 3" opacity="0.85" vectorEffect="non-scaling-stroke" />
          <rect x={chart.width - chart.right + 2} y={yDelta(current.initiated) - 9} width={chart.right - 4} height="18" rx="3" fill="#f2f5ff" />
          <text className="confirmation-current-value" x={chart.width - chart.right / 2} y={yDelta(current.initiated) + 3.5} textAnchor="middle" fill="#101a22" fontSize="9.5" fontWeight="800">{current.initiated > 0 ? '+' : ''}{formatCr(current.initiated)}</text>
          <title>{`Current delta: ${current.initiated > 0 ? '+' : ''}${current.initiated.toFixed(1)} Cr at ${current.time} IST`}</title>
        </g>}
        {plottedSurges.map(({ marker, rowIndex, row }) => <circle
          key={`confirmation-surge-${marker.at}`}
          cx={x(rowIndex)} cy={yDelta(row.initiated)} r="6"
          className={`confirmation-surge-ring ${marker.direction}`}>
          <title>{`${row.time} IST · confirmed ${marker.direction} flow burst · 5 min ${marker.fiveMinuteCr > 0 ? '+' : ''}${marker.fiveMinuteCr.toFixed(0)} Cr · 15 min ${marker.fifteenMinuteCr > 0 ? '+' : ''}${marker.fifteenMinuteCr.toFixed(0)} Cr`}</title>
        </circle>)}
        {plottedDeltaRocSurges.map(({ marker, rowIndex, row }) => <path
          key={`confirmation-delta-roc-${marker.at}`}
          d={`M ${x(rowIndex)} ${yDelta(row.initiated) - 7} l 7 7 l -7 7 l -7 -7 Z`}
          className={`confirmation-delta-roc-marker ${marker.direction}`}>
          <title>{`${row.time} IST · early ${marker.direction} delta ROC reversal · ${marker.drawdownPct.toFixed(0)}% from ${marker.referenceCr.toFixed(0)} Cr swing point · ${marker.rocCrPerMinute > 0 ? '+' : ''}${marker.rocCrPerMinute.toFixed(0)} Cr/min · ${marker.readPct}% read`}</title>
        </path>)}
        {hoveredRow && <line x1={xAt(hoveredRow.at)} x2={xAt(hoveredRow.at)} y1={spotTop} y2={plotBottom} className="confirmation-hover-crosshair" pointerEvents="none" />}
        {[0, 0.25, 0.5, 0.75, 1].map((fraction) => {
          const position = chart.left + fraction * plotWidth
          return <text key={fraction} x={position} y={chart.height - 6} textAnchor={fraction === 0 ? 'start' : fraction === 1 ? 'end' : 'middle'} fill="#91a1aa" fontSize="11">{formatMinute(viewStartMinute + fraction * (viewEndMinute - viewStartMinute))}</text>
        })}
        {selectionDrag && <rect x={Math.min(selectionDrag.startX, selectionDrag.currentX)} y={spotTop} width={Math.abs(selectionDrag.currentX - selectionDrag.startX)} height={plotBottom - spotTop} className="confirmation-selection-band" />}
        {showSpot && <text x="8" y={(spotOverlay ? deltaTop : spotTop) + 12} fill="#45d483" fontSize="10" fontWeight="700">SPOT · % FROM OPEN</text>}
        <text x={spotOverlay && showSpot ? chart.left + 112 : 8} y={deltaTop + 12} fill="#ff7373" fontSize="10" fontWeight="700">INITIATED Δ · Cr</text>
      </svg>}
      {hoveredRow && chartHover && <div className={`confirmation-hover-tooltip ${chartHover.pane}`} style={{ left: `${hoverTooltipLeft}%` }}>
        {chartHover.pane === 'spot' ? <><strong>{indiaTimeWithSeconds(hoveredRow.at)} IST · {symbol} spot</strong><span>Spot {hoveredRow.spot.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>{hoveredPriceChange && hoverBaseline ? <span>Last 15 min: {hoveredPriceChange.points > 0 ? '+' : ''}{hoveredPriceChange.points.toFixed(2)} pts ({hoveredPriceChange.percent > 0 ? '+' : ''}{hoveredPriceChange.percent.toFixed(2)}%) · from {hoverBaseline.time}</span> : <span>15-minute spot comparison unavailable</span>}</> : <><strong>{indiaTimeWithSeconds(hoveredRow.at)} IST · initiated Δ</strong><span>{hoveredRow.initiated > 0 ? '+' : ''}{formatCr(hoveredRow.initiated)} Cr · {hoveredRow.coverage}% classified</span><strong>Largest short buildup · last 15 min</strong>{hoveredShortBuildStatus === 'history' ? <span>Need 15 minutes of earlier captures</span> : hoveredShortBuildStatus === 'gap' ? <span>Capture gap in this 15-minute window</span> : hoveredShortBuildups.length ? hoveredShortBuildups.map((row) => <span key={`${row.strike}:${row.optionType}`}>Short {row.optionType} {row.strike.toLocaleString('en-IN')} · {formatCr(row.deltaCr)} Cr Δ exposure</span>) : <span>No classified short buildup in this window</span>}<span className="confirmation-hover-note">OI increase + premium decrease · estimated flow, not open short inventory</span></>}
      </div>}
    </div>
    <p className="context-caveat">Drag across the chart to zoom into that time range. {activeRange && <button type="button" className="confirmation-inline-reset" onClick={() => setChartRange(null)}>Show full day</button>}</p>
    <div className="confirmation-legend">{showSpot && <span><i className="spot-legend" /> {symbol} spot</span>}{chartStyle === 'line' ? <span><i className="position-legend" /> Accumulated initiated flow since {series.partialOpening ? 'first capture' : 'open'}</span> : <><span><i className="candle-up-legend" /> Reading higher than previous</span><span><i className="candle-down-legend" /> Reading lower than previous</span></>}<span><i className="divergence-legend" /> 5-minute trend divergence</span>{plottedSurges.length > 0 && <span><i className="surge-ring-legend" /> Confirmed flow surge</span>}{plottedDeltaRocSurges.length > 0 && <span><i className="delta-roc-legend" /> Early delta ROC reversal surge</span>}</div>
    {chartStyle === 'candles' && <p className="context-caveat">{candleInterval}-minute candles are reconstructed from stored samples; their high and low show observed samples, not every market change during the interval.</p>}
    <p className="context-caveat">“Aligned” alone only means price movement and the positioning classification agree beyond the near-flat band; it is not a probability. The paper candidate above adds 5-minute, 15-minute, and persistence checks, but has not been backtested. The chart’s axes use percent from open and Cr, so their heights are not directly comparable. No VWAP is shown because this capture stores spot, not underlying traded volume.</p>
  </section>
}
