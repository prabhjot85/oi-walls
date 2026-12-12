import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'
import { buildPositioningSnapshot } from '../../engine/classify'
import { buildPremiumBasedPositioningSnapshot } from '../../engine/sinceOpenFlow'
import { buildSinceOpenFlowSeries } from '../../engine/sinceOpenFlow'
import { buildOiWallHistory, type OIWallPoint, type OIWallProfileRow } from '../../engine/oiWalls'
import { COMMODITY_SYMBOLS, INDEX_SYMBOLS, STOCK_SYMBOLS, INSTRUMENT_LABELS, isCommoditySymbol, isIndexSymbol, type InstrumentSymbol } from '../../types/market'
import type { NewAppNotification } from '../../types/notification'
import { formatCr } from '../../utils/format'
import { selectGammaWallStrikes } from '../../utils/gammaWalls'
import { OIBuildsTab } from './OIBuildsTab'

function sessionDate(at: string): string {
  return new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

function sessionTime(at: string): string {
  return new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
}

function clockLabel(minute: number): string {
  const rounded = Math.round(minute)
  return `${String(Math.floor(rounded / 60)).padStart(2, '0')}:${String(rounded % 60).padStart(2, '0')}`
}

const sessionClockFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const IST_OFFSET_MS = 330 * 60_000
const formatIstClockMs = (ms: number): string => new Date(ms + IST_OFFSET_MS).toISOString().slice(11, 19)
const formatIstClock = (at: string): string => formatIstClockMs(Date.parse(at))
const istDayMs = (ms: number): string => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10)
const sessionSecondsMs = (ms: number): number => {
  const local = new Date(ms + IST_OFFSET_MS)
  return local.getUTCHours() * 3600 + local.getUTCMinutes() * 60 + local.getUTCSeconds()
}
const OI_WALL_SHORT_BUILD_WINDOW_MS = 5 * 60_000
const OI_WALL_SHORT_BUILD_MAX_BASELINE_AGE_MS = OI_WALL_SHORT_BUILD_WINDOW_MS + 2 * 60_000
type OIWallBarMetric = 'total' | 'change' | 'change-5m' | 'change-15m' | 'change-30m' | 'premium-change' | 'premium-change-30m' | 'writing' | 'net-delta' | 'net-delta-5m' | 'net-delta-30m'
const OI_WALL_BAR_METRICS: OIWallBarMetric[] = ['total', 'change', 'change-5m', 'change-15m', 'change-30m', 'premium-change', 'premium-change-30m', 'writing', 'net-delta', 'net-delta-5m', 'net-delta-30m']

function initialOiWallUrlState() {
  const query = new URLSearchParams(window.location.search)
  const requestedSymbol = query.get('symbol') as InstrumentSymbol | null
  const validSymbols = [...INDEX_SYMBOLS, ...STOCK_SYMBOLS, ...COMMODITY_SYMBOLS] as InstrumentSymbol[]
  const symbol = requestedSymbol && validSymbols.includes(requestedSymbol) ? requestedSymbol : 'NIFTY'
  const requestedMetric = query.get('metric') as OIWallBarMetric | null
  return {
    symbol,
    metric: requestedMetric && OI_WALL_BAR_METRICS.includes(requestedMetric) ? requestedMetric : 'change' as OIWallBarMetric,
    session: query.get('session') ?? '',
    at: query.get('at') && Number.isFinite(Date.parse(query.get('at')!)) ? query.get('at') : null,
  }
}

function lowerBoundMs(timesMs: readonly number[], targetMs: number): number {
  let low = 0
  let high = timesMs.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (timesMs[middle]! < targetMs) low = middle + 1
    else high = middle
  }
  return low
}

function lowerBoundAt<T extends { at: string }>(rows: readonly T[], targetMs: number): number {
  let low = 0
  let high = rows.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (Date.parse(rows[middle]!.at) < targetMs) low = middle + 1
    else high = middle
  }
  return low
}

function ReplayStatus({ at, isLiveSession, followingLatest }: { at: string; isLiveSession: boolean; followingLatest: boolean }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!isLiveSession || !followingLatest) return
    const timer = window.setInterval(() => setNow(Date.now()), 5_000)
    return () => window.clearInterval(timer)
  }, [isLiveSession, followingLatest])

  if (!isLiveSession) return <span className="oi-wall-state historical">HISTORICAL · {formatIstClock(at)} IST</span>
  if (!followingLatest) return <span className="oi-wall-state replay">REPLAY · {formatIstClock(at)} IST</span>
  const ageSeconds = Math.max(0, Math.floor((now - Date.parse(at)) / 1_000))
  const freshness = ageSeconds < 45 ? `updated ${ageSeconds}s ago` : `last capture ${Math.floor(ageSeconds / 60)}m ago`
  return <span className={`oi-wall-state ${ageSeconds < 45 ? 'live' : 'stale'}`}><i aria-hidden="true" />{ageSeconds < 45 ? 'LIVE' : 'STALE'} · {freshness}</span>
}

function sessionSeconds(at: string): number {
  const parts = sessionClockFormatter.formatToParts(new Date(at))
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0)
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0)
  const second = Number(parts.find((part) => part.type === 'second')?.value ?? 0)
  return hour * 3600 + minute * 60 + second
}

function timeLabel(day: string): string {
  return new Date(`${day}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', weekday: 'short', timeZone: 'Asia/Kolkata' })
}

interface StrikeGamma { strike: number; weight: number; callWeight: number; putWeight: number }
interface PinPressureRow extends StrikeGamma { rank: number; pressurePct: number; gammaSharePct: number; oi: number; oiChange: number | null; callDeltaCr: number | null; putDeltaCr: number | null; netDeltaCr: number | null }
interface NearbyStrikeDelta { strike: number; initiatedCr: number | null }
interface ShortBuildupStrike { strike: number; optionType: 'CE' | 'PE'; deltaCr: number }
type PinState = 'LOCKED' | 'BREAKING' | 'STABLE' | 'WEAK / CONTESTED' | 'SHIFTING' | 'NO GAMMA DATA'
interface PinTransition { index: number; at: string; state: PinState; label: string; pin: number | null; kind: 'session-start' | 'state' | 'pin-flip' }
interface PinPoint {
  at: string
  spot: number
  atm: number | null
  nearbyStrikeDeltas: NearbyStrikeDelta[]
  shortBuildupStrikes: ShortBuildupStrike[]
  pin: number | null
  pinNetDeltaCr: number | null
  rawPin: number | null
  rawLeadPct: number | null
  challengerLeadPct: number | null
  pendingCaptures: number
  contested: boolean
  bias: 'bullish' | 'bearish' | 'neutral' | 'unknown'
  initiatedCr: number | null
  readPct: number
  marketInitiatedCr: number | null
  marketReadPct: number
  pinBaselineAt: string | null
  pinBaselineReason: 'pin set' | 'pin flip' | 'expiry change' | null
  pinFlip: boolean
  strikeFlows: Array<{ strike: number; initiatedCr: number; readPct: number }>
  state: PinState
  stateExplanation: string
}

const PIN_SWITCH_MARGIN_PCT = 10
const PIN_SWITCH_CONFIRMATIONS = 3
const MAX_FLOW_GAP_MS = 2 * 60_000
const PIN_LANE_SHORT_BUILD_WINDOW_MS = 5 * 60_000
const PIN_LANE_SHORT_BUILD_MAX_BASELINE_AGE_MS = PIN_LANE_SHORT_BUILD_WINDOW_MS + MAX_FLOW_GAP_MS

function gammaConcentrations(snapshot: RecordedQuoteSnapshot): StrikeGamma[] {
  const byStrike = new Map<number, StrikeGamma>()
  for (const leg of snapshot.legs) {
    if (!Number.isFinite(leg.gamma) || !Number.isFinite(leg.oi) || leg.gamma! <= 0 || leg.oi <= 0) continue
    const row = byStrike.get(leg.strike) ?? { strike: leg.strike, weight: 0, callWeight: 0, putWeight: 0 }
    const weight = leg.gamma! * leg.oi
    row.weight += weight
    if (leg.optionType === 'CE') row.callWeight += weight
    else row.putWeight += weight
    byStrike.set(leg.strike, row)
  }
  return [...byStrike.values()].sort((a, b) => b.weight - a.weight)
}

function pinPressureRows(snapshot: RecordedQuoteSnapshot, baseline: RecordedQuoteSnapshot | null): PinPressureRow[] {
  const concentrations = gammaConcentrations(snapshot)
  const leaderWeight = concentrations[0]?.weight ?? 0
  const grossWeight = concentrations.reduce((sum, row) => sum + row.weight, 0)
  const baselineByKey = new Map((baseline?.legs ?? []).map((leg) => [`${leg.strike}:${leg.optionType}`, leg.oi]))
  const strikeRows = buildPositioningSnapshot(snapshot.legs, snapshot.spot).strikes
  return concentrations.slice(0, 5).map((row, index) => {
    const legs = snapshot.legs.filter((leg) => leg.strike === row.strike)
    const oi = legs.reduce((sum, leg) => sum + leg.oi, 0)
    const oiChange = baseline && legs.every((leg) => baselineByKey.has(`${leg.strike}:${leg.optionType}`))
      ? legs.reduce((sum, leg) => sum + leg.oi - (baselineByKey.get(`${leg.strike}:${leg.optionType}`) ?? leg.oi), 0)
      : null
    const call = legs.find((leg) => leg.optionType === 'CE')
    const put = legs.find((leg) => leg.optionType === 'PE')
    const callDeltaCr = call ? call.oi * Math.abs(call.delta) * snapshot.spot / 1e7 : null
    const putDeltaCr = put ? -(put.oi * Math.abs(put.delta) * snapshot.spot / 1e7) : null
    return {
      ...row,
      rank: index + 1,
      pressurePct: leaderWeight > 0 ? row.weight / leaderWeight * 100 : 0,
      gammaSharePct: grossWeight > 0 ? row.weight / grossWeight * 100 : 0,
      oi,
      oiChange,
      callDeltaCr,
      putDeltaCr,
      netDeltaCr: strikeRows.find((strike) => strike.strike === row.strike)?.stateDeltaCr ?? null,
    }
  })
}

interface StrikeFlowStep { strike: number; initiatedCr: number; totalChangedOi: number; classifiedChangedOi: number }

function initiatedDeltaStep(current: RecordedQuoteSnapshot, previous: RecordedQuoteSnapshot): StrikeFlowStep[] | null {
  const elapsed = Date.parse(current.at) - Date.parse(previous.at)
  if (elapsed <= 0 || elapsed > MAX_FLOW_GAP_MS || (current.expiry && previous.expiry && current.expiry !== previous.expiry)) return null
  const previousKeys = new Set(previous.legs.map((leg) => `${leg.strike}:${leg.optionType}`))
  const matched = current.legs.some((leg) => previousKeys.has(`${leg.strike}:${leg.optionType}`))
  if (!matched) return null
  const reading = buildPremiumBasedPositioningSnapshot(current, previous)
  return reading.strikes.map((row) => {
    const changed = [row.call, row.put].filter((leg) => leg !== null && leg.deltaOi !== 0)
    const totalChangedOi = changed.reduce((sum, leg) => sum + Math.abs(leg!.deltaOi), 0)
    const classifiedChangedOi = changed
      .filter((leg) => leg!.oiClass !== 'unclassified' && leg!.oiClass !== 'no_change')
      .reduce((sum, leg) => sum + Math.abs(leg!.deltaOi), 0)
    return { strike: row.strike, initiatedCr: row.initiatedDeltaCr, totalChangedOi, classifiedChangedOi }
  })
}

function strikeStepFor(snapshot: RecordedQuoteSnapshot): number {
  const strikes = [...new Set(snapshot.legs.map((leg) => leg.strike))].sort((a, b) => a - b)
  const gaps = strikes.slice(1).map((strike, index) => strike - strikes[index]!)
  return gaps.length ? Math.min(...gaps) : 50
}

function OIWallReplay({ points, scalePoints, snapshots, selectPoint, onReplayAt, onReplayStep, canReplayBack, canReplayForward, initiatedDeltaSeries, scaleInitiatedDeltaSeries, symbol, session, onNotification, isLive, followingLatest, chartRange, onChartRangeChange, priceMode, ignoreOpeningFiveMinutes, oiCompareStartAt, compareTimes, compareStartIndex, compareEndIndex, chartClickTarget, onCompareStart, onCompareEnd, onChartClickTarget, onReplayLatest, expanded, barMetric, setBarMetric, oiBuilds, timelineLength, timelineIndex, onTimelineIndexChange }: { points: OIWallPoint[]; scalePoints: OIWallPoint[]; snapshots: RecordedQuoteSnapshot[]; selectPoint: (index: number) => void; onReplayAt?: (at: string) => void; onReplayStep: (minutes: number) => void; canReplayBack: boolean; canReplayForward: boolean; initiatedDeltaSeries: Array<{ initiatedCr: number; readPct: number } | null>; scaleInitiatedDeltaSeries: Array<{ initiatedCr: number; readPct: number } | null>; symbol: InstrumentSymbol; session: string; onNotification?: (notification: NewAppNotification) => void; isLive: boolean; followingLatest: boolean; chartRange: { start: number; end: number } | null; onChartRangeChange: (range: { start: number; end: number } | null) => void; priceMode: 'spot' | 'futures'; ignoreOpeningFiveMinutes: boolean; oiCompareStartAt: string | null; compareTimes: string[]; compareStartIndex: number; compareEndIndex: number; chartClickTarget: 'start' | 'end'; onCompareStart: (at: string) => void; onCompareEnd: (at: string) => void; onChartClickTarget: (target: 'start' | 'end') => void; onReplayLatest: () => void; expanded: boolean; barMetric: OIWallBarMetric; setBarMetric: (metric: OIWallBarMetric) => void; oiBuilds?: ReactNode; timelineLength: number; timelineIndex: number; onTimelineIndexChange: (index: number) => void }) {
  const svgRef = useRef<SVGSVGElement>(null)
  const chartCanvasRef = useRef<HTMLDivElement>(null)
  const [chartWidth, setChartWidth] = useState(900)
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const [selectionDrag, setSelectionDrag] = useState<{ startX: number; endX: number } | null>(null)
  const selectionStartRef = useRef<{ x: number; minute: number } | null>(null)
  const [showGoldenStrikeTimers, setShowGoldenStrikeTimers] = useState(() => localStorage.getItem('hedgewall:oi-wall-golden-timers') !== 'hidden')
  const [showTotalOiWalls, setShowTotalOiWalls] = useState(() => localStorage.getItem('hedgewall:oi-wall-raw-walls') !== 'hidden')
  const lastGoldenStrike = useRef<{ key: string; at: string; strike: number | null } | null>(null)
  const liveReadout = scalePoints.at(-1)
  useEffect(() => {
    const canvas = chartCanvasRef.current
    if (!canvas) return
    const updateWidth = () => {
      const nextWidth = Math.round(canvas.clientWidth)
      if (nextWidth > 0) setChartWidth((current) => current === nextWidth ? current : nextWidth)
    }
    updateWidth()
    const observer = new ResizeObserver(updateWidth)
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [])
  const width = chartWidth
  const height = expanded ? 600 : 420
  const left = 48
  const wideProfile = width >= 900
  const timelineLeft = wideProfile
    ? Math.min(550, Math.max(450, Math.round(width * 0.37)))
    : width >= 720
      ? Math.min(410, Math.max(380, Math.round(width * 0.46)))
      : Math.min(360, Math.max(250, Math.round(width * 0.56)))
  // Reserve a right-side annotation gutter so price and wall pills stay outside the trace.
  const right = 154
  const top = 22
  const commodityOiOnly = isCommoditySymbol(symbol)
  const bottom = commodityOiOnly ? 38 : 88
  const plotWidth = width - timelineLeft - right
  const plotHeight = height - top - bottom
  const sessionStart = 9 * 60 + 15
  const sessionEnd = 15 * 60 + 40
  const viewStart = chartRange?.start ?? sessionStart
  const viewEnd = chartRange?.end ?? sessionEnd
  const scaleTimesMs = useMemo(() => scalePoints.map((point) => Date.parse(point.at)), [scalePoints])
  const selectableMinutes = useMemo(() => scaleTimesMs.map((ms) => sessionSecondsMs(ms) / 60), [scaleTimesMs])
  const pointTimesMs = useMemo(() => scaleTimesMs.slice(0, points.length), [scaleTimesMs, points.length])
  const minutes = useMemo(() => selectableMinutes.slice(0, points.length), [selectableMinutes, points.length])
  const readout = points.at(-1) ?? scalePoints.at(-1)!
  const snapshotTimesMs = useMemo(() => snapshots.map((snapshot) => Date.parse(snapshot.at)), [snapshots])
  const snapshotByAt = useMemo(() => new Map(snapshots.map((snapshot) => [snapshot.at, snapshot])), [snapshots])
  const readoutSnapshotIndex = lowerBoundMs(snapshotTimesMs, Date.parse(readout.at) + 1) - 1
  const selectedSnapshot = snapshotByAt.get(readout.at) ?? snapshots[readoutSnapshotIndex]
  const gammaExposureByStrike = useMemo(() => {
    const exposureByStrike = new Map<number, { callCr: number; putCr: number; netCr: number; hasGamma: boolean }>()
    if (!selectedSnapshot || !Number.isFinite(selectedSnapshot.spot) || selectedSnapshot.spot <= 0) return exposureByStrike
    for (const leg of selectedSnapshot.legs) {
      if (!Number.isFinite(leg.oi) || leg.oi < 0 || !Number.isFinite(leg.gamma) || leg.gamma! < 0) continue
      const exposure = leg.gamma! * leg.oi * selectedSnapshot.spot * selectedSnapshot.spot * 0.01 / 1e7
      const row = exposureByStrike.get(leg.strike) ?? { callCr: 0, putCr: 0, netCr: 0, hasGamma: false }
      if (leg.optionType === 'CE') row.callCr += exposure
      else row.putCr += exposure
      row.netCr += leg.optionType === 'CE' ? exposure : -exposure
      row.hasGamma = true
      exposureByStrike.set(leg.strike, row)
    }
    return exposureByStrike
  }, [selectedSnapshot])
  const gammaClassForStrike = (strike: number | undefined) => {
    if (strike === undefined) return 'gamma-unavailable'
    const gamma = gammaExposureByStrike.get(strike)
    if (!gamma?.hasGamma) return 'gamma-unavailable'
    return gamma.netCr > 0 ? 'gamma-positive' : gamma.netCr < 0 ? 'gamma-negative' : 'gamma-neutral'
  }
  const rollingOiChangeByWindow = useMemo(() => {
    const result = new Map<number, Map<string, Map<string, number>>>()
    const ordered = [...snapshots].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    const groups = new Map<string, typeof ordered>()
    for (const snapshot of ordered) {
      const key = `${sessionDate(snapshot.at)}:${snapshot.expiry ?? ''}`
      const group = groups.get(key) ?? []
      group.push(snapshot)
      groups.set(key, group)
    }
    for (const windowMinutes of [5, 15, 30]) {
      const byAt = new Map<string, Map<string, number>>()
      for (const group of groups.values()) {
        const carriedChanges = new Map<string, number>()
        for (let index = 1; index < group.length; index += 1) {
          const current = group[index]!
          const currentAt = Date.parse(current.at)
          const targetAt = currentAt - windowMinutes * 60_000
          // Use the closest earlier capture at or before the requested window.
          // If the session has not yet accumulated a full window, compare with
          // its first available same-expiry capture. Sparse captures are valid
          // observations, so a gap alone must not make the metric disappear.
          let low = 0
          let high = index
          while (low < high) {
            const middle = (low + high) >>> 1
            if (Date.parse(group[middle]!.at) <= targetAt) low = middle + 1
            else high = middle
          }
          const baseline = group[Math.max(0, low - 1)]!
          const baselineOi = new Map(baseline.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg.oi]))
          const changes = new Map<string, number>()
          const currentByKey = new Map(current.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg.oi]))
          const strikes = new Set(current.legs.map((leg) => leg.strike))
          for (const strike of strikes) {
            const callKey = `${strike}:CE`
            const putKey = `${strike}:PE`
            const callNow = currentByKey.get(callKey)
            const putNow = currentByKey.get(putKey)
            const callThen = baselineOi.get(callKey)
            const putThen = baselineOi.get(putKey)
            // Keep the paired strike comparison complete, so a missing option leg
            // is never silently treated as zero in the seller-side net reading.
            if ([callNow, putNow, callThen, putThen].every((value) => value !== undefined && Number.isFinite(value))) {
              changes.set(callKey, callNow! - callThen!)
              changes.set(putKey, putNow! - putThen!)
            }
          }
          // If a capture omits a leg or strike, retain its last observed window
          // change rather than blanking the readout. New valid comparisons replace
          // the carried value for that leg.
          for (const [key, value] of changes) carriedChanges.set(key, value)
          if (carriedChanges.size) byAt.set(current.at, new Map(carriedChanges))
        }
      }
      result.set(windowMinutes, byAt)
    }
    return result
  }, [snapshots])
  const oiChange5mByAt = rollingOiChangeByWindow.get(5)!
  const oiChange15mByAt = rollingOiChangeByWindow.get(15)!
  const oiChange30mByAt = rollingOiChangeByWindow.get(30)!
  const oiChangeFor = (row: OIWallProfileRow, side: 'CE' | 'PE', at = readout.at): number | null => {
    const rolling = barMetric === 'change-5m' ? oiChange5mByAt : barMetric === 'change-15m' ? oiChange15mByAt : barMetric === 'change-30m' || barMetric === 'premium-change-30m' ? oiChange30mByAt : null
    return rolling ? rolling.get(at)?.get(`${row.strike}:${side}`) ?? null : side === 'CE' ? row.callOiChange : row.putOiChange
  }
  const expiryContext = useMemo(() => {
    if (!selectedSnapshot || readout.spot === null || !Number.isFinite(readout.spot)) return null
    const strikes = [...new Set(selectedSnapshot.legs.map((leg) => leg.strike))].sort((a, b) => a - b)
    const atmStrike = strikes.reduce<number | null>((nearest, strike) => nearest === null || Math.abs(strike - readout.spot!) < Math.abs(nearest - readout.spot!) ? strike : nearest, null)
    const call = atmStrike === null ? undefined : selectedSnapshot.legs.find((leg) => leg.strike === atmStrike && leg.optionType === 'CE')
    const put = atmStrike === null ? undefined : selectedSnapshot.legs.find((leg) => leg.strike === atmStrike && leg.optionType === 'PE')
    const straddle = call && put && Number.isFinite(call.ltp) && Number.isFinite(put.ltp) ? call.ltp + put.ltp : null
    const expiryDay = selectedSnapshot.expiry
    const dte = expiryDay
      ? Math.max(0, Math.round((Date.parse(`${expiryDay}T12:00:00+05:30`) - Date.parse(`${session}T12:00:00+05:30`)) / 86_400_000))
      : null
    return { atmStrike, call, put, straddle, expiryDay, dte }
  }, [selectedSnapshot, readout, session, oiCompareStartAt])
  const chartPrice = (point: OIWallPoint) => commodityOiOnly || priceMode === 'spot' ? point.spot : point.futuresPrice
  const chartBasis = !commodityOiOnly && priceMode === 'futures' && readout.spot !== null && readout.futuresPrice !== null
    ? readout.futuresPrice - readout.spot : 0
  const chartStrike = (strike: number) => strike + chartBasis
  // Keep the vertical range stable throughout replay. Scaling to the partial
  // history made the opening captures jump/expand as the day accumulated.
  const { min, max } = useMemo(() => {
    let minValue = Number.POSITIVE_INFINITY
    let maxValue = Number.NEGATIVE_INFINITY
    for (const point of scalePoints) {
      const price = commodityOiOnly || priceMode === 'spot' ? point.spot : point.futuresPrice
      const basis = !commodityOiOnly && priceMode === 'futures' && point.spot !== null && point.futuresPrice !== null ? point.futuresPrice - point.spot : 0
      if (price !== null) { minValue = Math.min(minValue, price); maxValue = Math.max(maxValue, price) }
      for (const row of point.displayProfile ?? point.profile) {
        const strike = row.strike + basis
        minValue = Math.min(minValue, strike)
        maxValue = Math.max(maxValue, strike)
      }
    }
    return { min: minValue, max: maxValue }
  }, [scalePoints, priceMode, commodityOiOnly])
  const pad = Math.max((max - min) * .14, 25)
  const low = min - pad
  const high = max + pad
  const xAtMinute = (minute: number) => timelineLeft + Math.max(0, Math.min(1, (minute - viewStart) / (viewEnd - viewStart))) * plotWidth
  const x = (index: number) => xAtMinute(minutes[index]!)
  const y = (value: number) => top + (high - value) / (high - low) * plotHeight
  const compareStartMs = oiCompareStartAt ? Date.parse(oiCompareStartAt) : Number.NEGATIVE_INFINITY
  const aggregateDeltaBaselineIndex = useMemo(() => {
    const beforeOrAt = lowerBoundMs(scaleTimesMs, compareStartMs + 1) - 1
    if (beforeOrAt >= 0 && scaleInitiatedDeltaSeries[beforeOrAt] != null) return beforeOrAt
    return scaleInitiatedDeltaSeries.findIndex((reading, index) => scaleTimesMs[index]! >= compareStartMs && reading != null)
  }, [scaleTimesMs, scaleInitiatedDeltaSeries, compareStartMs])
  const aggregateDeltaBaseline = aggregateDeltaBaselineIndex >= 0 ? scaleInitiatedDeltaSeries[aggregateDeltaBaselineIndex]?.initiatedCr ?? null : null
  const aggregateDeltaBaselineAtMs = aggregateDeltaBaselineIndex >= 0 ? scaleTimesMs[aggregateDeltaBaselineIndex]! : Number.NEGATIVE_INFINITY
  const aggregateDeltaAt = (index: number) => {
    const value = initiatedDeltaSeries[index]?.initiatedCr
    return value == null || aggregateDeltaBaseline == null || pointTimesMs[index]! < aggregateDeltaBaselineAtMs
      ? null : value - aggregateDeltaBaseline
  }
  const scaleDeltaBaseline = aggregateDeltaBaseline
  const deltaScale = useMemo(() => scaleInitiatedDeltaSeries.reduce((maxValue, reading) => Math.max(maxValue, reading ? Math.abs(scaleDeltaBaseline === null ? reading.initiatedCr : reading.initiatedCr - scaleDeltaBaseline) : 0), 1), [scaleInitiatedDeltaSeries, scaleDeltaBaseline])
  const yDelta = (value: number) => top + 14 + (deltaScale - value) / (deltaScale * 2) * Math.max(40, plotHeight - 30)
  const sampleTop = height - bottom + 8
  const sampleBottom = height - 24
  const sampleZeroY = (sampleTop + sampleBottom) / 2
  const sampleDeltas = useMemo(() => scalePoints.map((point, index) => {
    if (index === 0) return null
    const current = scaleInitiatedDeltaSeries[index]
    const previous = scaleInitiatedDeltaSeries[index - 1]
    const priorPoint = scalePoints[index - 1]!
    const elapsed = scaleTimesMs[index]! - scaleTimesMs[index - 1]!
    if (!current || !previous || point.baselineAt !== priorPoint.baselineAt || elapsed <= 0 || elapsed > MAX_FLOW_GAP_MS) return null
    return current.initiatedCr - previous.initiatedCr
  }), [scalePoints, scaleTimesMs, scaleInitiatedDeltaSeries])
  const sampleDeltaMax = useMemo(() => sampleDeltas.reduce((maxValue, value) => value === null ? maxValue : Math.max(maxValue, Math.abs(value)), 1), [sampleDeltas])
  const ySampleDelta = (value: number) => sampleZeroY - value / sampleDeltaMax * (sampleBottom - sampleTop) * .46
  const hovered = hoveredIndex === null || hoveredIndex < 0 || hoveredIndex >= points.length
    ? null
    : points[hoveredIndex]!
  const baselineLabel = readout.hasOpeningBaseline ? 'since open' : 'since baseline'
  const oiChangeLabel = barMetric === 'change-5m' ? 'over last 5 min' : barMetric === 'change-15m' ? 'over last 15 min' : barMetric === 'change-30m' || barMetric === 'premium-change-30m' ? 'over last 30 min' : oiCompareStartAt ? `since ${formatIstClock(oiCompareStartAt)}` : baselineLabel
  const premiumOiBaselineLabel = oiCompareStartAt ? `Since ${formatIstClock(oiCompareStartAt)}` : readout.hasOpeningBaseline ? 'Since open' : 'Since baseline'
  const isOiChangeMetric = barMetric === 'change' || barMetric === 'change-5m' || barMetric === 'change-15m' || barMetric === 'change-30m'
  const isPremiumChangeMetric = barMetric === 'premium-change' || barMetric === 'premium-change-30m'
  const isTotalOiMetric = barMetric === 'total'
  const isSellerOiMetric = isOiChangeMetric || isPremiumChangeMetric
  const isRollingOiMetric = barMetric === 'change-5m' || barMetric === 'change-15m' || barMetric === 'change-30m' || barMetric === 'premium-change-30m'
  const profile = points.at(-1)?.displayProfile ?? points.at(-1)?.profile ?? []
  const { deltaBaselinePoint, deltaBaselineAtMs, deltaBaselineByStrike, writingBaselinePoint, writingBaselineAtMs, writingBaselineByStrike } = useMemo(() => {
    let foundDelta: OIWallPoint | null = null
    let foundDeltaMs = Number.NEGATIVE_INFINITY
    for (let index = points.length - 1; index >= 0; index -= 1) {
      if (pointTimesMs[index]! <= compareStartMs && (points[index]!.displayProfile ?? points[index]!.profile).some((row) => row.initiatedDeltaSinceOpenCr !== null)) {
        foundDelta = points[index]!
        foundDeltaMs = pointTimesMs[index]!
        break
      }
    }
    if (!foundDelta) {
      for (let index = 0; index < points.length; index += 1) {
        if (pointTimesMs[index]! >= compareStartMs && (points[index]!.displayProfile ?? points[index]!.profile).some((row) => row.initiatedDeltaSinceOpenCr !== null)) {
          foundDelta = points[index]!
          foundDeltaMs = pointTimesMs[index]!
          break
        }
      }
    }
    const deltaMap: ReadonlyMap<number, number> = foundDelta?.initiatedDeltaSinceOpenByStrike ?? new Map()
    let foundWriting: OIWallPoint | null = null
    let foundWritingMs = Number.NEGATIVE_INFINITY
    for (let index = points.length - 1; index >= 0; index -= 1) {
      if (pointTimesMs[index]! <= compareStartMs) {
        foundWriting = points[index]!
        foundWritingMs = pointTimesMs[index]!
        break
      }
    }
    const writingMap = new Map((foundWriting ? (foundWriting.displayProfile ?? foundWriting.profile) : [])
      .flatMap((row) => row.callShortBuildCr === null && row.putShortBuildCr === null
        ? [] : [[row.strike, { call: row.callShortBuildCr ?? 0, put: row.putShortBuildCr ?? 0 }] as const]))
    return {
      deltaBaselinePoint: foundDelta,
      deltaBaselineAtMs: foundDeltaMs,
      deltaBaselineByStrike: deltaMap,
      writingBaselinePoint: foundWriting,
      writingBaselineAtMs: foundWritingMs,
      writingBaselineByStrike: writingMap,
    }
  }, [points, pointTimesMs, compareStartMs])
  const isNetDeltaMetric = barMetric === 'net-delta' || barMetric === 'net-delta-5m' || barMetric === 'net-delta-30m'
  const metricValue = (row: OIWallProfileRow, side: 'CE' | 'PE', at = readout.at, atMs?: number): number | null => {
    if (barMetric === 'total') return side === 'CE' ? row.callOi : row.putOi
    if (barMetric === 'change' || barMetric === 'change-5m' || barMetric === 'change-15m' || barMetric === 'change-30m') return oiChangeFor(row, side, at)
    if (isPremiumChangeMetric) {
      const oiChange = oiChangeFor(row, side, at)
      const premium = side === 'CE' ? row.callLtp : row.putLtp
      return oiChange === null || premium === null ? null : oiChange * premium
    }
    if (barMetric === 'writing') {
      const value = side === 'CE' ? row.callShortBuildCr : row.putShortBuildCr
      if (value === null || (writingBaselinePoint && (atMs ?? Date.parse(at)) < writingBaselineAtMs)) return null
      const baseline = writingBaselineByStrike.get(row.strike)
      return value - (side === 'CE' ? baseline?.call ?? 0 : baseline?.put ?? 0)
    }
    return null
  }
  const netDeltaValue = (row: OIWallProfileRow, at = readout.at, atMs?: number) => {
    if (barMetric === 'net-delta-5m') return row.initiatedDelta5mCr
    if (barMetric === 'net-delta-30m') return row.initiatedDelta30mCr
    if (row.initiatedDeltaSinceOpenCr === null || (deltaBaselinePoint && (atMs ?? Date.parse(at)) < deltaBaselineAtMs)) return null
    return row.initiatedDeltaSinceOpenCr - (deltaBaselineByStrike.get(row.strike) ?? 0)
  }
  const estimatedWritingNetValue = (row: OIWallProfileRow, at = readout.at) => {
    const call = metricValue(row, 'CE', at)
    const put = metricValue(row, 'PE', at)
    return call === null || put === null ? null : put - call
  }
  const netTotalOiValue = (row: OIWallProfileRow) => row.callOi === null || row.putOi === null ? null : row.putOi - row.callOi
  const selectedStartLabel = oiCompareStartAt ? sessionClockFormatter.format(new Date(oiCompareStartAt)) : ignoreOpeningFiveMinutes ? '09:20' : readout.hasOpeningBaseline ? 'open' : 'first capture'
  const netDeltaMetricLabel = barMetric === 'net-delta-5m' ? 'last 5 min' : barMetric === 'net-delta-30m' ? 'last 30 min' : `since ${deltaBaselinePoint ? sessionClockFormatter.format(new Date(deltaBaselinePoint.at)) : selectedStartLabel}`
  const metricMagnitude = (row: OIWallProfileRow, side: 'CE' | 'PE') => Math.abs(isNetDeltaMetric ? netDeltaValue(row) ?? 0 : metricValue(row, side) ?? 0)
  const metricCandidates = profile.flatMap((row) => isNetDeltaMetric
    ? netDeltaValue(row) == null ? [] : [{ strike: row.strike, side: null as 'CE' | 'PE' | null, value: netDeltaValue(row)!, directionalValue: netDeltaValue(row)! }]
    : isTotalOiMetric
      ? netTotalOiValue(row) == null ? [] : [{ strike: row.strike, side: null as 'CE' | 'PE' | null, value: netTotalOiValue(row)!, directionalValue: netTotalOiValue(row)! }]
      : (['CE', 'PE'] as const).flatMap((side) => {
      const value = metricValue(row, side)
      const directionalValue = value == null ? null : isSellerOiMetric ? (side === 'CE' ? -value : value) : value
      return value == null ? [] : [{ strike: row.strike, side, value, directionalValue: directionalValue! }]
    }))
  const strongestPositive = metricCandidates.filter((item) => item.directionalValue > 0).sort((a, b) => b.directionalValue - a.directionalValue)[0] ?? null
  const strongestNegative = metricCandidates.filter((item) => item.directionalValue < 0).sort((a, b) => a.directionalValue - b.directionalValue)[0] ?? null
  const sellerNetOiChange = (row: OIWallProfileRow, weighted = false, at = readout.at) => {
    const callChange = oiChangeFor(row, 'CE', at)
    const putChange = oiChangeFor(row, 'PE', at)
    if (callChange === null || putChange === null) return null
    if (!weighted) return putChange - callChange
    if (row.callLtp === null || row.putLtp === null) return null
    return putChange * row.putLtp - callChange * row.callLtp
  }
  const isOiChangeGoldenMetric = ['change', 'change-5m', 'change-15m', 'change-30m'].includes(barMetric)
  const liveGoldenAt = liveReadout?.at ?? ''
  const liveGoldenStrike = isOiChangeGoldenMetric && liveReadout
    ? (liveReadout.displayProfile ?? liveReadout.profile)
      .map((row) => ({ strike: row.strike, value: sellerNetOiChange(row, false, liveReadout.at) }))
      .filter((row): row is { strike: number; value: number } => row.value !== null && row.value !== 0)
      .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))[0]?.strike ?? null
    : null
  useEffect(() => {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    if (!['NIFTY', 'SENSEX'].includes(symbol) || !isOiChangeGoldenMetric
      || document.visibilityState !== 'visible' || !isLive || !followingLatest || session !== today || !liveGoldenAt) {
      lastGoldenStrike.current = null
      return
    }
    const key = `${symbol}:${session}:oi-change:${barMetric}`
    const previous = lastGoldenStrike.current
    if (previous?.key === key && Date.parse(liveGoldenAt) > Date.parse(previous.at)
      && previous.strike !== null && liveGoldenStrike !== null && previous.strike !== liveGoldenStrike) {
      const eventKey = `golden-strike:${symbol}:${session}:oi-change:${barMetric}:${liveGoldenAt}:${previous.strike}:${liveGoldenStrike}`
      const title = `Golden strike changed · ${INSTRUMENT_LABELS[symbol]}`
      const timeframe = barMetric === 'change' ? 'since open' : `over last ${barMetric.slice('change-'.length).replace(/m$/, '')} min`
      const body = `${previous.strike.toLocaleString('en-IN')} → ${liveGoldenStrike.toLocaleString('en-IN')} · largest absolute seller-side OI change ${timeframe} at ${sessionClockFormatter.format(new Date(liveGoldenAt))} IST.`
      onNotification?.({ key: eventKey, tab: 'positioning', title, body, instrument: symbol })
      if (localStorage.getItem('hedgewall:positioning-alerts') === 'true'
        && 'Notification' in window && Notification.permission === 'granted') {
        new Notification(title, { body, icon: '/favicon.svg', tag: eventKey })
      }
    }
    if (!previous || previous.key !== key || Date.parse(liveGoldenAt) > Date.parse(previous.at)) {
      lastGoldenStrike.current = { key, at: liveGoldenAt, strike: liveGoldenStrike }
    }
  }, [isLive, followingLatest, session, symbol, liveGoldenAt, liveGoldenStrike, onNotification, barMetric, isOiChangeGoldenMetric])
  const selectedMetricAt = (row: OIWallProfileRow, at: string): number | null => {
    if (isNetDeltaMetric) return netDeltaValue(row, at)
    if (isTotalOiMetric) return netTotalOiValue(row)
    if (isSellerOiMetric) return sellerNetOiChange(row, isPremiumChangeMetric, at)
    if (barMetric === 'writing') return estimatedWritingNetValue(row, at)
    return null
  }
  const selectedMetricTrendByStrike = useMemo(() => {
    const trends = new Map<number, { change: number; from: number; to: number }>()
    const currentPoint = points.at(-1)
    if (currentPoint && points.length > 1) {
      const currentMs = pointTimesMs.at(-1)!
      const targetAt = currentMs - 5 * 60_000
      let baselineIndex = points.length - 2
      while (baselineIndex >= 0 && pointTimesMs[baselineIndex]! > targetAt) baselineIndex -= 1
      const baselinePoint = points[baselineIndex]
      const baselineMs = baselineIndex >= 0 ? pointTimesMs[baselineIndex]! : 0
      if (baselinePoint && istDayMs(baselineMs) === istDayMs(currentMs)
        && targetAt - baselineMs <= MAX_FLOW_GAP_MS
        && currentMs - baselineMs <= 5 * 60_000 + MAX_FLOW_GAP_MS
        && !points.slice(baselineIndex + 1).some((_, offset) => pointTimesMs[baselineIndex + offset + 1]! - pointTimesMs[baselineIndex + offset]! > MAX_FLOW_GAP_MS)) {
        const baselineRows = new Map((baselinePoint.displayProfile ?? baselinePoint.profile).map((row) => [row.strike, row]))
        for (const row of currentPoint.displayProfile ?? currentPoint.profile) {
          const before = baselineRows.get(row.strike)
          if (!before) continue
          const from = selectedMetricAt(before, baselinePoint.at)
          const to = selectedMetricAt(row, currentPoint.at)
          if (from === null || to === null || !Number.isFinite(from) || !Number.isFinite(to)) continue
          trends.set(row.strike, { change: to - from, from, to })
        }
      }
    }
    return trends
  }, [points, pointTimesMs, barMetric, oiCompareStartAt, oiChange5mByAt, oiChange15mByAt, oiChange30mByAt, deltaBaselineByStrike, writingBaselineByStrike])
  const showNetOiPeak = isSellerOiMetric
  // Store only new peak events per strike. A replay step can then retrieve the
  // historical peak with a binary search instead of rescanning every capture.
  const peakEventsByStrike = useMemo(() => {
    type Peak = { value: number; at: string }
    type PeakEvent = Peak & { index: number }
    const maxNetOi = new Map<number, PeakEvent[]>()
    const netOiChange = new Map<number, PeakEvent[]>()
    const maxNetOiValue = new Map<number, Peak>()
    const maxNetOiChangeValue = new Map<number, Peak>()
    const firstIndex = lowerBoundAt(scalePoints, compareStartMs)
    for (let index = firstIndex; index < scalePoints.length; index += 1) {
      const point = scalePoints[index]!
      for (const row of point.displayProfile ?? point.profile) {
        if (isTotalOiMetric && row.callOi !== null && row.putOi !== null
          && Number.isFinite(row.callOi) && Number.isFinite(row.putOi)) {
          const value = row.putOi - row.callOi
          const previous = maxNetOiValue.get(row.strike)
          if (!previous || Math.abs(value) > Math.abs(previous.value)) {
            const peak = { value, at: point.at }
            maxNetOiValue.set(row.strike, peak)
            const events = maxNetOi.get(row.strike) ?? []
            events.push({ ...peak, index })
            maxNetOi.set(row.strike, events)
          }
        }
        if (showNetOiPeak) {
          const value = sellerNetOiChange(row, isPremiumChangeMetric, point.at)
          if (value === null) continue
          const previous = maxNetOiChangeValue.get(row.strike)
          if (!previous || Math.abs(value) > Math.abs(previous.value)) {
            const peak = { value, at: point.at }
            maxNetOiChangeValue.set(row.strike, peak)
            const events = netOiChange.get(row.strike) ?? []
            events.push({ ...peak, index })
            netOiChange.set(row.strike, events)
          }
        }
      }
    }
    return { maxNetOi, netOiChange }
  }, [scalePoints, compareStartMs, isTotalOiMetric, showNetOiPeak, isPremiumChangeMetric])
  const peakThrough = (events: Array<{ index: number; value: number; at: string }> | undefined, index: number) => {
    if (!events?.length) return undefined
    let low = 0
    let high = events.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (events[middle]!.index <= index) low = middle + 1
      else high = middle
    }
    return low > 0 ? events[low - 1] : undefined
  }
  const netOiPeakByStrike = new Map<number, { value: number; at: string }>()
  const maxNetOiByStrike = new Map<number, { value: number; at: string }>()
  const replayEndIndex = points.length - 1
  for (const row of profile) {
    const oiPeak = peakThrough(peakEventsByStrike.maxNetOi.get(row.strike), replayEndIndex)
    if (oiPeak) maxNetOiByStrike.set(row.strike, oiPeak)
    const changePeak = peakThrough(peakEventsByStrike.netOiChange.get(row.strike), replayEndIndex)
    if (changePeak) netOiPeakByStrike.set(row.strike, changePeak)
  }
  const oiUnwindingAtStrike = (strike: number) => {
    if (!isOiChangeMetric) return false
    const row = profile.find((item) => item.strike === strike)
    const peak = netOiPeakByStrike.get(strike)
    if (!row || !peak || peak.value === 0) return false
    const current = sellerNetOiChange(row)
    return current !== null && Math.abs(current) < 0.6 * Math.abs(peak.value)
  }
  const premiumOiChange = (row: OIWallProfileRow, side: 'CE' | 'PE') => {
    const change = oiChangeFor(row, side)
    const premium = side === 'CE' ? row.callLtp : row.putLtp
    return change === null || premium === null ? null : change * premium
  }
  const strongestAbsoluteOiChange = profile
    .filter((row) => sellerNetOiChange(row, isPremiumChangeMetric) !== null && sellerNetOiChange(row, isPremiumChangeMetric) !== 0)
    .sort((a, b) => Math.abs(sellerNetOiChange(b, isPremiumChangeMetric)!) - Math.abs(sellerNetOiChange(a, isPremiumChangeMetric)!))[0] ?? null
  const strongestAbsoluteDelta = profile
    .filter((row) => netDeltaValue(row) !== null && netDeltaValue(row) !== 0)
    .sort((a, b) => Math.abs(netDeltaValue(b)!) - Math.abs(netDeltaValue(a)!))[0] ?? null
  const strongestAbsoluteRawOi = profile
    .filter((row) => Math.max(Math.abs(row.callOi ?? 0), Math.abs(row.putOi ?? 0)) > 0)
    .sort((a, b) => Math.max(Math.abs(b.callOi ?? 0), Math.abs(b.putOi ?? 0)) - Math.max(Math.abs(a.callOi ?? 0), Math.abs(a.putOi ?? 0)))[0] ?? null
  const strongestAbsoluteWriting = profile
    .filter((row) => Math.max(Math.abs(metricValue(row, 'CE') ?? 0), Math.abs(metricValue(row, 'PE') ?? 0)) > 0)
    .sort((a, b) => Math.max(Math.abs(metricValue(b, 'CE') ?? 0), Math.abs(metricValue(b, 'PE') ?? 0)) - Math.max(Math.abs(metricValue(a, 'CE') ?? 0), Math.abs(metricValue(a, 'PE') ?? 0)))[0] ?? null
  const strongestAbsolute = isSellerOiMetric
    ? strongestAbsoluteOiChange
    : isNetDeltaMetric
      ? strongestAbsoluteDelta
      : barMetric === 'writing'
        ? strongestAbsoluteWriting
        : strongestAbsoluteRawOi
  // Follow the selected chart metric at every capture. `points` is the replay
  // slice, so later readings cannot repaint the historical golden-strike lane.
  // Rank the chart's displayed strike set, not only the narrower current-ATM
  // analytics profile; opening strikes remain visible in the chart and must
  // participate in the same comparison.
  const { allGoldenStrikeSegments } = useMemo(() => {
    let scaleDeltaBase: OIWallPoint | null = null
    let scaleDeltaBaseMs = Number.NEGATIVE_INFINITY
    for (let index = scalePoints.length - 1; index >= 0; index -= 1) {
      if (scaleTimesMs[index]! <= compareStartMs && (scalePoints[index]!.displayProfile ?? scalePoints[index]!.profile).some((row) => row.initiatedDeltaSinceOpenCr !== null)) {
        scaleDeltaBase = scalePoints[index]!
        scaleDeltaBaseMs = scaleTimesMs[index]!
        break
      }
    }
    if (!scaleDeltaBase) {
      for (let index = 0; index < scalePoints.length; index += 1) {
        if (scaleTimesMs[index]! >= compareStartMs && (scalePoints[index]!.displayProfile ?? scalePoints[index]!.profile).some((row) => row.initiatedDeltaSinceOpenCr !== null)) {
          scaleDeltaBase = scalePoints[index]!
          scaleDeltaBaseMs = scaleTimesMs[index]!
          break
        }
      }
    }
    const scaleDeltaBaseMap = scaleDeltaBase?.initiatedDeltaSinceOpenByStrike ?? new Map<number, number>()
    let scaleWritingBase: OIWallPoint | null = null
    let scaleWritingBaseMs = Number.NEGATIVE_INFINITY
    for (let index = scalePoints.length - 1; index >= 0; index -= 1) {
      if (scaleTimesMs[index]! <= compareStartMs) {
        scaleWritingBase = scalePoints[index]!
        scaleWritingBaseMs = scaleTimesMs[index]!
        break
      }
    }
    const scaleWritingBaseMap = new Map((scaleWritingBase ? (scaleWritingBase.displayProfile ?? scaleWritingBase.profile) : [])
      .flatMap((row) => row.callShortBuildCr === null && row.putShortBuildCr === null
        ? [] : [[row.strike, { call: row.callShortBuildCr ?? 0, put: row.putShortBuildCr ?? 0 }] as const]))

    const segments = scalePoints.flatMap((point, index) => {
      const pointMs = scaleTimesMs[index]!
      const netDeltaAt = (row: OIWallProfileRow) => {
        if (barMetric === 'net-delta-5m') return row.initiatedDelta5mCr
        if (barMetric === 'net-delta-30m') return row.initiatedDelta30mCr
        if (row.initiatedDeltaSinceOpenCr === null || (scaleDeltaBase && pointMs < scaleDeltaBaseMs)) return null
        return row.initiatedDeltaSinceOpenCr - (scaleDeltaBaseMap.get(row.strike) ?? 0)
      }
      const writingAt = (row: OIWallProfileRow, side: 'CE' | 'PE') => {
        const value = side === 'CE' ? row.callShortBuildCr : row.putShortBuildCr
        if (value === null || (scaleWritingBase && pointMs < scaleWritingBaseMs)) return null
        const base = scaleWritingBaseMap.get(row.strike)
        return value - (side === 'CE' ? base?.call ?? 0 : base?.put ?? 0)
      }
      const oiAt = (row: OIWallProfileRow, side: 'CE' | 'PE') => {
        const rolling = barMetric === 'change-5m' ? oiChange5mByAt : barMetric === 'change-15m' ? oiChange15mByAt : barMetric === 'change-30m' || barMetric === 'premium-change-30m' ? oiChange30mByAt : null
        return rolling ? rolling.get(point.at)?.get(`${row.strike}:${side}`) ?? null : side === 'CE' ? row.callOiChange : row.putOiChange
      }
      const sellerChangeAt = (row: OIWallProfileRow, weighted: boolean) => {
        const callChange = oiAt(row, 'CE')
        const putChange = oiAt(row, 'PE')
        if (callChange === null || putChange === null) return null
        if (!weighted) return putChange - callChange
        if (row.callLtp === null || row.putLtp === null) return null
        return putChange * row.putLtp - callChange * row.callLtp
      }
      let golden: OIWallProfileRow | null = null
      let goldenValue: number | null = null
      for (const row of point.displayProfile ?? point.profile) {
        const value = isNetDeltaMetric ? netDeltaAt(row)
          : isOiChangeMetric ? sellerChangeAt(row, false)
            : isPremiumChangeMetric ? sellerChangeAt(row, true)
              : barMetric === 'writing' ? Math.max(Math.abs(writingAt(row, 'CE') ?? 0), Math.abs(writingAt(row, 'PE') ?? 0))
                : Math.max(Math.abs(row.callOi ?? 0), Math.abs(row.putOi ?? 0))
        if (value == null || value === 0) continue
        if (goldenValue === null || Math.abs(value) > Math.abs(goldenValue)) {
          golden = row
          goldenValue = value
        }
      }
      if (!golden || goldenValue === null) return []
      const minute = selectableMinutes[index]!
      const previousMinute = index > 0 ? selectableMinutes[index - 1]! : minute
      const nextMinute = index < scalePoints.length - 1 ? selectableMinutes[index + 1]! : minute
      const start = index === 0 ? minute : (previousMinute + minute) / 2
      const end = index === scalePoints.length - 1 ? minute : (minute + nextMinute) / 2
      if (end <= start) return []
      const biasVal = isNetDeltaMetric ? netDeltaAt(golden)
        : isOiChangeMetric ? sellerChangeAt(golden, false)
          : isPremiumChangeMetric ? sellerChangeAt(golden, true)
            : isTotalOiMetric ? netTotalOiValue(golden)
              : barMetric === 'writing' ? (() => { const c = writingAt(golden, 'CE'); const p = writingAt(golden, 'PE'); return c === null || p === null ? null : p - c })()
                : null
      const bias: 'bullish' | 'bearish' | 'neutral' = biasVal == null || biasVal === 0 ? 'neutral' : biasVal > 0 ? 'bullish' : 'bearish'
      const driverCall = barMetric === 'net-delta-5m'
        ? oiChange5mByAt.get(point.at)?.get(`${golden.strike}:CE`) ?? null
        : barMetric === 'net-delta-30m'
          ? oiChange30mByAt.get(point.at)?.get(`${golden.strike}:CE`) ?? null
          : oiAt(golden, 'CE')
      const driverPut = barMetric === 'net-delta-5m'
        ? oiChange5mByAt.get(point.at)?.get(`${golden.strike}:PE`) ?? null
        : barMetric === 'net-delta-30m'
          ? oiChange30mByAt.get(point.at)?.get(`${golden.strike}:PE`) ?? null
          : oiAt(golden, 'PE')
      const fmtDelta = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v) > 0 && Math.abs(v) < 500 ? '<1k' : `${Math.round(Math.abs(v) / 1_000).toLocaleString('en-IN')}k`}`
      let driverTag: string | null = null
      let driverDetail: string | null = null
      if (driverCall !== null && driverPut !== null && bias !== 'neutral') {
        if (bias === 'bullish') {
          const add = Math.max(0, driverPut)
          const unwind = Math.max(0, -driverCall)
          if (add > 0 || unwind > 0) {
            driverTag = add > 0 && unwind > 0
              ? (add >= unwind * 1.6 ? 'PE BUILDUP' : unwind >= add * 1.6 ? 'CE UNWIND' : 'PE+ / CE−')
              : add > 0 ? 'PE BUILDUP' : 'CE UNWIND'
            driverDetail = `${driverTag === 'PE BUILDUP' ? 'Fresh Put buildup' : driverTag === 'CE UNWIND' ? 'Call unwinding' : 'Put buildup + Call unwind'} (PE ${fmtDelta(driverPut)} · CE ${fmtDelta(driverCall)})`
          }
        } else {
          const add = Math.max(0, driverCall)
          const unwind = Math.max(0, -driverPut)
          if (add > 0 || unwind > 0) {
            driverTag = add > 0 && unwind > 0
              ? (add >= unwind * 1.6 ? 'CE BUILDUP' : unwind >= add * 1.6 ? 'PE UNWIND' : 'CE+ / PE−')
              : add > 0 ? 'CE BUILDUP' : 'PE UNWIND'
            driverDetail = `${driverTag === 'CE BUILDUP' ? 'Fresh Call buildup' : driverTag === 'PE UNWIND' ? 'Put unwinding' : 'Call buildup + Put unwind'} (CE ${fmtDelta(driverCall)} · PE ${fmtDelta(driverPut)})`
          }
        }
      }
      return [{ strike: golden.strike, start, end, at: point.at, atMs: pointMs, value: goldenValue, bias, driverTag, driverDetail }]
    })
    return { allGoldenStrikeSegments: segments }
  }, [scalePoints, scaleTimesMs, selectableMinutes, barMetric, compareStartMs, ignoreOpeningFiveMinutes, oiChange5mByAt, oiChange15mByAt, oiChange30mByAt, isNetDeltaMetric, isOiChangeMetric, isPremiumChangeMetric, isTotalOiMetric])
  const replayAtMs = pointTimesMs.at(-1) ?? Date.parse(readout.at)
  const replayMinute = minutes.at(-1) ?? sessionSecondsMs(replayAtMs) / 60
  const goldenStrikeZones = useMemo(() => {
    const zones: Array<typeof allGoldenStrikeSegments[number] & { durationMinutes: number }> = []
    for (let index = 0; index < allGoldenStrikeSegments.length; index += 1) {
      const seg = allGoldenStrikeSegments[index]!
      if (seg.atMs > replayAtMs) break
      const isLastVisible = index === allGoldenStrikeSegments.length - 1 || allGoldenStrikeSegments[index + 1]!.atMs > replayAtMs
      const end = isLastVisible ? Math.min(seg.end, replayMinute) : seg.end
      const previous = zones.at(-1)
      const elapsedMs = previous ? seg.atMs - previous.atMs : Infinity
      if (previous && previous.strike === seg.strike && elapsedMs <= 2 * 60_000) {
        previous.end = end
        previous.at = seg.at
        previous.atMs = seg.atMs
        previous.value = seg.value
        previous.driverTag = seg.driverTag
        previous.driverDetail = seg.driverDetail
        previous.durationMinutes = Math.max(1, Math.round(previous.end - previous.start))
      } else {
        zones.push({ ...seg, end, durationMinutes: Math.max(1, Math.round(end - seg.start)) })
      }
    }
    return zones
  }, [allGoldenStrikeSegments, replayAtMs, replayMinute])
  const strikeHighlightTitle = (row: OIWallProfileRow) => {
    if (strongestAbsolute?.strike === row.strike) {
      if (isSellerOiMetric) {
        const value = sellerNetOiChange(row, isPremiumChangeMetric)!
        return `Largest absolute seller-side net ${isPremiumChangeMetric ? 'premium-weighted ' : ''}OI change ${oiChangeLabel}: ${row.strike.toLocaleString('en-IN')} · ${value > 0 ? 'bullish' : 'bearish'} ${isPremiumChangeMetric ? formatPremiumValue(value) : formatOiChange(value)}`
      }
      if (isNetDeltaMetric) {
        const value = netDeltaValue(row)!
        return `Largest absolute ${selectedMetricLabel}: ${row.strike.toLocaleString('en-IN')} · ${formatCr(value)} Cr`
      }
      if (barMetric === 'writing') {
        const value = Math.max(Math.abs(row.callShortBuildCr ?? 0), Math.abs(row.putShortBuildCr ?? 0))
        return `Largest absolute estimated writing: ${row.strike.toLocaleString('en-IN')} · ${formatCr(value)} Cr`
      }
      return `Largest raw call/put OI: ${row.strike.toLocaleString('en-IN')} · CE ${formatOi(row.callOi)} · PE ${formatOi(row.putOi)}`
    }
    if (strongestPositive?.strike === row.strike) return `Top ${isSellerOiMetric ? 'bullish' : 'positive'} ${selectedMetricLabel}: ${row.strike.toLocaleString('en-IN')} ${strongestPositive.side ?? ''} ${formatBarValue(strongestPositive.value)}`
    if (strongestNegative?.strike === row.strike) return `Top ${isSellerOiMetric ? 'bearish' : 'negative'} ${selectedMetricLabel}: ${row.strike.toLocaleString('en-IN')} ${strongestNegative.side ?? ''} ${formatBarValue(strongestNegative.value)}`
    return `Strike ${row.strike.toLocaleString('en-IN')}`
  }
  const selectedMetricLabel = isNetDeltaMetric ? `net initiated Δ ${netDeltaMetricLabel}` : barMetric === 'total' ? 'total OI' : isOiChangeMetric ? `seller-perspective OI change ${oiChangeLabel}` : isPremiumChangeMetric ? `premium-weighted OI change ${oiChangeLabel}` : `estimated short buildup since ${writingBaselinePoint ? sessionClockFormatter.format(new Date(writingBaselinePoint.at)) : selectedStartLabel}`
  const goldenBiasLabel = isTotalOiMetric ? 'net raw OI (PE − CE)' : selectedMetricLabel
  const profileMaxOi = Math.max(1, ...profile.flatMap((row) => [metricMagnitude(row, 'CE'), metricMagnitude(row, 'PE')]))
  const wallStrength = (row: OIWallProfileRow) => isNetDeltaMetric
    ? Math.abs(netDeltaValue(row) ?? 0)
    : isSellerOiMetric
      ? Math.abs(sellerNetOiChange(row, isPremiumChangeMetric) ?? 0)
    : Math.max(Math.abs(metricValue(row, 'CE') ?? 0), Math.abs(metricValue(row, 'PE') ?? 0))
  const wallMaxOi = Math.max(1, ...profile.map(wallStrength))
  const gammaWallStrikes = (() => {
    return selectGammaWallStrikes([...gammaExposureByStrike].map(([strike, gamma]) => ({ strike, netCr: gamma.netCr, hasGamma: gamma.hasGamma })))
  })()
  const wallSideClass = (row: OIWallProfileRow) => {
    if (isNetDeltaMetric) {
      const value = netDeltaValue(row)
      if (value == null || value === 0) return 'balanced'
      return value > 0 ? 'bullish' : 'bearish'
    }
    if (isTotalOiMetric) {
      const value = netTotalOiValue(row)
      return value == null || value === 0 ? 'balanced' : value > 0 ? 'bullish' : 'bearish'
    }
    if (isSellerOiMetric) {
      const call = metricValue(row, 'CE')
      const put = metricValue(row, 'PE')
      if (call === null || put === null) return 'balanced'
      // Seller-side OI read: call OI falling or put OI rising leans bullish.
      const sellerBias = put - call
      return sellerBias > 0 ? 'bullish' : sellerBias < 0 ? 'bearish' : 'balanced'
    }
    if (barMetric === 'writing') {
      const value = estimatedWritingNetValue(row)
      return value == null || value === 0 ? 'balanced' : value > 0 ? 'bullish' : 'bearish'
    }
    const call = metricValue(row, 'CE')
    const put = metricValue(row, 'PE')
    if (call === null || put === null) return 'balanced'
    const callMagnitude = Math.abs(call)
    const putMagnitude = Math.abs(put)
    return callMagnitude === putMagnitude ? 'balanced' : callMagnitude > putMagnitude ? 'call' : 'put'
  }
  if (!points.length) return null
  const wallMetricDescription = (row: OIWallProfileRow) => isNetDeltaMetric
    ? `net initiated Δ ${netDeltaMetricLabel} ${netDeltaValue(row) == null ? 'unavailable' : `${netDeltaValue(row)! > 0 ? '+' : ''}${formatCr(netDeltaValue(row)!)} Cr`}`
    : barMetric === 'total'
      ? `raw OI · CE ${formatOi(row.callOi)} · PE ${formatOi(row.putOi)} · net PE − CE ${formatOiChange(netTotalOiValue(row) ?? 0)}`
      : isOiChangeMetric
        ? `${wallSideClass(row)} seller-side OI change ${oiChangeLabel} · CE ${oiChangeFor(row, 'CE') == null ? 'unavailable' : `${oiChangeFor(row, 'CE')! > 0 ? '+' : ''}${formatOi(oiChangeFor(row, 'CE')!)}`} · PE ${oiChangeFor(row, 'PE') == null ? 'unavailable' : `${oiChangeFor(row, 'PE')! > 0 ? '+' : ''}${formatOi(oiChangeFor(row, 'PE')!)}`}`
      : isPremiumChangeMetric
          ? `${wallSideClass(row)} estimated premium value of OI change ${oiChangeLabel} · CE ${premiumOiChange(row, 'CE') === null ? 'unavailable' : formatPremiumValue(premiumOiChange(row, 'CE')!)} · PE ${premiumOiChange(row, 'PE') === null ? 'unavailable' : formatPremiumValue(premiumOiChange(row, 'PE')!)}`
          : `estimated short buildup since selected start · CE ${metricValue(row, 'CE') == null ? 'unavailable' : `${formatCr(metricValue(row, 'CE')!)} Cr`} · PE ${metricValue(row, 'PE') == null ? 'unavailable' : `${formatCr(metricValue(row, 'PE')!)} Cr`}`
  const profileCenter = left + (wideProfile ? 68 : 50)
  const profileMaxWidth = wideProfile ? 56 : 36
  const netReadoutX = profileCenter + profileMaxWidth + (wideProfile ? 16 : 14)
  // Keep numeric columns centered in their own space, away from strike labels.
  // Four/five digit values (for example, -33,192k) need more horizontal room.
  const maxOiColumnX = timelineLeft - (wideProfile ? 134 : 118)
  const peakOiColumnX = timelineLeft - (wideProfile ? 134 : 118)
  const signedCr = (value: number) => `${value > 0 ? '+' : ''}${formatCr(value)}`
  const formatOiUnits = (value: number) => Math.abs(value) > 0 && Math.abs(value) < 1e6
    ? '<0.1Cr'
    : `${(Math.abs(value) / 1e7).toFixed(1)}Cr`
  const formatOiChange = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value) > 0 && Math.abs(value) < 500 ? '<1k' : `${Math.round(Math.abs(value) / 1_000).toLocaleString('en-IN')}k`}`
  const formatPremiumValue = (value: number) => {
    const absolute = Math.abs(value)
    const amount = absolute > 0 && absolute < 1e6 ? '<₹0.1Cr' : `₹${(absolute / 1e7).toFixed(1)}Cr`
    return `${value > 0 ? '+' : value < 0 ? '−' : ''}${amount}`
  }
  const barWidth = (value: number) => Math.abs(value) / profileMaxOi * profileMaxWidth
  const formatBarValue = (value: number) => isPremiumChangeMetric
    ? formatPremiumValue(value)
    : barMetric === 'writing' || isNetDeltaMetric
      ? `${value > 0 ? '+' : ''}${formatCr(value)} Cr`
      : isOiChangeMetric ? formatOiChange(value) : formatOiUnits(value)
  const formatTrendValue = (value: number) => isPremiumChangeMetric
    ? formatPremiumValue(value)
    : isOiChangeMetric || isTotalOiMetric ? formatOiChange(value) : `${signedCr(value)} Cr`
  const nearestRow = readout.spot === null ? null : readout.profile.reduce<OIWallProfileRow | null>((nearest, row) => !nearest || Math.abs(row.strike - readout.spot!) < Math.abs(nearest.strike - readout.spot!) ? row : nearest, null)
  const detailRow = nearestRow
  const callWritingStep = detailRow?.callShortBuildStepCr
  const putWritingStep = detailRow?.putShortBuildStepCr
  const { recentShortBuildup, recentShortBuildupStatus } = useMemo(() => {
    let rows: Array<{ strike: number; optionType: 'CE' | 'PE'; deltaCr: number }> = []
    let status: 'ready' | 'history' | 'gap' = 'history'
    const targetIndex = points.length - 1
    const target = points[targetIndex]
    if (target) {
      const targetMs = pointTimesMs[targetIndex]!
      const cutoff = targetMs - OI_WALL_SHORT_BUILD_WINDOW_MS
      let baselineIndex = targetIndex
      while (baselineIndex > 0 && pointTimesMs[baselineIndex]! > cutoff) baselineIndex -= 1
      const baseline = points[baselineIndex]
      const baselineMs = pointTimesMs[baselineIndex]!
      if (baseline && baselineMs <= cutoff
        && targetMs - baselineMs <= OI_WALL_SHORT_BUILD_MAX_BASELINE_AGE_MS
        && istDayMs(baselineMs) === istDayMs(targetMs)) {
        const hasGap = points.slice(baselineIndex + 1, targetIndex + 1).some((_, offset) =>
          pointTimesMs[baselineIndex + offset + 1]! - pointTimesMs[baselineIndex + offset]! > MAX_FLOW_GAP_MS)
        status = hasGap ? 'gap' : 'ready'
        if (!hasGap) {
          const baselineByKey = new Map(baseline.shortBuildupStrikes.map((row) => [`${row.strike}:${row.optionType}`, row.deltaCr]))
          rows = target.shortBuildupStrikes
            .map((row) => ({ ...row, deltaCr: Math.max(0, row.deltaCr - (baselineByKey.get(`${row.strike}:${row.optionType}`) ?? 0)) }))
            .filter((row) => row.deltaCr > 0)
            .sort((a, b) => b.deltaCr - a.deltaCr)
            .slice(0, 3)
        }
      }
    }
    return { recentShortBuildup: rows, recentShortBuildupStatus: status }
  }, [points, pointTimesMs])
  const buildupTooltipX = hoveredIndex === null ? 0 : x(hoveredIndex) / width * 100
  const hoveredPrice = hovered ? chartPrice(hovered) : null
  const buildupTooltipY = hoveredPrice == null ? top / height * 100 : y(hoveredPrice) / height * 100
  const formatOi = (value: number | null) => value === null ? 'Unavailable' : formatOiUnits(value)
  const wallTestReadings = useMemo(() => {
    const current = points.at(-1)
    if (!current || current.spot === null) return []
    const strikes = profile.map((row) => row.strike).sort((a, b) => a - b)
    const gaps = strikes.slice(1).map((strike, index) => strike - strikes[index]!)
    const strikeStep = gaps.length ? Math.min(...gaps) : 50
    const currentAt = pointTimesMs.at(-1)!
    const baselineTarget = currentAt - 2 * 60_000
    let baselineIndex = -1
    for (let index = points.length - 2; index >= 0; index -= 1) {
      if (pointTimesMs[index]! <= baselineTarget) { baselineIndex = index; break }
    }
    const baseline = baselineIndex >= 0 ? points[baselineIndex]! : null
    const hasGap = baselineIndex < 0 || currentAt - pointTimesMs[baselineIndex]! > 3 * 60_000
      || points.slice(baselineIndex + 1).some((_, offset) => pointTimesMs[baselineIndex + offset + 1]! - pointTimesMs[baselineIndex + offset]! > MAX_FLOW_GAP_MS)
    if (!baseline || hasGap) return []
    const currentRows = new Map((current.displayProfile ?? current.profile).map((row) => [row.strike, row]))
    const baselineRows = new Map((baseline.displayProfile ?? baseline.profile).map((row) => [row.strike, row]))
    const levels: Array<{ side: 'CE' | 'PE'; row: OIWallProfileRow }> = []
    for (const side of ['CE', 'PE'] as const) {
      const candidates = profile
        .filter((row) => side === 'CE' ? row.strike >= current.spot! : row.strike <= current.spot!)
        .flatMap((row) => {
          const value = isSellerOiMetric ? sellerNetOiChange(row, isPremiumChangeMetric)
            : isNetDeltaMetric ? netDeltaValue(row)
              : metricValue(row, side)
          return value === null || !Number.isFinite(value) || value === 0 ? [] : [{ row, value }]
        })
      const expected = isSellerOiMetric ? candidates.filter(({ value }) => side === 'PE' ? value > 0 : value < 0) : []
      const ranked = (expected.length ? expected : candidates).sort((a, b) =>
        (isTotalOiMetric ? b.value - a.value : Math.abs(b.value) - Math.abs(a.value))
        || Math.abs(a.row.strike - current.spot!) - Math.abs(b.row.strike - current.spot!))
      if (ranked[0]) levels.push({ side, row: ranked[0].row })
    }
    const measureAt = (row: OIWallProfileRow, side: 'CE' | 'PE', at: string): number | null => {
      if (isTotalOiMetric) return metricValue(row, side, at)
      if (isSellerOiMetric) return sellerNetOiChange(row, isPremiumChangeMetric, at)
      if (isNetDeltaMetric) return netDeltaValue(row, at)
      if (barMetric === 'writing') return metricValue(row, side, at)
      return null
    }
    return levels.flatMap(({ side, row }) => {
      const before = baselineRows.get(row.strike)
      const now = currentRows.get(row.strike)
      if (!before || !now) return []
      const from = measureAt(before, side, baseline.at)
      const to = measureAt(now, side, current.at)
      if (from === null || to === null || !Number.isFinite(from) || !Number.isFinite(to)) return []
      const direction = isTotalOiMetric || barMetric === 'writing' || side === 'PE' ? 1 : -1
      const change = (to - from) * direction
      const noiseFloor = isTotalOiMetric ? 20_000
        : isOiChangeMetric ? 5_000
          : isPremiumChangeMetric ? 1_000_000
            : isNetDeltaMetric ? 5
              : 0.5
      const threshold = Math.max(noiseFloor, Math.max(Math.abs(from), Math.abs(to)) * 0.05)
      const state = change > threshold ? 'strengthening' : change < -threshold ? 'weakening' : 'holding'
      const amount = isNetDeltaMetric ? `${change > 0 ? '+' : ''}${formatCr(change)} Cr`
        : isPremiumChangeMetric ? formatPremiumValue(change)
          : isOiChangeMetric || isTotalOiMetric ? formatOiChange(change)
            : `${change > 0 ? '+' : ''}${formatCr(change)} Cr`
      const metricName = isTotalOiMetric ? `${side} OI` : selectedMetricLabel
      const distance = Math.abs(current.spot! - row.strike)
      const tested = distance <= strikeStep
      return [{ side, row, state, change, amount, metricName, baselineAt: baseline.at, tested, distance }]
    })
  }, [points, pointTimesMs, profile, barMetric, oiCompareStartAt, oiChange5mByAt, oiChange15mByAt, oiChange30mByAt, deltaBaselineByStrike, writingBaselineByStrike, selectedMetricLabel])
  const expiryWallCards = useMemo(() => {
    if (!expiryContext || readout.spot === null) return []
    if (isNetDeltaMetric) {
      const ranked = profile.flatMap((row) => {
        const value = netDeltaValue(row)
        return value == null || value === 0 ? [] : [{ row, value }]
      })
      const bullish = ranked.filter((item) => item.value > 0).sort((a, b) => b.value - a.value)[0]
      const bearish = ranked.filter((item) => item.value < 0).sort((a, b) => a.value - b.value)[0]
      return [
        { key: 'bullish', side: 'PE' as const, title: `Strongest bullish strike · net Δ`, row: bullish?.row, value: bullish?.value ?? null, className: 'bullish', summary: bullish ? `${signedCr(bullish.value)} Cr · ${Math.round(bullish.row.strike - readout.spot).toLocaleString('en-IN')} pts` : 'No positive net Δ' },
        { key: 'bearish', side: 'CE' as const, title: `Strongest bearish strike · net Δ`, row: bearish?.row, value: bearish?.value ?? null, className: 'bearish', summary: bearish ? `${signedCr(bearish.value)} Cr · ${Math.round(bearish.row.strike - readout.spot).toLocaleString('en-IN')} pts` : 'No negative net Δ' },
      ]
    }
    const chooseWall = (side: 'CE' | 'PE') => {
      const nearby = profile.filter((row) => side === 'CE' ? row.strike >= readout.spot! : row.strike <= readout.spot!)
      if (isSellerOiMetric) {
        const candidates = nearby.flatMap((row) => {
          const value = sellerNetOiChange(row, isPremiumChangeMetric)
          return value === null || value === 0 ? [] : [{ row, value }]
        })
        const expected = candidates.filter(({ value }) => side === 'PE' ? value > 0 : value < 0)
        const ranked = (expected.length ? expected : candidates).sort((a, b) =>
          (expected.length ? (side === 'PE' ? b.value - a.value : a.value - b.value) : Math.abs(b.value) - Math.abs(a.value))
          || Math.abs(a.row.strike - readout.spot!) - Math.abs(b.row.strike - readout.spot!))
        return ranked[0]
      }
      return nearby
        .map((row) => ({ row, value: metricValue(row, side) }))
        .filter((item): item is { row: OIWallProfileRow; value: number } => item.value !== null && item.value !== 0)
        .sort((a, b) => (isTotalOiMetric ? b.value - a.value : Math.abs(b.value) - Math.abs(a.value))
          || Math.abs(a.row.strike - readout.spot!) - Math.abs(b.row.strike - readout.spot!))[0]
    }
    const makeCard = (side: 'CE' | 'PE') => {
      const selected = chooseWall(side)
      const valueText = !selected ? '' : isTotalOiMetric
        ? `${side} ${formatOi(side === 'CE' ? selected.row.callOi : selected.row.putOi)} · net ${formatOiChange(netTotalOiValue(selected.row) ?? 0)}`
        : isPremiumChangeMetric ? `${formatPremiumValue(selected.value)} net ₹Δ`
          : isOiChangeMetric ? `${formatOiChange(selected.value)} seller Δ`
            : `${formatCr(selected.value)} Cr buildup`
      const distance = !selected ? '' : side === 'CE'
        ? `+${Math.round(selected.row.strike - readout.spot!).toLocaleString('en-IN')} pts`
        : `−${Math.round(readout.spot! - selected.row.strike).toLocaleString('en-IN')} pts`
      return { key: side, side, title: side === 'CE' ? 'Call Wall' : 'Put Wall', row: selected?.row, value: selected?.value ?? null, className: gammaClassForStrike(selected?.row.strike), summary: selected ? `${valueText} · ${distance}` : `No ${side} wall nearby` }
    }
    return [makeCard('CE'), makeCard('PE')]
  }, [expiryContext, readout, profile, barMetric, oiCompareStartAt, oiChange5mByAt, oiChange15mByAt, oiChange30mByAt, deltaBaselineByStrike, writingBaselineByStrike, gammaExposureByStrike])
  const rawOiWalls = useMemo(() => {
    if (!profile.length) return { callWall: null as OIWallProfileRow | null, putWall: null as OIWallProfileRow | null }
    const spot = readout.spot
    const callPool = spot !== null ? profile.filter((row) => row.strike >= spot && row.callOi !== null && row.callOi > 0) : []
    const putPool = spot !== null ? profile.filter((row) => row.strike <= spot && row.putOi !== null && row.putOi > 0) : []
    const callWall = (callPool.length ? callPool : profile.filter((row) => row.callOi !== null && row.callOi > 0))
      .slice().sort((a, b) => (b.callOi ?? 0) - (a.callOi ?? 0))[0] ?? null
    const putWall = (putPool.length ? putPool : profile.filter((row) => row.putOi !== null && row.putOi > 0))
      .slice().sort((a, b) => (b.putOi ?? 0) - (a.putOi ?? 0))[0] ?? null
    return { callWall, putWall }
  }, [profile, readout.spot])
  const wallTestScorecard = useMemo(() => {
    type WallTestEvent = {
      index: number
      at: string
      role: 'Put Wall' | 'Call Wall' | 'Golden'
      strike: number
      touchSpot: number
      expectedDir: 'support' | 'resistance'
      delta5m: number | null
      delta15m: number | null
      outcome: 'held' | 'broke' | 'testing'
    }
    if (points.length < 2) return { events: [] as WallTestEvent[], held: 0, broke: 0, testing: 0 }
    const strikes = (points.at(-1)?.profile ?? []).map((row) => row.strike).sort((a, b) => a - b)
    const gaps = strikes.slice(1).map((strike, idx) => strike - strikes[idx]!)
    const strikeStep = gaps.length ? Math.min(...gaps) : 50
    const goldenByAt = new Map(allGoldenStrikeSegments.map((seg) => [seg.at, seg]))
    const lastTestByKey = new Map<string, number>()
    const events: WallTestEvent[] = []
    for (let i = 0; i < points.length; i += 1) {
      const point = points[i]!
      if (point.spot === null || !Number.isFinite(point.spot)) continue
      const spot = point.spot
      const pointMs = pointTimesMs[i]!
      const pProfile = point.profile
      const putPool = pProfile.filter((row) => row.strike <= spot && row.putOi !== null && row.putOi > 0)
      const callPool = pProfile.filter((row) => row.strike >= spot && row.callOi !== null && row.callOi > 0)
      const putWall = (putPool.length ? putPool : pProfile.filter((row) => row.putOi !== null && row.putOi > 0))
        .slice().sort((a, b) => (b.putOi ?? 0) - (a.putOi ?? 0))[0]
      const callWall = (callPool.length ? callPool : pProfile.filter((row) => row.callOi !== null && row.callOi > 0))
        .slice().sort((a, b) => (b.callOi ?? 0) - (a.callOi ?? 0))[0]
      const goldenSeg = goldenByAt.get(point.at)
      const candidates: Array<{ role: WallTestEvent['role']; strike: number; expectedDir: 'support' | 'resistance' }> = []
      if (putWall) candidates.push({ role: 'Put Wall', strike: putWall.strike, expectedDir: 'support' })
      if (callWall) candidates.push({ role: 'Call Wall', strike: callWall.strike, expectedDir: 'resistance' })
      if (goldenSeg && goldenSeg.bias !== 'neutral') {
        candidates.push({ role: 'Golden', strike: goldenSeg.strike, expectedDir: goldenSeg.bias === 'bullish' ? 'support' : 'resistance' })
      }
      for (const candidate of candidates) {
        if (Math.abs(spot - candidate.strike) > strikeStep) continue
        const cooldownKey = `${candidate.role}:${candidate.strike}`
        const lastAt = lastTestByKey.get(cooldownKey)
        if (lastAt !== undefined && pointMs - lastAt < 10 * 60_000) continue
        lastTestByKey.set(cooldownKey, pointMs)
        const findSpotAt = (targetMs: number) => {
          const idx = lowerBoundMs(pointTimesMs, targetMs)
          for (let k = idx; k < points.length; k += 1) {
            if (points[k]!.spot !== null) return { idx: k, spot: points[k]!.spot! }
          }
          return null
        }
        const at5m = findSpotAt(pointMs + 5 * 60_000)
        const at15m = findSpotAt(pointMs + 15 * 60_000)
        const delta5m = at5m && pointTimesMs[at5m.idx]! - pointMs <= 10 * 60_000 ? at5m.spot - spot : null
        const delta15m = at15m && pointTimesMs[at15m.idx]! - pointMs <= 35 * 60_000 ? at15m.spot - spot : null
        let lastValidSpot = spot
        let lastValidMs = pointMs
        for (let k = points.length - 1; k > i; k -= 1) {
          if (points[k]!.spot !== null) { lastValidSpot = points[k]!.spot!; lastValidMs = pointTimesMs[k]!; break }
        }
        const evalSpot = at15m?.spot ?? at5m?.spot ?? lastValidSpot
        const elapsedMin = Math.max(0, Math.round(((at15m ? pointTimesMs[at15m.idx]! : at5m ? pointTimesMs[at5m.idx]! : lastValidMs) - pointMs) / 60_000))
        let outcome: WallTestEvent['outcome'] = 'testing'
        if (elapsedMin >= 5) {
          if (candidate.expectedDir === 'support') {
            outcome = evalSpot < candidate.strike - 0.75 * strikeStep ? 'broke' : 'held'
          } else {
            outcome = evalSpot > candidate.strike + 0.75 * strikeStep ? 'broke' : 'held'
          }
        }
        events.push({ index: i, at: point.at, role: candidate.role, strike: candidate.strike, touchSpot: spot, expectedDir: candidate.expectedDir, delta5m, delta15m, outcome })
      }
    }
    return {
      events: events.slice().reverse(),
      held: events.filter((e) => e.outcome === 'held').length,
      broke: events.filter((e) => e.outcome === 'broke').length,
      testing: events.filter((e) => e.outcome === 'testing').length,
    }
  }, [points, pointTimesMs, allGoldenStrikeSegments])
  const { priceLinePath, initiatedDeltaLinePath, samplePosPath, sampleNegPath } = useMemo(() => {
    const indexes: number[] = []
    let before: number | null = null
    let after = -1
    for (let index = 0; index < minutes.length; index += 1) {
      const minute = minutes[index]!
      if (minute < viewStart) {
        if (before === null || minute > minutes[before]!) before = index
      } else if (minute <= viewEnd) {
        indexes.push(index)
      } else if (after < 0) {
        after = index
      }
    }
    const lineIdxs = [...new Set([...(before === null ? [] : [before]), ...indexes, ...(after >= 0 ? [after] : [])])]
    let pPath = ''
    let pPen = false
    let dPath = ''
    let dPen = false
    for (const index of lineIdxs) {
      const xCoord = (timelineLeft + Math.max(0, Math.min(1, (minutes[index]! - viewStart) / (viewEnd - viewStart))) * plotWidth).toFixed(1)
      const pVal = chartPrice(points[index]!)
      if (pVal === null) {
        pPen = false
      } else {
        pPath += `${pPen ? ' L' : ' M'} ${xCoord} ${y(pVal).toFixed(1)}`
        pPen = true
      }
      const dVal = aggregateDeltaAt(index)
      if (dVal != null) {
        dPath += `${dPen ? ' L' : ' M'} ${xCoord} ${yDelta(dVal).toFixed(1)}`
        dPen = true
      }
    }
    let posSamples = ''
    let negSamples = ''
    if (!commodityOiOnly) {
      const zeroStr = sampleZeroY.toFixed(1)
      for (const index of indexes) {
        const val = sampleDeltas[index]
        if (val == null || val === 0) continue
        const xCoord = (timelineLeft + Math.max(0, Math.min(1, (minutes[index]! - viewStart) / (viewEnd - viewStart))) * plotWidth).toFixed(1)
        const cmd = `M${xCoord} ${zeroStr}V${ySampleDelta(val).toFixed(1)}`
        if (val > 0) posSamples += cmd
        else negSamples += cmd
      }
    }
    return { priceLinePath: pPath, initiatedDeltaLinePath: dPath, samplePosPath: posSamples, sampleNegPath: negSamples }
  }, [minutes, viewStart, viewEnd, points, timelineLeft, plotWidth, high, low, plotHeight, top, deltaScale, aggregateDeltaBaseline, aggregateDeltaBaselineAtMs, initiatedDeltaSeries, commodityOiOnly, sampleDeltas, sampleDeltaMax, sampleZeroY, sampleTop, sampleBottom, priceMode])
  const timeTicks = [viewStart, viewStart + (viewEnd - viewStart) / 3, viewStart + 2 * (viewEnd - viewStart) / 3, viewEnd]
  const localPointerX = (event: ReactPointerEvent<SVGRectElement>) => {
    if (!svgRef.current) return timelineLeft
    const bounds = svgRef.current.getBoundingClientRect()
    const rawX = (event.clientX - bounds.left) / bounds.width * width
    return Math.max(timelineLeft, Math.min(width - right, rawX))
  }
  const minuteAtX = (localX: number) => viewStart + Math.max(0, Math.min(1, (localX - timelineLeft) / plotWidth)) * (viewEnd - viewStart)
  const nearestScaleIndex = (targetMinute: number) => selectableMinutes.reduce((nearest, minute, candidate) => Math.abs(minute - targetMinute) < Math.abs(selectableMinutes[nearest]! - targetMinute) ? candidate : nearest, 0)
  const hoveredPointAt = (targetMinute: number) => {
    const visibleIndex = minutes.at(-1)! >= targetMinute
      ? minutes.reduce((nearest, minute, candidate) => Math.abs(minute - targetMinute) < Math.abs(minutes[nearest]! - targetMinute) ? candidate : nearest, 0)
      : null
    setHoveredIndex(visibleIndex)
  }
  const handlePointerDown = (event: ReactPointerEvent<SVGRectElement>) => {
    if (event.button !== 0 || !points.length) return
    event.preventDefault()
    const localX = localPointerX(event)
    selectionStartRef.current = { x: localX, minute: minuteAtX(localX) }
    setSelectionDrag({ startX: localX, endX: localX })
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const handlePointerMove = (event: ReactPointerEvent<SVGRectElement>) => {
    const localX = localPointerX(event)
    const start = selectionStartRef.current
    if (start) setSelectionDrag({ startX: start.x, endX: localX })
    hoveredPointAt(minuteAtX(localX))
  }
  const handlePointerUp = (event: ReactPointerEvent<SVGRectElement>) => {
    const start = selectionStartRef.current
    if (!start) return
    const localX = localPointerX(event)
    const endMinute = minuteAtX(localX)
    if (Math.abs(localX - start.x) >= 8 && Math.abs(endMinute - start.minute) >= 2) {
      onChartRangeChange({ start: Math.min(start.minute, endMinute), end: Math.max(start.minute, endMinute) })
    } else {
      selectPoint(nearestScaleIndex(endMinute))
    }
    hoveredPointAt(endMinute)
    selectionStartRef.current = null
    setSelectionDrag(null)
  }
  const currentChartPrice = chartPrice(readout)
  const overallDeltaNow = aggregateDeltaAt(points.length - 1)
  const overallDeltaReadPct = initiatedDeltaSeries.at(-1)?.readPct ?? 0
  const clampedTooltipX = Math.max(12, Math.min(88, buildupTooltipX))
  const tooltipBelowCursor = buildupTooltipY < 26
  const measureFamily = isOiChangeMetric ? 'change' : isNetDeltaMetric ? 'net-delta' : isPremiumChangeMetric ? 'premium-change' : barMetric
  const activeWindow = barMetric === 'change-5m' || barMetric === 'net-delta-5m' ? '5m' : barMetric === 'change-15m' ? '15m' : barMetric === 'change-30m' || barMetric === 'net-delta-30m' || barMetric === 'premium-change-30m' ? '30m' : 'open'
  const selectMeasureFamily = (nextFamily: 'change' | 'net-delta' | 'total' | 'premium-change' | 'writing') => {
    if (nextFamily === 'total' || nextFamily === 'writing') { setBarMetric(nextFamily); return }
    if (nextFamily === 'change') {
      setBarMetric(activeWindow === '5m' ? 'change-5m' : activeWindow === '15m' ? 'change-15m' : activeWindow === '30m' ? 'change-30m' : 'change')
    } else if (nextFamily === 'net-delta') {
      setBarMetric(activeWindow === '5m' ? 'net-delta-5m' : activeWindow === '30m' ? 'net-delta-30m' : 'net-delta')
    } else {
      setBarMetric(activeWindow === '30m' ? 'premium-change-30m' : 'premium-change')
    }
  }
  const wallReadingBySide = new Map(wallTestReadings.map((reading) => [reading.side, reading]))

  return <div className="pinlane-chart-wrap oi-wall-wrap">
    <div className="oi-wall-metric-bar" role="group" aria-label="OI profile measure">
      <div className="oi-wall-segmented">
        <button type="button" className={measureFamily === 'change' ? 'active' : ''} aria-pressed={measureFamily === 'change'} onClick={() => selectMeasureFamily('change')}>OI Change</button>
        {!commodityOiOnly && <button type="button" className={measureFamily === 'net-delta' ? 'active' : ''} aria-pressed={measureFamily === 'net-delta'} onClick={() => selectMeasureFamily('net-delta')}>Net Δ</button>}
        <button type="button" className={measureFamily === 'total' ? 'active' : ''} aria-pressed={measureFamily === 'total'} onClick={() => selectMeasureFamily('total')}>Total OI</button>
        {!commodityOiOnly && <button type="button" className={measureFamily === 'premium-change' ? 'active' : ''} aria-pressed={measureFamily === 'premium-change'} onClick={() => selectMeasureFamily('premium-change')}>Premium Δ</button>}
        {!commodityOiOnly && <button type="button" className={measureFamily === 'writing' ? 'active' : ''} aria-pressed={measureFamily === 'writing'} onClick={() => selectMeasureFamily('writing')}>Writing</button>}
      </div>
      {(measureFamily === 'change' || measureFamily === 'net-delta' || measureFamily === 'premium-change') && <div className="oi-wall-segmented" role="group" aria-label="Comparison window">
        <button type="button" className={activeWindow === 'open' ? 'active' : ''} aria-pressed={activeWindow === 'open'} onClick={() => setBarMetric(measureFamily)}>{measureFamily === 'premium-change' ? premiumOiBaselineLabel : readout.hasOpeningBaseline ? 'Since open' : 'Since baseline'}</button>
        {(measureFamily === 'change' || measureFamily === 'net-delta') && <button type="button" className={activeWindow === '5m' ? 'active' : ''} aria-pressed={activeWindow === '5m'} onClick={() => setBarMetric(measureFamily === 'change' ? 'change-5m' : 'net-delta-5m')}>5m</button>}
        {measureFamily === 'change' && <button type="button" className={activeWindow === '15m' ? 'active' : ''} aria-pressed={activeWindow === '15m'} onClick={() => setBarMetric('change-15m')}>15m</button>}
        <button type="button" className={activeWindow === '30m' ? 'active' : ''} aria-pressed={activeWindow === '30m'} onClick={() => setBarMetric(measureFamily === 'change' ? 'change-30m' : measureFamily === 'net-delta' ? 'net-delta-30m' : 'premium-change-30m')}>30m</button>
      </div>}
      <div className="oi-wall-metric-toggles">
        {!isTotalOiMetric && <button type="button" className={`oi-wall-timer-toggle${showTotalOiWalls ? ' active' : ''}`} aria-pressed={showTotalOiWalls} onClick={() => { const next = !showTotalOiWalls; setShowTotalOiWalls(next); localStorage.setItem('hedgewall:oi-wall-raw-walls', next ? 'visible' : 'hidden') }}>Total OI walls {showTotalOiWalls ? 'On' : 'Off'}</button>}
        {!commodityOiOnly && <button type="button" className={`oi-wall-timer-toggle${showGoldenStrikeTimers ? ' active' : ''}`} aria-pressed={showGoldenStrikeTimers} onClick={() => { const next = !showGoldenStrikeTimers; setShowGoldenStrikeTimers(next); localStorage.setItem('hedgewall:oi-wall-golden-timers', next ? 'visible' : 'hidden') }}>Golden timers {showGoldenStrikeTimers ? 'On' : 'Off'}</button>}
      </div>
    </div>

    <div className="oi-wall-replay-bar" role="group" aria-label="Replay and zoom controls">
      <ReplayStatus at={readout.at} isLiveSession={isLive} followingLatest={followingLatest} />
      <div className="oi-wall-replay-scrubber-wrap">
        <button type="button" className="secondary" onClick={() => onReplayStep(-1)} disabled={!canReplayBack} title="Shift + Left Arrow">−30s</button>
        <input className="oi-wall-inline-scrubber" aria-label="Replay timeline" type="range" min={0} max={Math.max(0, timelineLength - 1)} value={Math.min(Math.max(0, timelineIndex), Math.max(0, timelineLength - 1))} onChange={(event) => onTimelineIndexChange(Number(event.target.value))} />
        <button type="button" className="secondary" onClick={() => onReplayStep(1)} disabled={!canReplayForward} title="Shift + Right Arrow">+30s</button>
        <button type="button" className="secondary" onClick={onReplayLatest} disabled={followingLatest}>{isLive ? 'Live' : 'Latest'}</button>
      </div>
      <div className="oi-wall-zoom-pill">
        <span>{chartRange ? `${clockLabel(chartRange.start)}–${clockLabel(chartRange.end)}` : '09:15–15:40'}</span>
        {chartRange && <button type="button" className="secondary" onClick={() => onChartRangeChange(null)}>Reset</button>}
      </div>
    </div>

    {expiryContext && <section className="oi-wall-kpi-strip" aria-label="ATM straddle, call and put walls, and initiated delta">
      <article>
        <small>ATM Straddle · {expiryContext.atmStrike?.toLocaleString('en-IN') ?? '—'}</small>
        <strong>{expiryContext.straddle === null ? '—' : `₹${expiryContext.straddle.toLocaleString('en-IN', { maximumFractionDigits: 1 })}`}</strong>
        <span>{expiryContext.straddle !== null && readout.spot !== null ? `±${Math.round(expiryContext.straddle).toLocaleString('en-IN')} pts (${(readout.spot - expiryContext.straddle).toLocaleString('en-IN', { maximumFractionDigits: 0 })}–${(readout.spot + expiryContext.straddle).toLocaleString('en-IN', { maximumFractionDigits: 0 })})` : 'CE + PE unavailable'}</span>
      </article>
      {expiryWallCards.map((card) => {
        const reading = wallReadingBySide.get(card.side)
        return <article className={card.className} key={card.key}>
          <small>{card.title}{reading && <em className={`oi-wall-wall-status ${reading.state}`}>{reading.state}{reading.tested ? ' · TESTED' : ''}</em>}</small>
          <strong>{card.row ? card.row.strike.toLocaleString('en-IN') : '—'}</strong>
          <span>{card.summary}{reading ? ` · 2m ${reading.amount}` : ''}</span>
        </article>
      })}
      <article>
        <small>{commodityOiOnly ? 'Expiry' : `Initiated Δ · ${expiryContext.expiryDay ? `${expiryContext.expiryDay}${expiryContext.dte === 0 ? ' · expiry day' : expiryContext.dte === null ? '' : ` · ${expiryContext.dte} DTE`}` : '—'}`}</small>
        <strong className={commodityOiOnly || overallDeltaNow == null ? '' : overallDeltaNow > 0 ? 'positive' : overallDeltaNow < 0 ? 'negative' : ''}>{commodityOiOnly ? (expiryContext.expiryDay ?? 'MCX') : overallDeltaNow == null ? '—' : `${overallDeltaNow > 0 ? '+' : ''}${formatCr(overallDeltaNow)} Cr`}</strong>
        <span>{commodityOiOnly ? `Replay ${formatIstClock(readout.at)} IST` : `${overallDeltaReadPct}% classified · since ${aggregateDeltaBaselineIndex >= 0 ? formatIstClock(scalePoints[aggregateDeltaBaselineIndex]!.at) : selectedStartLabel}`}</span>
      </article>
    </section>}

    <div className="oi-wall-chart-canvas" ref={chartCanvasRef}><svg ref={svgRef} className="pinlane-chart oi-wall-chart" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={commodityOiOnly ? 'MCX front-month futures price and nearby option open-interest levels; click to select replay time or drag to zoom' : `${priceMode === 'futures' ? 'Front-month futures' : 'Spot'}, initiated delta, nearby strike levels, and sample delta for each capture; click to select replay time or drag to zoom`} onPointerLeave={() => { if (!selectionStartRef.current) setHoveredIndex(null) }}>
      {[0, 1, 2, 3, 4].map((tick) => { const value = high - (high - low) * tick / 4; return <g key={tick}><line x1={timelineLeft} x2={width - right} y1={y(value)} y2={y(value)} className="pinlane-grid"/><text x={left - 7} y={y(value) + 4} textAnchor="end" className="pinlane-axis-label">{value.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text></g> })}
      {!commodityOiOnly && [-1, 0, 1].map((tick) => { const value = deltaScale * tick; return <g key={tick}><line x1={timelineLeft} x2={width - right} y1={yDelta(value)} y2={yDelta(value)} className={tick === 0 ? 'oi-wall-delta-zero' : 'oi-wall-delta-grid'}/><text x={width - right + 5} y={yDelta(value) + 4} textAnchor="start" className="oi-wall-delta-axis-label">{value > 0 ? '+' : ''}{formatCr(value)}</text></g> })}
      {!commodityOiOnly && <text x={10} y={sampleTop + 8} className="oi-wall-sample-heading">Sample Δ · each capture</text>}
      {!commodityOiOnly && <><line x1={timelineLeft} x2={width - right} y1={sampleTop} y2={sampleTop} className="timeline-sample-delta-guide"/><line x1={timelineLeft} x2={width - right} y1={sampleBottom} y2={sampleBottom} className="timeline-sample-delta-guide"/><line x1={timelineLeft} x2={width - right} y1={sampleZeroY} y2={sampleZeroY} className="timeline-sample-delta-zero"/><text x={width - right + 5} y={sampleTop + 4} className="timeline-sample-range-label">+{sampleDeltaMax.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text><text x={width - right + 5} y={sampleZeroY + 3} className="timeline-sample-range-label">0</text><text x={width - right + 5} y={sampleBottom + 3} className="timeline-sample-range-label">−{sampleDeltaMax.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text></>}
      {!commodityOiOnly && samplePosPath && <path d={samplePosPath} className="timeline-sample-delta-path positive" />}
      {!commodityOiOnly && sampleNegPath && <path d={sampleNegPath} className="timeline-sample-delta-path negative" />}
      {goldenStrikeZones.map((zone, index) => <g key={`golden-strike-zone-${zone.strike}-${zone.start}-${index}`} className="oi-wall-golden-zone">
        <line x1={xAtMinute(zone.start)} x2={xAtMinute(zone.end)} y1={y(chartStrike(zone.strike))} y2={y(chartStrike(zone.strike))} className={`oi-wall-golden-halo ${zone.bias}${index === goldenStrikeZones.length - 1 ? ' active' : ''}`} />
        <title>{`${zone.strike.toLocaleString('en-IN')} was the strongest strike for selected metric (${selectedMetricLabel}) · halo bias from ${goldenBiasLabel}: ${zone.bias}${zone.driverDetail ? ` · ${zone.driverDetail}` : ''} · active for ${zone.durationMinutes} min through ${formatIstClock(zone.at)} IST`}</title>
      </g>)}
      {!isTotalOiMetric && showTotalOiWalls && <>
        {rawOiWalls.callWall && <line x1={timelineLeft} x2={width - right} y1={y(chartStrike(rawOiWalls.callWall.strike))} y2={y(chartStrike(rawOiWalls.callWall.strike))} className="oi-wall-raw-anchor-line call" />}
        {rawOiWalls.putWall && <line x1={timelineLeft} x2={width - right} y1={y(chartStrike(rawOiWalls.putWall.strike))} y2={y(chartStrike(rawOiWalls.putWall.strike))} className="oi-wall-raw-anchor-line put" />}
      </>}
      {!commodityOiOnly && <text x={width - right + 5} y={top - 6} textAnchor="start" className="oi-wall-delta-axis-label">Δ Cr</text>}
      <text x={profileCenter} y={top - 6} textAnchor="middle" className="oi-wall-profile-heading">{isNetDeltaMetric ? `NET Δ${barMetric === 'net-delta-5m' ? ' · 5M' : barMetric === 'net-delta-30m' ? ' · 30M' : ''} (Cr)` : barMetric === 'writing' ? 'BUILDUP (Cr)' : isPremiumChangeMetric ? `OI PREMIUM Δ${barMetric === 'premium-change-30m' ? ' · 30M' : ''} (₹ Cr)` : isOiChangeMetric ? `OI Δ${barMetric === 'change-5m' ? ' · 5M' : barMetric === 'change-15m' ? ' · 15M' : barMetric === 'change-30m' ? ' · 30M' : ''} (k)` : 'OI (Cr)'}</text>
      <text x={profileCenter} y={top + 5} textAnchor="middle" className="oi-wall-profile-scale">{isNetDeltaMetric ? `Bearish ← · → Bullish · ${netDeltaMetricLabel}` : 'Call ← · → Put'}</text>
      {!isNetDeltaMetric && <><text x={netReadoutX} y={top - 6} textAnchor="start" className="oi-wall-profile-scale">{isPremiumChangeMetric ? 'NET ₹ Δ' : isOiChangeMetric ? 'NET OI Δ' : isTotalOiMetric ? 'NET OI' : barMetric === 'writing' ? 'NET BUILDUP' : 'NET Δ'}</text>{!isTotalOiMetric && <text x={netReadoutX} y={top + 5} textAnchor="start" className="oi-wall-profile-scale">{isSellerOiMetric ? oiChangeLabel : barMetric === 'writing' ? 'put − call · Cr' : ignoreOpeningFiveMinutes ? 'since 09:20' : readout.hasOpeningBaseline ? 'since open' : 'since baseline'}</text>}</>}
      {showNetOiPeak && <text x={peakOiColumnX} y={top - 6} textAnchor="middle" className="oi-wall-profile-scale">NET PEAK {isPremiumChangeMetric ? '(₹ Cr)' : '(k)'}</text>}
      {isTotalOiMetric && <text x={maxOiColumnX} y={top - 6} textAnchor="middle" className="oi-wall-profile-scale">MAX NET OI (k)</text>}
      <line x1={profileCenter} x2={profileCenter} y1={top + 10} y2={height - bottom} className="oi-wall-profile-zero"/>
      {profile.map((row) => <g key={row.strike} className="oi-wall-profile-row">
        {isNetDeltaMetric && netDeltaValue(row) !== null && netDeltaValue(row) !== 0 && (() => {
          const value = netDeltaValue(row)!
          const barLen = barWidth(value)
          const x1 = value < 0 ? profileCenter - barLen : profileCenter
          const x2 = value < 0 ? profileCenter : profileCenter + barLen
          return <line x1={x1} x2={x2} y1={y(chartStrike(row.strike))} y2={y(chartStrike(row.strike))} className={`oi-wall-profile-bar net-delta ${value < 0 ? 'negative' : 'positive'}`} style={{ strokeWidth: `${1.15 + 2.25 * Math.sqrt(Math.abs(value) / profileMaxOi)}px`, opacity: .65 + .35 * Math.sqrt(Math.abs(value) / profileMaxOi) }}><title>{`Strike ${row.strike.toLocaleString('en-IN')} · initiated net Δ ${netDeltaMetricLabel}: ${formatBarValue(value)}`}</title></line>
        })()}
        {(() => {
          const trend = selectedMetricTrendByStrike.get(row.strike)
          if (!trend) return null
          const trendClass = trend.change > 0 ? 'rising' : trend.change < 0 ? 'falling' : 'flat'
          const barLen = isNetDeltaMetric
            ? barWidth(netDeltaValue(row) ?? 0)
            : Math.max(barWidth(metricValue(row, 'CE') ?? 0), barWidth(metricValue(row, 'PE') ?? 0))
          const labelX = profileCenter + barLen + 4
          return <text x={labelX} y={y(chartStrike(row.strike)) + 3} textAnchor="start" className={`oi-wall-profile-trend ${trendClass}`}><title>{`${row.strike.toLocaleString('en-IN')} · ${selectedMetricLabel} changed over last 5 min: ${formatTrendValue(trend.from)} → ${formatTrendValue(trend.to)} (Δ ${formatTrendValue(trend.change)})`}</title>{trend.change > 0 ? '↑' : trend.change < 0 ? '↓' : '→'}</text>
        })()}
        {(() => {
          const isOiChangeReadout = isSellerOiMetric
          const isPremiumReadout = isPremiumChangeMetric
          const isWritingReadout = barMetric === 'writing'
          const readoutValue = isPremiumReadout ? sellerNetOiChange(row, true) : isOiChangeReadout ? sellerNetOiChange(row) : isTotalOiMetric ? netTotalOiValue(row) : isWritingReadout ? estimatedWritingNetValue(row) : netDeltaValue(row)
          const displayedReadout = readoutValue == null ? 'unavailable' : isPremiumReadout ? formatPremiumValue(readoutValue) : isOiChangeMetric || isTotalOiMetric ? formatOiChange(readoutValue) : signedCr(readoutValue)
          const title = isOiChangeReadout
            ? `Strike ${row.strike.toLocaleString('en-IN')} · seller-side ${isPremiumReadout ? 'premium-weighted ' : ''}net OI change ${oiChangeLabel}: ${readoutValue == null ? 'unavailable' : `${displayedReadout} · ${readoutValue > 0 ? 'bullish' : readoutValue < 0 ? 'bearish' : 'neutral'}`}`
            : isTotalOiMetric
              ? `Strike ${row.strike.toLocaleString('en-IN')} · net raw OI (PE − CE): ${displayedReadout}`
              : isWritingReadout
                ? `Strike ${row.strike.toLocaleString('en-IN')} · net estimated short buildup (put − call) since selected baseline: ${displayedReadout} Cr · ${readoutValue == null || readoutValue === 0 ? 'neutral' : readoutValue > 0 ? 'bullish' : 'bearish'}`
                : `Strike ${row.strike.toLocaleString('en-IN')} · net initiated Δ ${netDeltaMetricLabel}`
          return <text x={netReadoutX} y={y(chartStrike(row.strike)) + 3} textAnchor="start" className={`oi-wall-profile-delta-value${readoutValue == null ? ' unavailable' : readoutValue > 0 ? ' positive' : readoutValue < 0 ? ' negative' : ''}`}><title>{title}</title>{readoutValue == null ? '—' : displayedReadout}</text>
        })()}
        {showNetOiPeak && (() => {
          const peak = netOiPeakByStrike.get(row.strike)
          if (!peak) return null
          const formatted = isPremiumChangeMetric ? formatPremiumValue(peak.value) : formatOiChange(peak.value)
          return <text x={peakOiColumnX} y={y(chartStrike(row.strike)) + 3} textAnchor="middle" className={`oi-wall-net-peak ${peak.value > 0 ? 'positive' : peak.value < 0 ? 'negative' : ''}`}><title>{`Strike ${row.strike.toLocaleString('en-IN')} · largest absolute net ${isPremiumChangeMetric ? 'premium-weighted ' : ''}OI change seen through selected replay time: ${formatted} · ${formatIstClock(peak.at)} IST`}</title>{formatted}</text>
        })()}
        {isTotalOiMetric && (() => {
          const maximum = maxNetOiByStrike.get(row.strike)
          if (!maximum) return <text x={maxOiColumnX} y={y(chartStrike(row.strike)) + 3} textAnchor="middle" className="oi-wall-max-oi">—</text>
          return <text x={maxOiColumnX} y={y(chartStrike(row.strike)) + 3} textAnchor="middle" className={`oi-wall-max-oi ${maximum.value > 0 ? 'positive' : maximum.value < 0 ? 'negative' : ''}`}><title>{`Strike ${row.strike.toLocaleString('en-IN')} · largest absolute net OI (PE − CE) observed through ${formatIstClock(readout.at)} IST: ${formatOiChange(maximum.value)} · observed at ${formatIstClock(maximum.at)} IST`}</title>{formatOiChange(maximum.value)}</text>
        })()}
        {!isNetDeltaMetric && (['CE', 'PE'] as const).map((side) => {
          const value = metricValue(row, side)
          if (value === null || value === 0) return null
          const barLen = barWidth(value)
          const extendsLeft = side === 'CE'
          const x1 = extendsLeft ? profileCenter - barLen : profileCenter
          const x2 = extendsLeft ? profileCenter : profileCenter + barLen
          const sideName = side === 'CE' ? 'Call' : 'Put'
          const oi = side === 'CE' ? row.callOi : row.putOi
          const change = oiChangeFor(row, side)
          const buildup = side === 'CE' ? row.callShortBuildCr : row.putShortBuildCr
          const barClass = isSellerOiMetric
            ? (side === 'CE' ? -value : value) > 0 ? 'bullish' : 'bearish'
            : side === 'CE' ? 'call' : 'put'
          return <line key={side} x1={x1} x2={x2} y1={y(chartStrike(row.strike))} y2={y(chartStrike(row.strike))} className={`oi-wall-profile-bar ${barClass}${value < 0 ? ' reduced' : ''}`} style={{ strokeWidth: `${1.15 + 2.25 * Math.sqrt(Math.abs(value) / profileMaxOi)}px`, opacity: .65 + .35 * Math.sqrt(Math.abs(value) / profileMaxOi) }}><title>{`${sideName} ${barMetric === 'total' ? 'OI' : isOiChangeMetric ? `OI change ${oiChangeLabel} · ${barClass} seller read` : isPremiumChangeMetric ? `estimated premium value of OI change ${oiChangeLabel}` : `estimated short buildup since ${writingBaselinePoint ? formatIstClock(writingBaselinePoint.at) : selectedStartLabel}`} at ${row.strike.toLocaleString('en-IN')}: ${formatBarValue(value)} · current OI ${formatOi(oi)} · OI change ${change === null ? 'unavailable' : formatOiChange(change)} · LTP ₹${(side === 'CE' ? row.callLtp : row.putLtp)?.toLocaleString('en-IN', { maximumFractionDigits: 2 }) ?? 'unavailable'} · session estimated short buildup ${buildup === null ? 'unavailable' : `${formatCr(buildup)} Cr`}`}</title></line>
        })}
        <text x={timelineLeft - 6} y={y(chartStrike(row.strike)) + 3} textAnchor="end" className={`oi-wall-profile-strike${strongestPositive?.strike === row.strike ? ' top-positive' : ''}${strongestNegative?.strike === row.strike ? ' top-negative' : ''}${strongestAbsolute?.strike === row.strike ? ' top-absolute' : ''}`}><title>{strikeHighlightTitle(row)}</title>{row.strike.toLocaleString('en-IN')}</text>
        {gammaWallStrikes.callWall === row.strike && <text x={timelineLeft - (wideProfile ? 60 : 56)} y={y(chartStrike(row.strike)) + 3} textAnchor="end" className="oi-wall-gamma-wall-tag call"><title>{`Call gamma wall · strongest positive net gamma exposure at replay ${formatIstClock(readout.at)} IST: ${formatCr(gammaExposureByStrike.get(row.strike)!.netCr)} Cr per 1% move`}</title>Call γ</text>}
        {gammaWallStrikes.putWall === row.strike && <text x={timelineLeft - (wideProfile ? 60 : 56)} y={y(chartStrike(row.strike)) + 3} textAnchor="end" className="oi-wall-gamma-wall-tag put"><title>{`Put gamma wall · strongest negative net gamma exposure at replay ${formatIstClock(readout.at)} IST: ${formatCr(gammaExposureByStrike.get(row.strike)!.netCr)} Cr per 1% move`}</title>Put γ</text>}
        <line x1={timelineLeft - 4} x2={timelineLeft} y1={y(chartStrike(row.strike))} y2={y(chartStrike(row.strike))} className="oi-wall-profile-tick"><title>{`Strike ${row.strike.toLocaleString('en-IN')}`}</title></line>
      </g>)}
      {profile.map((row) => {
        const strength = wallStrength(row) / wallMaxOi
        const isExtreme = strongestPositive?.strike === row.strike || strongestNegative?.strike === row.strike
        const isAbsoluteExtreme = strongestAbsolute?.strike === row.strike
        const emphasis = isExtreme || isAbsoluteExtreme
        return <line key={`strike-overlay-${row.strike}`} x1={timelineLeft} x2={width - right} y1={y(chartStrike(row.strike))} y2={y(chartStrike(row.strike))} className={`oi-wall-level ${wallSideClass(row)}${strongestPositive?.strike === row.strike ? ' top-positive' : ''}${strongestNegative?.strike === row.strike ? ' top-negative' : ''}${isAbsoluteExtreme ? ' top-absolute' : ''}`} style={{ strokeWidth: `${emphasis ? 2.4 + 2.2 * strength : 1.15 + 1.2 * strength}px`, opacity: emphasis ? .92 : .36 + .3 * strength }}><title>{`${row.strike.toLocaleString('en-IN')} strike · ${wallMetricDescription(row)}${isAbsoluteExtreme ? ` · strongest absolute ${selectedMetricLabel}` : ''}`}</title></line>
      })}
      {!commodityOiOnly && isOiChangeMetric && profile.map((row) => {
        const isGammaWall = gammaWallStrikes.callWall === row.strike || gammaWallStrikes.putWall === row.strike
        const peak = netOiPeakByStrike.get(row.strike)
        const current = sellerNetOiChange(row)
        if (!isGammaWall || !peak || current === null || !oiUnwindingAtStrike(row.strike)) return null
        return <g key={`oi-unwinding-${row.strike}`} className="oi-wall-unwinding-tag">
          <title>{`${row.strike.toLocaleString('en-IN')} γ wall is unwinding: current net OI Δ ${formatOiChange(current)} is below 60% of its replay-to-date net peak ${formatOiChange(peak.value)} · peak at ${formatIstClock(peak.at)} IST`}</title>
          <rect x={timelineLeft + 8} y={y(chartStrike(row.strike)) - 19} width={61} height={13} rx={4} />
          <text x={timelineLeft + 38.5} y={y(chartStrike(row.strike)) - 9.5} textAnchor="middle">UNWINDING</text>
        </g>
      })}
      {currentChartPrice !== null && currentChartPrice >= low && currentChartPrice <= high && <g className="oi-wall-current-price-ref">
        <line x1={timelineLeft} x2={width - right} y1={y(currentChartPrice)} y2={y(currentChartPrice)} className={`oi-wall-current-price-line ${priceMode === 'futures' && !commodityOiOnly ? 'futures' : 'spot'}`} />
        <g className={`oi-wall-current-price-tag ${priceMode === 'futures' && !commodityOiOnly ? 'futures' : 'spot'}`}>
          <rect x={width - right + 6} y={y(currentChartPrice) - 9} width={58} height={18} rx={4} />
          <text x={width - right + 35} y={y(currentChartPrice) + 3.5} textAnchor="middle">{currentChartPrice.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</text>
        </g>
      </g>}
      <path d={priceLinePath} className={`oi-wall-line ${priceMode === 'futures' ? 'futures' : 'spot'}`}/>
      {!commodityOiOnly && <path d={initiatedDeltaLinePath} className="oi-wall-line initiated-delta"><title>Overall initiated delta since {aggregateDeltaBaselineIndex >= 0 ? formatIstClock(scalePoints[aggregateDeltaBaselineIndex]!.at) : selectedStartLabel} · valid captured observations connected across unavailable samples; no values are interpolated</title></path>}
      {!isTotalOiMetric && showTotalOiWalls && (() => {
        const renderWallTag = (wall: OIWallProfileRow, kind: 'call' | 'put', offsetSameStrike: number) => {
          const text = `${kind === 'call' ? 'CE' : 'PE'} ${formatOiUnits((kind === 'call' ? wall.callOi : wall.putOi) ?? 0)}`
          const pillW = 66
          const wallY = y(chartStrike(wall.strike)) + offsetSameStrike
          const pillX = width - right + 6
          return <g key={`raw-wall-pill-${kind}`} className={`oi-wall-raw-pill ${kind}`}>
            <rect x={pillX} y={wallY - 8} width={pillW} height={15} rx={4} />
            <text x={pillX + pillW / 2} y={wallY + 2.5} textAnchor="middle">{text}</text>
            <title>{`Total OI ${kind === 'call' ? 'Call' : 'Put'} Wall at ${wall.strike.toLocaleString('en-IN')}: CE ${formatOi(wall.callOi)} · PE ${formatOi(wall.putOi)}`}</title>
          </g>
        }
        const sameStrike = rawOiWalls.callWall && rawOiWalls.putWall && rawOiWalls.callWall.strike === rawOiWalls.putWall.strike
        return <>
          {rawOiWalls.callWall && renderWallTag(rawOiWalls.callWall, 'call', sameStrike ? -9 : 0)}
          {rawOiWalls.putWall && renderWallTag(rawOiWalls.putWall, 'put', sameStrike ? 9 : 0)}
        </>
      })()}
      {showGoldenStrikeTimers && goldenStrikeZones.length > 0 && (() => {
        const activeZone = goldenStrikeZones[goldenStrikeZones.length - 1]!
        const label = `${activeZone.durationMinutes}m`
        const pillW = Math.max(36, label.length * 6.1 + 14)
        const endX = xAtMinute(activeZone.end)
        const centerX = xAtMinute((activeZone.start + activeZone.end) / 2)
        const preferredX = Math.max(centerX - pillW / 2, endX - pillW - 4)
        const pillX = Math.max(timelineLeft + 6, Math.min(width - right - pillW - 76, preferredX))
        const strikeY = y(chartStrike(activeZone.strike))
        const aboveY = Math.max(top + 2, strikeY - 22)
        const belowY = Math.min(height - bottom - 17, strikeY + 8)
        const priceY = currentChartPrice === null ? null : y(currentChartPrice)
        const overlapsSpot = (candidateY: number) => priceY !== null && Math.abs(candidateY + 7.5 - priceY) < 15
        const pillY = overlapsSpot(aboveY) && !overlapsSpot(belowY)
          ? belowY
          : overlapsSpot(aboveY) && overlapsSpot(belowY) && priceY !== null && Math.abs(belowY + 7.5 - priceY) > Math.abs(aboveY + 7.5 - priceY)
            ? belowY
            : aboveY
        const driverLabel = activeZone.driverTag
        const driverW = driverLabel ? Math.min(width - (width - right + 76) - 4, driverLabel.length * 5.5 + 12) : 0
        return <>
          <g className={`oi-wall-golden-pill ${activeZone.bias}`}>
            <rect x={pillX} y={pillY} width={pillW} height={15} rx={4} />
            <text x={pillX + pillW / 2} y={pillY + 10.5} textAnchor="middle">{label}</text>
          </g>
          {driverLabel && <g className={`oi-wall-golden-pill ${activeZone.bias}`}>
            <rect x={width - right + 76} y={strikeY - 8} width={driverW} height={16} rx={5} />
            <text x={width - right + 76 + driverW / 2} y={strikeY + 3} textAnchor="middle">{driverLabel}</text>
          </g>}
        </>
      })()}
      {hovered && hoveredIndex !== null && <line x1={x(hoveredIndex)} x2={x(hoveredIndex)} y1={top} y2={sampleBottom} className="oi-wall-cursor"/>}
      {timeTicks.map((minute, index) => { const time = clockLabel(minute); return <text key={minute} x={xAtMinute(minute)} y={height - 10} textAnchor={index === 0 ? 'start' : index === timeTicks.length - 1 ? 'end' : 'middle'} className="pinlane-axis-label">{time}</text> })}
      {selectionDrag && <rect x={Math.min(selectionDrag.startX, selectionDrag.endX)} y={top} width={Math.abs(selectionDrag.endX - selectionDrag.startX)} height={height - top - 18} className="oi-wall-selection-band" />}
      <rect x={timelineLeft} y={top} width={plotWidth} height={height - top - 18} fill="transparent" className="pinlane-hit-area" onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerUp} onPointerCancel={() => { selectionStartRef.current = null; setSelectionDrag(null) }}/>
    </svg>{hovered && hoveredIndex !== null && <div className={`pinlane-tooltip oi-wall-hover-tooltip${tooltipBelowCursor ? ' below' : ''}`} style={{ left: `${clampedTooltipX}%`, top: `${buildupTooltipY}%` }}><strong>{formatIstClock(hovered.at)} IST · {commodityOiOnly ? 'MCX future' : priceMode === 'futures' ? 'Future' : 'Spot'} {hoveredPrice?.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) ?? 'unavailable'}</strong>{priceMode === 'futures' && !commodityOiOnly && <span>Spot {hovered.spot?.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) ?? 'unavailable'} · strike lanes adjusted by basis</span>}{!commodityOiOnly && <span>Initiated Δ {aggregateDeltaAt(hoveredIndex) == null ? 'unavailable' : `${aggregateDeltaAt(hoveredIndex)! > 0 ? '+' : ''}${formatCr(aggregateDeltaAt(hoveredIndex)!)} Cr (${initiatedDeltaSeries[hoveredIndex]?.readPct ?? 0}% classified)`}{sampleDeltas[hoveredIndex] != null ? ` · Sample Δ ${sampleDeltas[hoveredIndex]! > 0 ? '+' : ''}${formatCr(sampleDeltas[hoveredIndex]!)} Cr` : ''}</span>}</div>}</div>

    <div className="oi-wall-legend">
      <span><i className={priceMode === 'futures' && !commodityOiOnly ? 'futures' : 'spot'}/> {commodityOiOnly ? 'MCX future' : priceMode === 'futures' ? 'Futures' : 'Spot'}</span>
      {!commodityOiOnly && <>
      <span><i className="initiated-delta"/> Initiated Δ · since {aggregateDeltaBaselineIndex >= 0 ? formatIstClock(scalePoints[aggregateDeltaBaselineIndex]!.at) : selectedStartLabel}</span>
      <span><i className="sample-positive"/> Sample Δ</span>
      <span><i className="golden-strike-halo bullish"/> Bullish <i className="golden-strike-halo bearish"/> Bearish golden strike</span>
      {!isTotalOiMetric && showTotalOiWalls && <span><i className="raw-oi-wall"/> Total OI walls</span>}
      {isNetDeltaMetric
        ? <><span><i className="net-bearish"/> Net Δ −</span><span><i className="net-bullish"/> Net Δ +</span></>
        : isSellerOiMetric
          ? <><span><i className="net-bullish"/> Bullish seller OI</span><span><i className="net-bearish"/> Bearish seller OI</span></>
          : <><span><i className="profile-call"/> CE</span><span><i className="profile-put"/> PE</span></>}
      <span><i className="oi-trend">↑↓</i> 5m trend</span>
      <details className="oi-wall-method-details"><summary>Method &amp; reading guide</summary><p>{isNetDeltaMetric ? `Net delta bars, values, and wall lines use spot-adjusted classified initiated flow by strike ${netDeltaMetricLabel}; gaps over two minutes are skipped.` : `Bars and wall lines show ${selectedMetricLabel}; the right column shows ${isPremiumChangeMetric ? 'estimated net premium value of OI change' : isOiChangeMetric ? 'net seller-side OI change (PE Δ − CE Δ)' : isTotalOiMetric ? 'raw net OI (PE − CE)' : 'net estimated short buildup (put − call)'}.`} Sample Δ is the capture-to-capture change in overall initiated Δ. Drag across the chart to zoom; click any point to replay.</p></details>
      </>}
    </div>

    {compareTimes.length > 0 && <section className="card oi-replay-range" aria-label="OI change start and end time">
      <div className="oi-replay-range-heading"><strong>OI change window</strong><div className="oi-chart-click-target" role="group" aria-label="Chart click sets comparison time"><small>Chart click sets</small><button type="button" className={chartClickTarget === 'start' ? 'active' : ''} aria-pressed={chartClickTarget === 'start'} onClick={() => onChartClickTarget('start')}>Start</button><button type="button" className={chartClickTarget === 'end' ? 'active' : ''} aria-pressed={chartClickTarget === 'end'} onClick={() => onChartClickTarget('end')}>End</button></div></div>
      <div className="oi-replay-dual-times"><span><small>Start</small><strong>{formatIstClock(compareTimes[compareStartIndex]!)} IST</strong></span><span><small>End</small><strong>{formatIstClock(compareTimes[compareEndIndex]!)} IST</strong></span></div>
      <div className="oi-replay-dual-track" style={{ '--start': `${compareStartIndex / Math.max(1, compareTimes.length - 1) * 100}%`, '--end': `${compareEndIndex / Math.max(1, compareTimes.length - 1) * 100}%` } as CSSProperties}>
        <input className="start" aria-label="OI comparison start time" type="range" min="0" max={compareTimes.length - 1} value={compareStartIndex} onChange={(event) => onCompareStart(compareTimes[Number(event.target.value)]!)} />
        <input className="end" aria-label="OI comparison end time" type="range" min="0" max={compareTimes.length - 1} value={compareEndIndex} onChange={(event) => onCompareEnd(compareTimes[Number(event.target.value)]!)} />
      </div>
    </section>}

    {!commodityOiOnly && oiBuilds}

    <div className="oi-wall-readout">
      <div><small>Replay · {formatIstClock(readout.at)} IST</small><strong>{commodityOiOnly ? readout.spot === null ? 'No MCX quote' : `MCX future ${readout.spot.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : priceMode === 'futures' ? readout.futuresPrice === null ? 'No futures quote' : `Future ${readout.futuresPrice.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : readout.spot === null ? 'Spot CAS ignored' : `Spot ${readout.spot.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`}</strong>{!commodityOiOnly && priceMode === 'futures' && readout.futuresPrice !== null && readout.spot !== null && <span>Spot {readout.spot.toLocaleString('en-IN', { maximumFractionDigits: 2 })} · basis-adjusted</span>}<span>Hover to inspect · click to replay · drag to zoom</span></div>
      <div><small>Nearest strike · {detailRow?.strike.toLocaleString('en-IN') ?? '—'} · OI {oiChangeLabel}</small><span>CE {detailRow && oiChangeFor(detailRow, 'CE') != null ? `${oiChangeFor(detailRow, 'CE')! > 0 ? '+' : ''}${formatOi(oiChangeFor(detailRow, 'CE')!)}` : '—'} · OI {formatOi(detailRow?.callOi ?? null)}</span><span>PE {detailRow && oiChangeFor(detailRow, 'PE') != null ? `${oiChangeFor(detailRow, 'PE')! > 0 ? '+' : ''}${formatOi(oiChangeFor(detailRow, 'PE')!)}` : '—'} · OI {formatOi(detailRow?.putOi ?? null)}</span>{!isRollingOiMetric && <span>Baseline {readout.oiBaselineAt ? `${formatIstClock(readout.oiBaselineAt)} IST` : 'Unavailable'}</span>}</div>
      {!commodityOiOnly && <>
      <div className={detailRow == null || netDeltaValue(detailRow) == null ? '' : netDeltaValue(detailRow)! > 0 ? 'put' : netDeltaValue(detailRow)! < 0 ? 'call' : ''}><small>Strike {detailRow?.strike.toLocaleString('en-IN') ?? '—'} · net Δ {netDeltaMetricLabel}</small><strong>{detailRow == null || netDeltaValue(detailRow) == null ? 'Unavailable' : `${netDeltaValue(detailRow)! > 0 ? '+' : ''}${formatCr(netDeltaValue(detailRow)!)} Cr`}</strong><span>Spot-adjusted initiated flow at this strike; gaps &gt;2m skipped.</span></div>
      <div><small>Est. short buildup · {detailRow?.strike.toLocaleString('en-IN') ?? '—'}</small><span className="call">CE {detailRow?.callShortBuildCr == null ? '—' : `${detailRow.callShortBuildCr.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Cr`} · step {callWritingStep == null ? '—' : `+${callWritingStep.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}</span><span className="put">PE {detailRow?.putShortBuildCr == null ? '—' : `${detailRow.putShortBuildCr.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Cr`} · step {putWritingStep == null ? '—' : `+${putWritingStep.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}</span><span>{detailRow ? `Baseline ${baselineLabel}${readout.skippedIntervals ? ` · ${readout.skippedIntervals} gaps` : ''}` : 'Strike unavailable'}</span></div>
      <div><small>Largest short buildup · last 5 min</small>{recentShortBuildupStatus === 'history' ? <span>Need 5 min history</span> : recentShortBuildupStatus === 'gap' ? <span>Gap in 5m window</span> : recentShortBuildup.length ? recentShortBuildup.map((row) => <span className={row.optionType === 'CE' ? 'call' : 'put'} key={`${row.strike}:${row.optionType}`}>Short {row.optionType} {row.strike.toLocaleString('en-IN')} · {formatCr(row.deltaCr)} Cr</span>) : <span>No short buildup in window</span>}<span>OI up, spot-adj premium down</span></div>
      </>}
    </div>

    <details className="card oi-wall-scorecard">
      <summary>
        <strong>Wall-test replay scorecard</strong>
        <span>
          {wallTestScorecard.events.length
            ? `${wallTestScorecard.events.length} tests · `
            : 'No ±1 strike wall tests through replay time · '}
          {wallTestScorecard.events.length > 0 && <>
            <b className="held">{wallTestScorecard.held} held</b>{' · '}
            <b className="broke">{wallTestScorecard.broke} broke</b>
            {wallTestScorecard.testing > 0 ? <> · <b className="testing">{wallTestScorecard.testing} testing</b></> : null}
          </>}
        </span>
        <small>Click a row to replay</small>
      </summary>
      {wallTestScorecard.events.length > 0 && <div className="oi-wall-scorecard-table-wrap">
        <table className="oi-wall-scorecard-table">
          <thead><tr><th>IST</th><th>Level</th><th>Strike</th><th>Touch Spot</th><th>5m Δ</th><th>15m Δ</th><th>Outcome</th></tr></thead>
          <tbody>{wallTestScorecard.events.map((event) => {
            const fmtMove = (v: number | null) => v === null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(0)} pts`
            return <tr key={`${event.at}:${event.role}:${event.strike}`} className="oi-wall-scorecard-row" onClick={() => onReplayAt?.(event.at)} title={`Jump replay to ${formatIstClock(event.at)} IST`}>
              <td><button type="button" className="pin-log-time" onClick={(e) => { e.stopPropagation(); onReplayAt?.(event.at) }}>{formatIstClock(event.at)}</button></td>
              <td>{event.role}</td>
              <td>{event.strike.toLocaleString('en-IN')}</td>
              <td>{event.touchSpot.toLocaleString('en-IN', { maximumFractionDigits: 1 })}</td>
              <td className={event.delta5m === null ? '' : event.delta5m > 0 ? 'positive' : event.delta5m < 0 ? 'negative' : ''}>{fmtMove(event.delta5m)}</td>
              <td className={event.delta15m === null ? '' : event.delta15m > 0 ? 'positive' : event.delta15m < 0 ? 'negative' : ''}>{fmtMove(event.delta15m)}</td>
              <td><span className={`oi-wall-scorecard-badge ${event.outcome}`}>{event.outcome}</span></td>
            </tr>
          })}</tbody>
        </table>
      </div>}
    </details>
  </div>
}

function atmStrikeFor(snapshot: RecordedQuoteSnapshot): number | null {
  const strikes = [...new Set(snapshot.legs.map((leg) => leg.strike))].sort((a, b) => a - b)
  return strikes.length
    ? strikes.reduce((nearest, strike) => Math.abs(strike - snapshot.spot) < Math.abs(nearest - snapshot.spot) ? strike : nearest, strikes[0]!)
    : null
}

function nearbyStrikeDeltas(snapshot: RecordedQuoteSnapshot, byStrike: Map<number, number> | undefined): NearbyStrikeDelta[] {
  const strikes = [...new Set(snapshot.legs.map((leg) => leg.strike))]
    .sort((a, b) => Math.abs(a - snapshot.spot) - Math.abs(b - snapshot.spot) || a - b)
    .slice(0, 5)
  return strikes.sort((a, b) => a - b).map((strike) => ({ strike, initiatedCr: byStrike?.get(strike) ?? (byStrike ? 0 : null) }))
}

function derivePinStatusHistory(snapshots: RecordedQuoteSnapshot[], pins: PinPoint[]): PinPoint[] {
  return pins.map((point, index) => {
    const cutoff = Date.parse(point.at) - 5 * 60_000
    let low = 0
    let high = index
    while (low < high) {
      const middle = (low + high) >>> 1
      if (Date.parse(pins[middle]!.at) < cutoff) low = middle + 1
      else high = middle
    }
    const recent = pins.slice(low, index + 1)
    const pinCounts = new Map<number, number>()
    for (const sample of recent) if (sample.pin !== null) pinCounts.set(sample.pin, (pinCounts.get(sample.pin) ?? 0) + 1)
    const stablePin = [...pinCounts.entries()].sort((a, b) => b[1] - a[1])[0] ?? null
    const stability = stablePin && recent.length ? stablePin[1] / recent.length : 0
    const halfLane = strikeStepFor(snapshots[index]!) / 2
    const locked = Boolean(stablePin && recent.length >= 5 && stability >= 0.8 && recent.every((sample) => sample.pin !== null && Math.abs(sample.spot - stablePin[0]) <= halfLane))

    const target = Date.parse(point.at) - 5 * 60_000
    let baselineLow = 0
    let baselineHigh = index - 1
    let baselineIndex = -1
    while (baselineLow <= baselineHigh) {
      const middle = (baselineLow + baselineHigh) >>> 1
      if (Date.parse(pins[middle]!.at) <= target) { baselineIndex = middle; baselineLow = middle + 1 }
      else baselineHigh = middle - 1
    }
    const baseline = baselineIndex >= 0 && target - Date.parse(pins[baselineIndex]!.at) <= 2 * 60_000 ? pins[baselineIndex]! : null
    const outsideLane = point.pin !== null && Math.abs(point.spot - point.pin) > halfLane
    const wasNearLane = Boolean(baseline && baseline.pin !== null && Math.abs(baseline.spot - baseline.pin) <= halfLane)
    const breaking = outsideLane && wasNearLane
    const state: PinState = point.contested ? 'WEAK / CONTESTED'
      : locked ? 'LOCKED'
        : breaking ? 'BREAKING'
          : stability >= 0.8 && recent.length >= 3 ? 'STABLE'
            : point.pin !== null ? 'SHIFTING' : 'NO GAMMA DATA'
    const stateExplanation = state === 'LOCKED'
      ? 'The confirmed strike persisted and spot stayed within half a strike step for five minutes.'
      : state === 'STABLE'
        ? 'The confirmed strike persisted, but spot is outside the lane or there is not yet five minutes of lock evidence.'
        : state === 'BREAKING'
          ? 'Spot moved from inside to outside the confirmed lane during the five-minute comparison window.'
          : state === 'WEAK / CONTESTED'
            ? 'The raw strike ranking is close or a challenger is still waiting for pin-flip confirmation.'
            : state === 'SHIFTING'
              ? 'The confirmed strike is changing, or recent captures do not show a stable pin.'
              : 'The selected capture has no usable provider gamma values.'
    return { ...point, state, stateExplanation }
  })
}

function buildConfirmedPinHistory(snapshots: RecordedQuoteSnapshot[], sinceOpenSeries: ReturnType<typeof buildSinceOpenFlowSeries>): PinPoint[] {
  let confirmedStrike: number | null = null
  let previousExpiry: string | undefined
  let pendingStrike: number | null = null
  let pendingCount = 0
  let pinBaselineAt: string | null = null
  let pinBaselineReason: PinPoint['pinBaselineReason'] = null
  let previousSnapshot: RecordedQuoteSnapshot | null = null
  const accumulatedByStrike = new Map<number, number>()
  const coverageByStrike = new Map<number, { classified: number; total: number }>()
  const points: PinPoint[] = []

  for (let index = 0; index < snapshots.length; index += 1) {
    const snapshot = snapshots[index]!
    const concentrations = gammaConcentrations(snapshot)
    const leader = concentrations[0] ?? null
    const runnerUp = concentrations[1] ?? null
    const rawLeadPct = leader
      ? runnerUp ? (leader.weight - runnerUp.weight) / leader.weight * 100 : 100
      : null
    const oldConfirmedStrike = confirmedStrike
    const expiryChanged = Boolean(confirmedStrike !== null && snapshot.expiry && previousExpiry && snapshot.expiry !== previousExpiry)
    if (expiryChanged) {
      confirmedStrike = null
      pendingStrike = null
      pendingCount = 0
    }
    previousExpiry = snapshot.expiry

    if (confirmedStrike === null) {
      confirmedStrike = leader?.strike ?? null
      pendingStrike = null
      pendingCount = 0
    } else if (leader && leader.strike !== confirmedStrike) {
      const incumbentWeight = concentrations.find((row) => row.strike === confirmedStrike)?.weight ?? 0
      const challengerLeadPct = incumbentWeight > 0 ? (leader.weight - incumbentWeight) / incumbentWeight * 100 : Infinity
      if (challengerLeadPct >= PIN_SWITCH_MARGIN_PCT) {
        if (pendingStrike === leader.strike) pendingCount += 1
        else { pendingStrike = leader.strike; pendingCount = 1 }
        if (pendingCount >= PIN_SWITCH_CONFIRMATIONS) {
          confirmedStrike = leader.strike
          pendingStrike = null
          pendingCount = 0
        }
      } else {
        pendingStrike = null
        pendingCount = 0
      }
    } else {
      pendingStrike = null
      pendingCount = 0
    }

    const pinChanged = oldConfirmedStrike !== null && confirmedStrike !== null && oldConfirmedStrike !== confirmedStrike
    const pinWasEstablished = oldConfirmedStrike === null && confirmedStrike !== null
    const resetBaseline = Boolean(expiryChanged || pinChanged || pinWasEstablished)
    if (resetBaseline) {
      pinBaselineAt = snapshot.at
      pinBaselineReason = expiryChanged ? 'expiry change' : pinChanged ? 'pin flip' : 'pin set'
      accumulatedByStrike.clear()
      coverageByStrike.clear()
    } else if (previousSnapshot && confirmedStrike !== null) {
      const step = initiatedDeltaStep(snapshot, previousSnapshot)
      for (const reading of step ?? []) {
        accumulatedByStrike.set(reading.strike, (accumulatedByStrike.get(reading.strike) ?? 0) + reading.initiatedCr)
        if (reading.totalChangedOi > 0) {
          const coverage = coverageByStrike.get(reading.strike) ?? { classified: 0, total: 0 }
          coverage.classified += reading.classifiedChangedOi
          coverage.total += reading.totalChangedOi
          coverageByStrike.set(reading.strike, coverage)
        }
      }
    }
    previousSnapshot = snapshot

    const winnerIsUnclear = rawLeadPct !== null && rawLeadPct < PIN_SWITCH_MARGIN_PCT
    const heldWeight = confirmedStrike === null ? 0 : concentrations.find((row) => row.strike === confirmedStrike)?.weight ?? 0
    const challengerLeadPct = leader && leader.strike !== confirmedStrike && heldWeight > 0
      ? (leader.weight - heldWeight) / heldWeight * 100
      : null
    const sinceOpen = sinceOpenSeries[index]
    const strikeDeltas = nearbyStrikeDeltas(snapshot, sinceOpen?.byStrike)
    const pinCoverage = confirmedStrike === null ? null : coverageByStrike.get(confirmedStrike) ?? null
    const pinReadPct = pinCoverage && pinCoverage.total > 0 ? Math.round(pinCoverage.classified / pinCoverage.total * 100) : 0
    const pinLegs = confirmedStrike === null ? [] : snapshot.legs.filter((leg) => leg.strike === confirmedStrike && Number.isFinite(leg.oi) && Number.isFinite(leg.delta))
    const pinNetDeltaCr = pinLegs.length
      ? pinLegs.reduce((sum, leg) => sum + (leg.optionType === 'CE' ? 1 : -1) * leg.oi * Math.abs(leg.delta) * snapshot.spot / 1e7, 0)
      : null
    const initiatedCr = confirmedStrike === null ? null : accumulatedByStrike.get(confirmedStrike) ?? 0
    const readPct = pinReadPct
    const readable = initiatedCr !== null && readPct >= 50
    const strikeFlows = [...accumulatedByStrike.entries()].map(([strike, amount]) => {
      const coverage = coverageByStrike.get(strike)
      return { strike, initiatedCr: amount, readPct: coverage?.total ? Math.round(coverage.classified / coverage.total * 100) : 0 }
    })
    const shortBuildupStrikes = [...(sinceOpen?.byShortBuildup ?? new Map<string, number>())]
      .map(([key, deltaCr]) => {
        const [strike, optionType] = key.split(':')
        return { strike: Number(strike), optionType: optionType as 'CE' | 'PE', deltaCr }
      })
      .sort((a, b) => b.deltaCr - a.deltaCr)
    points.push({
      at: snapshot.at,
      spot: snapshot.spot,
      atm: atmStrikeFor(snapshot),
      nearbyStrikeDeltas: strikeDeltas,
      shortBuildupStrikes,
      pin: confirmedStrike,
      pinNetDeltaCr,
      rawPin: leader?.strike ?? null,
      rawLeadPct,
      challengerLeadPct,
      pendingCaptures: pendingCount,
      contested: Boolean(leader && (leader.strike !== confirmedStrike || winnerIsUnclear)),
      bias: !readable ? 'unknown' : initiatedCr! > 0 ? 'bullish' : initiatedCr! < 0 ? 'bearish' : 'neutral',
      initiatedCr: readable ? initiatedCr : null,
      readPct,
      marketInitiatedCr: sinceOpen?.initiatedCr ?? null,
      marketReadPct: sinceOpen?.readPct ?? 0,
      pinBaselineAt,
      pinBaselineReason,
      pinFlip: pinChanged,
      strikeFlows,
      state: 'SHIFTING',
      stateExplanation: '',
    })
  }
  return points
}

function PinLaneChart({ points, selectablePoints = points, strikeStep, selectPoint }: { points: PinPoint[]; selectablePoints?: PinPoint[]; strikeStep: number; selectPoint: (index: number) => void }) {
  const svgRef = useRef<SVGSVGElement>(null)
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null)
  const [showDelta, setShowDelta] = useState(true)
  const [showPinNetDelta, setShowPinNetDelta] = useState(() => localStorage.getItem('hedgewall:pin-break-net-delta') !== 'hidden')
  const [showOiWalls, setShowOiWalls] = useState(true)
  const [showPinLine, setShowPinLine] = useState(() => localStorage.getItem('hedgewall:pin-break-line') !== 'hidden')
  const [showSpot, setShowSpot] = useState(() => localStorage.getItem('hedgewall:pin-break-spot') !== 'hidden')
  const [chartRange, setChartRange] = useState<{ start: number; end: number; followLatest: boolean } | null>(null)
  const [selectionDrag, setSelectionDrag] = useState<{ startX: number; currentX: number } | null>(null)
  const width = 900
  const height = 300
  const left = 174
  const right = 76
  const top = 24
  const bottom = 38
  const plotWidth = width - left - right
  const plotHeight = height - top - bottom
  const sessionStart = 9 * 60 + 15
  const sessionEnd = 15 * 60 + 40
  const sessionStartSeconds = sessionStart * 60
  const sessionEndSeconds = sessionEnd * 60
  const pointSeconds = points.map((point) => sessionSeconds(point.at))
  const selectableSeconds = selectablePoints.map((point) => sessionSeconds(point.at))
  const current = points.at(-1)!
  const latestSeconds = pointSeconds.at(-1) ?? sessionStartSeconds
  const activeRange = chartRange && latestSeconds >= chartRange.start ? chartRange : null
  const viewEnd = activeRange?.followLatest ? Math.max(activeRange.end, latestSeconds) : activeRange?.end ?? sessionEndSeconds
  const viewStart = activeRange?.followLatest
    ? Math.max(sessionStartSeconds, viewEnd - (activeRange.end - activeRange.start))
    : activeRange?.start ?? sessionStartSeconds
  const visibleIndices = pointSeconds.map((second, index) => second >= viewStart && second <= viewEnd ? index : -1).filter((index) => index >= 0)
  const pinStrikeLevels = current.pin === null ? [] : [-2, -1, 0, 1, 2].map((offset) => current.pin! + offset * strikeStep)
  const values = [...visibleIndices.flatMap((index) => { const point = points[index]!; return [point.spot, ...(point.pin === null ? [] : [point.pin - strikeStep / 2, point.pin + strikeStep / 2])] }), ...pinStrikeLevels, ...(showOiWalls ? current.nearbyStrikeDeltas.map((row) => row.strike) : [])]
  const maxNearbyDelta = Math.max(1, ...current.nearbyStrikeDeltas.flatMap((row) => row.initiatedCr === null ? [] : [Math.abs(row.initiatedCr)]))
  const openingSpot = points[0]!.spot
  const priceMovePct = (value: number) => openingSpot ? (value - openingSpot) / openingSpot * 100 : 0
  const priceMoveValues = values.map(priceMovePct)
  const priceMoveMagnitude = Math.max(0.01, ...priceMoveValues.map(Math.abs))
  const priceMoveLimit = priceMoveMagnitude * 1.12
  const deltaValues = visibleIndices.flatMap((index) => { const point = points[index]!; return [
    ...(point.marketInitiatedCr === null ? [] : [point.marketInitiatedCr]),
    ...(point.initiatedCr === null ? [] : [point.initiatedCr]),
  ] })
  const initiatedDeltaPoints = visibleIndices.flatMap((index) => {
    const point = points[index]!
    return point.marketInitiatedCr === null ? [] : [{ index, value: point.marketInitiatedCr }]
  })
  const initiatedDeltaHigh = initiatedDeltaPoints.reduce<(typeof initiatedDeltaPoints)[number] | null>((best, point) => !best || point.value > best.value ? point : best, null)
  const initiatedDeltaLow = initiatedDeltaPoints.reduce<(typeof initiatedDeltaPoints)[number] | null>((best, point) => !best || point.value < best.value ? point : best, null)
  const rawDeltaMin = Math.min(0, ...deltaValues)
  const rawDeltaMax = Math.max(0, ...deltaValues)
  const deltaMagnitude = Math.max(Math.abs(rawDeltaMin), Math.abs(rawDeltaMax), 1)
  const deltaLimit = deltaMagnitude * 1.08 + 1
  const deltaLow = -deltaLimit
  const deltaHigh = deltaLimit
  const x = (index: number) => left + Math.max(0, Math.min(1, (pointSeconds[index]! - viewStart) / Math.max(1, viewEnd - viewStart))) * plotWidth
  const y = (value: number) => top + (priceMoveLimit - priceMovePct(value)) / (2 * priceMoveLimit) * plotHeight
  const ySpotMove = (value: number) => top + (priceMoveLimit - value) / (2 * priceMoveLimit) * plotHeight
  const spotMoveAt = (index: number) => priceMovePct(points[index]!.spot)
  const yDelta = (value: number) => top + (deltaHigh - value) / (deltaHigh - deltaLow) * plotHeight
  const spotLine = visibleIndices.map((index) => `${x(index)},${ySpotMove(spotMoveAt(index))}`).join(' ')
  let deltaPenDown = false
  const deltaLine = visibleIndices.reduce((path, index) => {
    const point = points[index]!
    if (!showDelta || point.marketInitiatedCr === null) { deltaPenDown = false; return path }
    const segment = deltaPenDown ? ' L' : ' M'
    deltaPenDown = true
    return `${path}${segment} ${x(index)} ${yDelta(point.marketInitiatedCr)}`
  }, '')
  let pinNetDeltaPenDown = false
  const pinNetDeltaLine = visibleIndices.reduce((path, index) => {
    const point = points[index]!
    // Skip unavailable samples without lowering the pen: this joins the valid
    // observations on either side while leaving the missing values uninvented.
    if (!showPinNetDelta || point.initiatedCr === null) return path
    const segment = pinNetDeltaPenDown ? ' L' : ' M'
    pinNetDeltaPenDown = true
    return `${path}${segment} ${x(index)} ${yDelta(point.initiatedCr)}`
  }, '')
  const lane = visibleIndices.map((index) => { const point = points[index]!; return point.pin === null ? null : `${x(index)},${y(point.pin + strikeStep / 2)}` }).filter(Boolean) as string[]
  const laneLower = visibleIndices.map((index) => { const point = points[index]!; return point.pin === null ? null : `${x(index)},${y(point.pin - strikeStep / 2)}` }).filter(Boolean).reverse() as string[]
  const laneArea = [...lane, ...laneLower].join(' ')
  const timeTicks = [viewStart, viewStart + (viewEnd - viewStart) / 3, viewStart + (viewEnd - viewStart) * 2 / 3, viewEnd]
  const clockLabel = (seconds: number) => `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds % 3600 / 60)).padStart(2, '0')}`
  const chartX = (event: ReactPointerEvent<SVGRectElement>) => {
    if (!svgRef.current) return left
    const bounds = svgRef.current.getBoundingClientRect()
    const localX = (event.clientX - bounds.left) / bounds.width * width
    return Math.max(left, Math.min(width - right, localX))
  }
  const secondsForX = (localX: number) => viewStart + (localX - left) / plotWidth * (viewEnd - viewStart)
  const nearestIndex = (targetSeconds: number) => pointSeconds.reduce((nearest, value, index) => Math.abs(value - targetSeconds) < Math.abs(pointSeconds[nearest]! - targetSeconds) ? index : nearest, 0)
  const nearestSelectableIndex = (targetSeconds: number) => selectableSeconds.reduce((nearest, value, index) => Math.abs(value - targetSeconds) < Math.abs(selectableSeconds[nearest]! - targetSeconds) ? index : nearest, 0)
  const handlePointerDown = (event: ReactPointerEvent<SVGRectElement>) => {
    if (points.length < 2 || event.button !== 0) return
    const localX = chartX(event)
    setHoveredIndex(null)
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* Selection also works without pointer capture. */ }
    setSelectionDrag({ startX: localX, currentX: localX })
  }
  const handlePointerMove = (event: ReactPointerEvent<SVGRectElement>) => {
    const localX = chartX(event)
    if (selectionDrag) {
      setSelectionDrag((drag) => drag ? { ...drag, currentX: localX } : null)
      return
    }
    const targetSeconds = secondsForX(localX)
    if (targetSeconds > latestSeconds) { setHoveredIndex(null); return }
    const index = nearestIndex(targetSeconds)
    setHoveredIndex(index)
  }
  const handlePointerUp = (event: ReactPointerEvent<SVGRectElement>) => {
    if (!selectionDrag) return
    const latestX = chartX(event)
    const clickDistanceSeconds = Math.abs(secondsForX(latestX) - secondsForX(selectionDrag.startX))
    if (clickDistanceSeconds < 5 * 60) {
      const index = nearestSelectableIndex(secondsForX(latestX))
      if (index >= 0) {
        setHoveredIndex(index <= points.length - 1 ? index : null)
        selectPoint(index)
      }
      setSelectionDrag(null)
      return
    }
    const firstSecond = Math.min(latestSeconds, secondsForX(selectionDrag.startX))
    const secondSecond = Math.min(latestSeconds, secondsForX(latestX))
    const start = Math.round(Math.min(firstSecond, secondSecond))
    const end = Math.round(Math.max(firstSecond, secondSecond))
    if (end - start >= 5 * 60) {
      setChartRange({ start: Math.max(sessionStartSeconds, start), end: Math.min(sessionEndSeconds, end), followLatest: latestSeconds - end <= 60 })
    }
    setSelectionDrag(null)
  }
  const hovered = hoveredIndex === null ? null : points[hoveredIndex]
  let shortBuildupWindow: ShortBuildupStrike[] = []
  let shortBuildupWindowStatus: 'ready' | 'history' | 'gap' = 'history'
  if (hovered && hoveredIndex !== null) {
    const cutoff = Date.parse(hovered.at) - PIN_LANE_SHORT_BUILD_WINDOW_MS
    let baselineIndex = hoveredIndex
    while (baselineIndex > 0 && Date.parse(points[baselineIndex]!.at) > cutoff) baselineIndex -= 1
    const baseline = points[baselineIndex]
    if (baseline && Date.parse(baseline.at) <= cutoff && Date.parse(hovered.at) - Date.parse(baseline.at) <= PIN_LANE_SHORT_BUILD_MAX_BASELINE_AGE_MS) {
      const hasGap = points.slice(baselineIndex + 1, hoveredIndex + 1).some((point, offset) => {
        const previous = points[baselineIndex + offset]!
        return Date.parse(point.at) - Date.parse(previous.at) > MAX_FLOW_GAP_MS
      })
      shortBuildupWindowStatus = hasGap ? 'gap' : 'ready'
      if (!hasGap) {
        const baselineByKey = new Map(baseline.shortBuildupStrikes.map((row) => [`${row.strike}:${row.optionType}`, row.deltaCr]))
        shortBuildupWindow = hovered.shortBuildupStrikes
          .map((row) => ({ ...row, deltaCr: Math.max(0, row.deltaCr - (baselineByKey.get(`${row.strike}:${row.optionType}`) ?? 0)) }))
          .filter((row) => row.deltaCr > 0)
          .sort((a, b) => b.deltaCr - a.deltaCr)
          .slice(0, 3)
      }
    }
  }
  const tooltipX = hovered && hoveredIndex !== null ? x(hoveredIndex) / width * 100 : 0
  const tooltipY = hovered ? y(hovered.spot) / height * 100 : 0

  return <div className="pinlane-chart-wrap">
    <div className="pinlane-chart-controls"><span>{activeRange ? `${activeRange.followLatest ? 'Live zoom' : 'Selected window'} · ${clockLabel(viewStart)}–${clockLabel(viewEnd)} IST` : 'Full session · 09:15–15:40 IST'}</span><button type="button" className="secondary" onClick={() => setChartRange(null)} disabled={!chartRange}>Reset zoom</button></div>
    <div className={`pinlane-chart-canvas${selectionDrag ? ' selecting' : ''}`}><svg ref={svgRef} className="pinlane-chart" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="Spot percent from open, confirmed pin, market initiated delta, and confirmed pin strike net delta; click to select a replay time including later captures, or drag to zoom into a time range" onPointerLeave={() => { if (!selectionDrag) setHoveredIndex(null) }}>
      {[0, 1, 2, 3, 4].map((step) => {
        const value = priceMoveLimit * (1 - step / 2)
        return <g key={step}><line x1={left} x2={width - right} y1={ySpotMove(value)} y2={ySpotMove(value)} className={step === 2 ? 'pinlane-grid pinlane-open-baseline' : 'pinlane-grid'} /><text x={left - 9} y={ySpotMove(value) + 4} textAnchor="end" className="pinlane-axis-label">{value > 0 ? '+' : ''}{value.toFixed(2)}%</text></g>
      })}
      <text x={left - 9} y={top - 9} textAnchor="end" className="pinlane-axis-title">Spot · % from open</text>
      {showPinLine && pinStrikeLevels.map((strike) => <g key={`pin-level-${strike}`}>
        <line x1={left} x2={width - right} y1={y(strike)} y2={y(strike)} className={`pinlane-strike-level${strike === current.pin ? ' active' : ''}`} />
        <text x={width - right + 4} y={y(strike) + 4} textAnchor="start" className={`pinlane-strike-axis${strike === current.pin ? ' current' : ''}`}>{strike.toLocaleString('en-IN')}</text>
      </g>)}
      {(showDelta || showPinNetDelta) && deltaValues.length > 0 && <><line x1={left} x2={width - right} y1={yDelta(0)} y2={yDelta(0)} className="pinlane-delta-zero" /><text x={width - right + 39} y={top + 4} className="pinlane-delta-axis">Δ {formatCr(deltaHigh)} Cr</text><text x={width - right + 39} y={height - bottom + 2} className="pinlane-delta-axis">{formatCr(deltaLow)} Cr</text></>}
      {showDelta && initiatedDeltaHigh && <g className="pinlane-delta-extreme high"><line x1={left} x2={width - right} y1={yDelta(initiatedDeltaHigh.value)} y2={yDelta(initiatedDeltaHigh.value)} /><text x={width - right + 39} y={yDelta(initiatedDeltaHigh.value) + 3}>H {formatCr(initiatedDeltaHigh.value)}</text><title>{`Highest since-open initiated Δ in this view · ${sessionTime(points[initiatedDeltaHigh.index]!.at)} IST · ${initiatedDeltaHigh.value > 0 ? '+' : ''}${formatCr(initiatedDeltaHigh.value)} Cr`}</title></g>}
      {showDelta && initiatedDeltaLow && initiatedDeltaLow.index !== initiatedDeltaHigh?.index && <g className="pinlane-delta-extreme low"><line x1={left} x2={width - right} y1={yDelta(initiatedDeltaLow.value)} y2={yDelta(initiatedDeltaLow.value)} /><text x={width - right + 39} y={yDelta(initiatedDeltaLow.value) + 3}>L {formatCr(initiatedDeltaLow.value)}</text><title>{`Lowest since-open initiated Δ in this view · ${sessionTime(points[initiatedDeltaLow.index]!.at)} IST · ${initiatedDeltaLow.value > 0 ? '+' : ''}${formatCr(initiatedDeltaLow.value)} Cr`}</title></g>}
      {showPinLine && laneArea && <polygon points={laneArea} className="pinlane-band" />}
      {showOiWalls && current.nearbyStrikeDeltas.length > 0 && <g className="pinlane-oi-profile">
        <text x="17" y={top - 9} textAnchor="start" className="pinlane-oi-header">Δ Cr</text>
        <text x="79" y={top - 9} textAnchor="middle" className="pinlane-oi-header call">−</text><text x="138" y={top - 9} textAnchor="middle" className="pinlane-oi-header put">+</text>
        <line x1="108" x2="108" y1={top} y2={height - bottom} className="pinlane-strike-delta-zero" />
        {current.nearbyStrikeDeltas.map((row) => {
          const rowY = y(row.strike)
          const deltaWidth = row.initiatedCr === null ? 0 : Math.abs(row.initiatedCr) / maxNearbyDelta * 46
          return <g key={row.strike}>
            <text x="48" y={rowY + 3} textAnchor="end" className="pinlane-oi-strike">{row.strike.toLocaleString('en-IN')}</text>
            {row.initiatedCr !== null && row.initiatedCr < 0 && <line x1="108" x2={108 - deltaWidth} y1={rowY} y2={rowY} className="pinlane-strike-delta negative"><title>{`Strike ${row.strike.toLocaleString('en-IN')} · initiated Δ ${row.initiatedCr.toFixed(1)} Cr since open`}</title></line>}
            {row.initiatedCr !== null && row.initiatedCr > 0 && <line x1="108" x2={108 + deltaWidth} y1={rowY} y2={rowY} className="pinlane-strike-delta positive"><title>{`Strike ${row.strike.toLocaleString('en-IN')} · initiated Δ +${row.initiatedCr.toFixed(1)} Cr since open`}</title></line>}
            {row.initiatedCr === null && <text x="135" y={rowY + 3} className="pinlane-oi-unavailable">—</text>}
          </g>
        })}
      </g>}
      {showPinLine && points.slice(1).flatMap((point, offset) => {
        const index = offset + 1
        if (pointSeconds[index]! < viewStart || pointSeconds[index]! > viewEnd) return []
        const prior = points[index - 1]!
        if (point.pin === null || prior.pin === null) return []
        return [<line key={`pin-${point.at}`} x1={x(index - 1)} y1={y(prior.pin)} x2={x(index)} y2={y(point.pin)} className={`pinlane-pin-segment ${point.bias}`}><title>{`${sessionTime(point.at)} IST · pin ${point.pin.toLocaleString('en-IN')} · ${point.initiatedCr === null ? 'pin-baseline flow unavailable or below 50% coverage' : `${point.initiatedCr > 0 ? '+' : ''}${point.initiatedCr.toFixed(1)} Cr initiated since ${point.pinBaselineReason} at ${point.pinBaselineAt ? sessionTime(point.pinBaselineAt) : '—'}`} · ${point.readPct}% classified at this strike`}</title></line>]
      })}
      {showSpot && <polyline points={spotLine} className="pinlane-spot-line" />}
      {showDelta && deltaLine && <path d={deltaLine} className="pinlane-delta-line" />}
      {showPinNetDelta && pinNetDeltaLine && <path d={pinNetDeltaLine} className="pinlane-pin-net-delta-line"><title>Pin-strike initiated Δ · the accumulated flow that determines bullish/bearish pin color; valid captures are connected across unavailable samples</title></path>}
      {showPinNetDelta && points.slice(1).map((point, offset) => {
        const index = offset + 1
        const previous = points[index - 1]!
        if (pointSeconds[index]! < viewStart || pointSeconds[index]! > viewEnd || point.pin === previous.pin) return null
        return <line key={`pin-net-switch-${point.at}`} x1={x(index)} x2={x(index)} y1={top} y2={height - bottom} className="pinlane-pin-net-delta-switch"><title>{`${sessionTime(point.at)} IST · confirmed pin changed from ${previous.pin?.toLocaleString('en-IN') ?? 'unavailable'} to ${point.pin?.toLocaleString('en-IN') ?? 'unavailable'}; series now uses the new pin strike`}</title></line>
      })}
      {timeTicks.map((second, index) => {
        const tickX = left + (second - viewStart) / Math.max(1, viewEnd - viewStart) * plotWidth
        return <text key={second} x={tickX} y={height - 12} textAnchor={index === 0 ? 'start' : index === timeTicks.length - 1 ? 'end' : 'middle'} className="pinlane-axis-label">{clockLabel(second)}</text>
      })}
      {selectionDrag && <rect x={Math.min(selectionDrag.startX, selectionDrag.currentX)} y={top} width={Math.abs(selectionDrag.currentX - selectionDrag.startX)} height={plotHeight} className="pinlane-selection-band" pointerEvents="none" />}
      <rect x={left} y={top} width={plotWidth} height={plotHeight} fill="transparent" className="pinlane-hit-area" onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerUp} onPointerCancel={() => setSelectionDrag(null)} />
    </svg>
    {hovered && <div className="pinlane-tooltip" style={{ left: `${tooltipX}%`, top: `${tooltipY}%` }}><strong>{sessionTime(hovered.at)} IST</strong><span>Spot {hovered.spot.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} · {priceMovePct(hovered.spot) > 0 ? '+' : ''}{priceMovePct(hovered.spot).toFixed(2)}% from open</span>{showPinLine && <span>Confirmed pin {hovered.pin?.toLocaleString('en-IN') ?? 'unavailable'}</span>}{showPinLine && hovered.pinFlip && hoveredIndex !== null && hoveredIndex > 0 && <span>Previous pin {points[hoveredIndex - 1]?.pin?.toLocaleString('en-IN') ?? 'unavailable'} → {hovered.pin?.toLocaleString('en-IN') ?? 'unavailable'}</span>}{showDelta && hovered.marketInitiatedCr !== null && <span>Since-open initiated Δ {hovered.marketInitiatedCr > 0 ? '+' : ''}{formatCr(hovered.marketInitiatedCr)} Cr</span>}{showPinNetDelta && <><span>Pin {hovered.pin?.toLocaleString('en-IN') ?? '—'} initiated Δ since pin set {hovered.initiatedCr === null ? `unavailable · ${hovered.readPct}% classified` : `${hovered.initiatedCr > 0 ? '+' : ''}${formatCr(hovered.initiatedCr)} Cr · ${hovered.readPct}% classified`}</span>{hovered.pinNetDeltaCr !== null && <span>Current pin OI-weighted net Δ {hovered.pinNetDeltaCr > 0 ? '+' : ''}{formatCr(hovered.pinNetDeltaCr)} Cr</span>}</>}{showOiWalls && <><strong>Largest short buildup · last 5 min</strong>{shortBuildupWindowStatus === 'history' ? <span>Need 5 minutes of earlier captures</span> : shortBuildupWindowStatus === 'gap' ? <span>Capture gap in this 5-minute window</span> : shortBuildupWindow.length ? shortBuildupWindow.map((row) => <span key={`${row.strike}:${row.optionType}`}>Short {row.optionType} {row.strike.toLocaleString('en-IN')} · {formatCr(row.deltaCr)} Cr Δ exposure</span>) : <span>No classified short buildup in this window</span>}<span className="pinlane-tooltip-note">OI increased while premium fell; estimates activity, not open short inventory.</span></>}</div>}
    </div>
    <div className="pinlane-legend"><label className="pinlane-delta-toggle"><input type="checkbox" checked={showPinLine} onChange={(event) => { setShowPinLine(event.target.checked); localStorage.setItem('hedgewall:pin-break-line', event.target.checked ? 'visible' : 'hidden') }} /> Show pin line</label><label className="pinlane-delta-toggle"><input type="checkbox" checked={showSpot} onChange={(event) => { setShowSpot(event.target.checked); localStorage.setItem('hedgewall:pin-break-spot', event.target.checked ? 'visible' : 'hidden') }} /> Show spot</label><label className="pinlane-delta-toggle"><input type="checkbox" checked={showDelta} onChange={(event) => setShowDelta(event.target.checked)} /> Show since-open Δ</label><label className="pinlane-delta-toggle"><input type="checkbox" checked={showPinNetDelta} onChange={(event) => { setShowPinNetDelta(event.target.checked); localStorage.setItem('hedgewall:pin-break-net-delta', event.target.checked ? 'visible' : 'hidden') }} /> Show pin initiated Δ</label><label className="pinlane-delta-toggle pinlane-oi-toggle"><input type="checkbox" checked={showOiWalls} onChange={(event) => setShowOiWalls(event.target.checked)} /> Show nearby strike Δ</label>{showSpot && <span><i className="spot" /> Spot · % from open</span>}{showDelta && <span><i className="delta" /> Since-open initiated Δ</span>}{showPinNetDelta && <span><i className="pin-net-delta" /> Pin initiated Δ · since pin set / flip · right scale</span>}{showOiWalls && <><span><i className="strike-negative" /> Negative strike Δ</span><span><i className="strike-positive" /> Positive strike Δ</span></>}{showPinLine && <><span><i className="pin bullish" /> Pin flow · positive</span><span><i className="pin bearish" /> Pin flow · negative</span><span><i className="pin neutral" /> Pin flow · insufficient / neutral</span><span><i className="lane" /> Pin lane ± half strike step</span><span><i className="strike-level" /> Current pin ±2 strike steps</span></>}<small>The pin initiated Δ line uses the accumulated OI-and-premium-classified flow at the confirmed strike; its sign is what drives the pin-line color. The pin card and hover also show current OI × delta exposure, a separate state measure.</small></div>
  </div>
}

export function PinBreakTab({ focusRequest, onFocusRequestHandled, active = true }: { focusRequest?: { symbol: InstrumentSymbol; requestId: number } | null; onFocusRequestHandled?: (requestId: number) => void; active?: boolean }) {
  const [symbol, setSymbol] = useState<InstrumentSymbol>('NIFTY')
  const [availableExpiries, setAvailableExpiries] = useState<string[]>([])
  const [selectedExpiry, setSelectedExpiry] = useState('')
  const [transitionFilter, setTransitionFilter] = useState<'all' | 'pin-flips'>('all')
  const [snapshots, setSnapshots] = useState<RecordedQuoteSnapshot[]>([])
  const [sessions, setSessions] = useState<string[]>([])
  const [selectedSession, setSelectedSession] = useState('')
  const selectedSessionRef = useRef(selectedSession)
  selectedSessionRef.current = selectedSession
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [lastLoaded, setLastLoaded] = useState<Date | null>(null)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const snapshotsRef = useRef<RecordedQuoteSnapshot[]>([])
  const snapshotsSymbolRef = useRef<InstrumentSymbol>('NIFTY')
  const snapshotsSessionRef = useRef('')
  const snapshotsExpiryRef = useRef('')
  const requestInFlightRef = useRef(false)

  useEffect(() => {
    if (!focusRequest) return
    setSymbol(focusRequest.symbol)
    setSelectedIndex(null)
    onFocusRequestHandled?.(focusRequest.requestId)
  }, [focusRequest, onFocusRequestHandled])


  useEffect(() => {
    let disposed = false
    let retryTimer: number | undefined
    const load = async () => {
      if (disposed || document.visibilityState !== 'visible') return
      if (requestInFlightRef.current) {
        if (retryTimer === undefined) retryTimer = window.setTimeout(() => { retryTimer = undefined; void load() }, 1000)
        return
      }
      requestInFlightRef.current = true
      setLoading(true)
      try {
        const expiriesResponse = await fetch(`/api/positioning/expiries?symbol=${symbol}`, { cache: 'no-store' })
        const expiriesBody = await expiriesResponse.json() as { expiries?: string[] }
        const expiries = expiriesBody.expiries ?? []
        if (disposed) return
        setAvailableExpiries(expiries)
        const storedExpiry = localStorage.getItem(`hedgewall:expiry:${symbol}`) ?? ''
        const expiry = expiries.includes(selectedExpiry) ? selectedExpiry : expiries.includes(storedExpiry) ? storedExpiry : expiries[0] ?? ''
        if (expiry !== selectedExpiry) setSelectedExpiry(expiry)
        const sessionsQuery = new URLSearchParams({ symbol })
        if (expiry) sessionsQuery.set('expiry', expiry)
        const sessionsResponse = await fetch(`/api/positioning/sessions?${sessionsQuery}`, { cache: 'no-store' })
        if (!sessionsResponse.ok) throw new Error('Could not load available instrument sessions.')
        const sessionsBody = await sessionsResponse.json() as { sessions?: string[] }
        const available = (sessionsBody.sessions ?? []).slice().sort()
        if (disposed) return
        setSessions(available)
        const requested = selectedSessionRef.current
        const session = requested && available.includes(requested) ? requested : available.at(-1) ?? ''
        if (session !== requested) setSelectedSession(session)
        if (!session) {
          snapshotsRef.current = []
          snapshotsSessionRef.current = ''
          snapshotsExpiryRef.current = ''
          snapshotsSymbolRef.current = symbol
          setSnapshots([])
          setError(`No ${INSTRUMENT_LABELS[symbol]} captures are stored yet.`)
          setLastLoaded(new Date())
          return
        }
        const previous = snapshotsSymbolRef.current === symbol && snapshotsSessionRef.current === session && snapshotsExpiryRef.current === expiry ? snapshotsRef.current : []
        const latestAt = previous.at(-1)?.at
        const query = new URLSearchParams({ symbol, session })
        if (expiry) query.set('expiry', expiry)
        if (latestAt) query.set('since', latestAt)
        const response = await fetch(`/api/positioning/snapshots?${query}`, { cache: 'no-store' })
        if (!response.ok) throw new Error('Could not load saved instrument snapshots.')
        const body = await response.json() as { snapshots?: RecordedQuoteSnapshot[] }
        if (disposed) return
        const incoming = (body.snapshots ?? []).filter((row) => row.symbol === symbol || (!row.symbol && symbol === 'NIFTY'))
          .filter((row) => Number.isFinite(Date.parse(row.at)) && Number.isFinite(row.spot) && Array.isArray(row.legs))
          .sort((a, b) => a.at.localeCompare(b.at))
        const mergedByTime = new Map(previous.map((row) => [row.at, row]))
        for (const row of incoming) mergedByTime.set(row.at, row)
        const merged = [...mergedByTime.values()].sort((a, b) => a.at.localeCompare(b.at))
        const rows = merged.filter((row) => sessionDate(row.at) === session)
        snapshotsRef.current = rows
        snapshotsSymbolRef.current = symbol
        snapshotsSessionRef.current = session
        snapshotsExpiryRef.current = expiry
        setSnapshots(rows)
        setError(rows.length ? '' : `No ${INSTRUMENT_LABELS[symbol]} captures are stored yet.`)
        setLastLoaded(new Date())
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : 'Could not load saved instrument snapshots.')
      } finally {
        requestInFlightRef.current = false
        if (!disposed) setLoading(false)
      }
    }
    void load()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, 30_000)
    document.addEventListener('visibilitychange', load)
    return () => { disposed = true; window.clearInterval(timer); if (retryTimer !== undefined) window.clearTimeout(retryTimer); document.removeEventListener('visibilitychange', load) }
  }, [symbol, selectedExpiry, refreshNonce])

  const sessionSnapshots = useMemo(() => snapshots.filter((row) => sessionDate(row.at) === selectedSession), [snapshots, selectedSession])
  const trueOpeningIndex = sessionSnapshots.findIndex((row) => sessionTime(row.at) >= '09:15' && sessionTime(row.at) <= '09:20')
  const openingIndex = trueOpeningIndex >= 0 ? trueOpeningIndex : sessionSnapshots.length ? 0 : -1
  const sinceOpenFlowSeries = useMemo(() => buildSinceOpenFlowSeries(sessionSnapshots, openingIndex), [sessionSnapshots, openingIndex])
  const hasTrueOpeningCapture = trueOpeningIndex >= 0
  const activeIndex = Math.min(selectedIndex ?? sessionSnapshots.length - 1, sessionSnapshots.length - 1)
  const stepReplay = (direction: -1 | 1) => {
    if (sessionSnapshots.length < 2 || activeIndex < 0) return
    const currentAt = Date.parse(sessionSnapshots[activeIndex]!.at)
    if (!Number.isFinite(currentAt)) return
    const targetAt = currentAt + direction * 30_000
    const firstAllowed = direction > 0 ? activeIndex + 1 : 0
    const lastAllowed = direction < 0 ? activeIndex - 1 : sessionSnapshots.length - 1
    let low = firstAllowed
    let high = lastAllowed
    let insertion = lastAllowed + 1
    while (low <= high) {
      const middle = (low + high) >>> 1
      if (Date.parse(sessionSnapshots[middle]!.at) >= targetAt) { insertion = middle; high = middle - 1 }
      else low = middle + 1
    }
    const candidates = [insertion, insertion - 1].filter((index) => index >= firstAllowed && index <= lastAllowed)
    const nextIndex = candidates.reduce((best, index) =>
      Math.abs(Date.parse(sessionSnapshots[index]!.at) - targetAt) < Math.abs(Date.parse(sessionSnapshots[best]!.at) - targetAt) ? index : best,
    candidates[0] ?? -1)
    if (nextIndex >= 0) setSelectedIndex(nextIndex)
  }
  useEffect(() => {
    if (!active || sessionSnapshots.length < 2) return
    const handleReplayShortcut = (event: KeyboardEvent) => {
      const target = event.target
      if (!event.shiftKey || event.altKey || event.ctrlKey || event.metaKey
        || (target instanceof HTMLElement && (target.isContentEditable
          || /^(TEXTAREA|SELECT)$/.test(target.tagName)
          || (target.tagName === 'INPUT' && !['range', 'checkbox', 'radio'].includes((target as HTMLInputElement).type))))) return
      const direction = event.key === 'ArrowLeft' || event.code === 'ArrowLeft' ? -1
        : event.key === 'ArrowRight' || event.code === 'ArrowRight' ? 1 : 0
      if (!direction || (direction < 0 ? activeIndex <= 0 : activeIndex >= sessionSnapshots.length - 1)) return
      event.preventDefault()
      event.stopPropagation()
      stepReplay(direction)
    }
    document.addEventListener('keydown', handleReplayShortcut, true)
    return () => document.removeEventListener('keydown', handleReplayShortcut, true)
  }, [active, activeIndex, sessionSnapshots])
  const current = sessionSnapshots[activeIndex] ?? null
  const visibleHistory = useMemo(() => sessionSnapshots.slice(0, Math.max(0, activeIndex) + 1), [sessionSnapshots, activeIndex])
  // This pass is causal at each point; precomputing it once per session keeps
  // manual replay scrubbing responsive without letting later captures affect earlier states.
  const fullPinHistory = useMemo(() => buildConfirmedPinHistory(sessionSnapshots, sinceOpenFlowSeries), [sessionSnapshots, sinceOpenFlowSeries])
  const fullPinStateHistory = useMemo(() => derivePinStatusHistory(sessionSnapshots, fullPinHistory), [sessionSnapshots, fullPinHistory])
  const pinHistory = useMemo(() => fullPinStateHistory.slice(0, Math.max(0, activeIndex) + 1), [fullPinStateHistory, activeIndex])
  const currentPinPoint = pinHistory.at(-1) ?? null
  const currentConcentrations = current ? gammaConcentrations(current) : []
  const pressureBaseline = openingIndex >= 0 ? sessionSnapshots[openingIndex] ?? null : null
  const currentPressureRows = current ? pinPressureRows(current, pressureBaseline) : []
  const currentPinStrike = currentPinPoint?.pin ?? null
  const currentPin = currentPinStrike === null ? null : currentConcentrations.find((row) => row.strike === currentPinStrike) ?? null
  const pinNetDeltaCr = current && currentPinStrike !== null
    ? buildPositioningSnapshot(current.legs, current.spot).strikes.find((row) => row.strike === currentPinStrike)?.stateDeltaCr ?? null
    : null
  const currentSinceOpen = sinceOpenFlowSeries[activeIndex] ?? null
  const competingStrike = currentPinPoint?.rawPin !== currentPinStrike
    ? currentPinPoint?.rawPin ?? null
    : currentPinPoint?.contested ? currentConcentrations[1]?.strike ?? null : null
  const strikeValues = current ? [...new Set(current.legs.map((leg) => leg.strike))].sort((a, b) => a - b) : []
  const atmStrike = currentPinPoint?.atm ?? null
  const strikeGaps = strikeValues.slice(1).map((strike, index) => strike - strikeValues[index]!)
  const strikeStep = strikeGaps.length ? Math.min(...strikeGaps) : 50
  const state = currentPinPoint?.state ?? 'NO GAMMA DATA'
  const stateExplanation = currentPinPoint?.stateExplanation ?? 'The selected capture has no usable provider gamma values.'
  const spotGap = currentPinStrike !== null && current ? current.spot - currentPinStrike : null
  const strikeFlowFor = (strike: number | null) => {
    if (strike === null) return null
    return currentPinPoint?.strikeFlows.find((reading) => reading.strike === strike) ?? null
  }
  const confirmedStrikeFlow = strikeFlowFor(currentPinStrike)
  const atmStrikeFlow = strikeFlowFor(atmStrike)
  const competingStrikeFlow = strikeFlowFor(competingStrike)
  const flowTilt = (reading: NonNullable<typeof confirmedStrikeFlow>) => reading.readPct < 50
    ? 'Low classified coverage · bias muted'
    : reading.initiatedCr > 0 ? 'Bullish-leaning' : reading.initiatedCr < 0 ? 'Bearish-leaning' : 'Balanced'
  const flowColorClass = (reading: NonNullable<typeof confirmedStrikeFlow> | null) => !reading || reading.readPct < 50
    ? ''
    : reading.initiatedCr > 0 ? 'positive' : reading.initiatedCr < 0 ? 'negative' : ''
  const openingLabel = hasTrueOpeningCapture ? 'open' : 'first saved capture · opening capture unavailable'
  const formatTime = (at: string) => `${sessionTime(at)} IST`
  const pinFlowBaselineLabel = currentPinPoint?.pinBaselineAt
    ? `since ${currentPinPoint.pinBaselineReason ?? 'pin set'} at ${formatTime(currentPinPoint.pinBaselineAt)}`
    : 'pin-flow baseline unavailable'
  const fullTransitions = useMemo(() => fullPinStateHistory.flatMap<PinTransition>((point, index) => {
    const previous = fullPinStateHistory[index - 1]
    if (!previous) return [{ index, at: point.at, state: point.state, label: `Session start · ${point.state}`, pin: point.pin, kind: 'session-start' as const }]
    const events: Array<{ index: number; at: string; state: PinState; label: string; pin: number | null; kind: 'state' | 'pin-flip' }> = []
    if (point.state !== previous.state) events.push({ index, at: point.at, state: point.state, label: `${previous.state} → ${point.state}`, pin: point.pin, kind: 'state' })
    if (point.pinFlip) events.push({ index, at: point.at, state: point.state, label: `Pin flip · ${previous.pin?.toLocaleString('en-IN') ?? '—'} → ${point.pin?.toLocaleString('en-IN') ?? '—'}`, pin: point.pin, kind: 'pin-flip' })
    return events
  }), [fullPinStateHistory])
  const transitions = fullTransitions.filter((event) => event.index <= activeIndex)
  const stateTransitionCount = transitions.filter((event) => event.kind === 'state').length
  const pinFlipCount = transitions.filter((event) => event.kind === 'pin-flip').length
  const displayedTransitions = (transitionFilter === 'all' ? transitions : transitions.filter((event) => event.kind === 'pin-flip')).slice().reverse()
  const fullSessionPinLog = useMemo(() => {
    const buckets = new Map<number, { index: number; point: PinPoint }>()
    const sessionStart = 9 * 60 + 15
    for (let index = 0; index < fullPinStateHistory.length; index += 1) {
      const point = fullPinStateHistory[index]!
      const minute = sessionSeconds(point.at) / 60
      const bucket = Math.floor((minute - sessionStart) / 15)
      buckets.set(bucket, { index, point })
    }
    return [...buckets.values()].sort((a, b) => b.point.at.localeCompare(a.point.at))
  }, [fullPinStateHistory])
  const sessionPinLog = fullSessionPinLog.filter(({ index }) => index <= activeIndex)
  const pressureForPoint = (index: number, strike: number | null) => {
    if (strike === null) return null
    const rows = gammaConcentrations(sessionSnapshots[index] ?? current!)
    const leader = rows[0]?.weight ?? 0
    const pinWeight = rows.find((row) => row.strike === strike)?.weight
    return leader > 0 && pinWeight !== undefined ? pinWeight / leader * 100 : null
  }
  const pinHeldFor = (index: number) => {
    const point = pinHistory[index]
    if (!point || point.pin === null) return '—'
    let start = index
    while (start > 0 && pinHistory[start - 1]?.pin === point.pin) start -= 1
    const minutes = Math.max(0, Math.round((Date.parse(point.at) - Date.parse(pinHistory[start]!.at)) / 60_000))
    return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`
  }
  return <main className="pinbreak-page">
    <header className="pinbreak-header"><div><div className="eyebrow">INDEX + STOCK OPTIONS · RESEARCH VIEW</div><h1>Pin / Break</h1><p>Follow spot against the changing pin lane, then inspect whether the lane is holding or breaking.</p></div><div className="pinbreak-refresh"><span>{loading ? 'Refreshing…' : lastLoaded ? `Updated ${lastLoaded.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : 'Waiting for data'}</span><button type="button" className="secondary" onClick={() => setRefreshNonce((value) => value + 1)} disabled={loading}>Refresh</button></div></header>
    <section className="pinbreak-controls card">
      <div className="instrument-universe-toggle" role="group" aria-label="Instrument group">
        <button type="button" className={isIndexSymbol(symbol) ? 'active' : ''} aria-pressed={isIndexSymbol(symbol)} onClick={() => { if (!isIndexSymbol(symbol)) setSymbol('NIFTY'); setSelectedIndex(null) }}>Indices</button>
        <button type="button" className={!isIndexSymbol(symbol) ? 'active' : ''} aria-pressed={!isIndexSymbol(symbol)} onClick={() => { if (isIndexSymbol(symbol)) setSymbol('RELIANCE'); setSelectedIndex(null) }}>Stocks</button>
      </div>
      <div className="pinbreak-index-select" role="group" aria-label={isIndexSymbol(symbol) ? 'Index symbol' : 'Stock symbol'}>
        {(isIndexSymbol(symbol) ? INDEX_SYMBOLS : STOCK_SYMBOLS).map((item) => <button key={item} type="button" className={symbol === item ? 'active' : ''} aria-pressed={symbol === item} onClick={() => { setSymbol(item); setSelectedIndex(null) }}>{INSTRUMENT_LABELS[item]}</button>)}
      </div>
      {availableExpiries.length > 1 && ['NIFTY', 'SENSEX'].includes(symbol) && <label>Expiry<select aria-label="Pin / Break expiry" value={selectedExpiry} onChange={(event) => { setSelectedExpiry(event.target.value); localStorage.setItem(`hedgewall:expiry:${symbol}`, event.target.value); setSelectedIndex(null); setSelectedSession('') }}>{availableExpiries.map((expiry) => <option key={expiry} value={expiry}>{expiry}</option>)}</select></label>}
      <label>Session<select aria-label="Pin / Break session" value={selectedSession} onChange={(event) => { setSelectedSession(event.target.value); setSelectedIndex(null); setRefreshNonce((value) => value + 1) }} disabled={!sessions.length}>{sessions.map((day) => <option key={day} value={day}>{timeLabel(day)}</option>)}</select></label>
      {current && <><label className="pinbreak-time">Replay time<input aria-label="Pin / Break replay time" type="range" min="0" max={Math.max(0, sessionSnapshots.length - 1)} value={Math.max(0, activeIndex)} onChange={(event) => setSelectedIndex(Number(event.target.value))} /><span>{formatTime(current.at)}</span></label><button type="button" className="secondary" onClick={() => setSelectedIndex(null)}>Latest</button><small className="pinbreak-replay-shortcut">Shift + ← / → · step 30 sec</small></>}
    </section>
    {error && <section className="pinbreak-empty card" role="status"><strong>{error}</strong><p>Option-chain captures are recorded by the existing positioning recorder during market hours. The tab does not start an additional broker polling process.</p></section>}
    {current && <>
      <section className="pinbreak-disclaimer"><strong>Estimated pin lane · not dealer positioning</strong><span>Each capture’s pin is the strike with the highest OI × provider gamma. Pin-strike flow resets when a pin flip is confirmed; OI does not show who is long or short.</span></section>
      <section className="pinlane-summary">
        <article className="card"><small>Pin status</small><strong className={`pinlane-status ${state.toLowerCase().replaceAll(' / ', '-').replaceAll(' ', '-')}`}>{state}</strong><span>{stateExplanation}</span></article>
        <article className="card"><small>Confirmed pin</small><strong>{currentPinStrike !== null ? currentPinStrike.toLocaleString('en-IN') : 'Unavailable'}</strong><span>{currentPin ? `${(currentPin.weight / Math.max(1, currentConcentrations.reduce((sum, row) => sum + row.weight, 0)) * 100).toFixed(1)}% of captured gross gamma weight at this strike` : 'The confirmed strike is not in the captured chain'}{currentPinPoint?.pendingCaptures ? ` · challenger ${currentPinPoint.pendingCaptures}/${PIN_SWITCH_CONFIRMATIONS}` : ''}</span></article>
        <article className="card"><small>Pin strike · OI-weighted net Δ</small><strong className={pinNetDeltaCr !== null && pinNetDeltaCr > 0 ? 'positive' : pinNetDeltaCr !== null && pinNetDeltaCr < 0 ? 'negative' : ''}>{pinNetDeltaCr === null ? 'Unavailable' : `${pinNetDeltaCr > 0 ? '+' : ''}${formatCr(pinNetDeltaCr)} Cr`}</strong><span>Current OI × delta at the confirmed pin · counts all contracts as bought; not dealer positioning</span></article>
        <article className="card"><small>Spot vs pin</small><strong className={spotGap !== null && spotGap >= 0 ? 'positive' : 'negative'}>{spotGap === null ? '—' : `${spotGap > 0 ? '+' : ''}${spotGap.toLocaleString('en-IN', { maximumFractionDigits: 1 })} pts`}</strong><span>{currentPin ? `${current.spot.toLocaleString('en-IN', { maximumFractionDigits: 1 })} spot · ${spotGap! >= 0 ? 'above' : 'below'} pin` : 'Current spot compared with pin'}</span></article>
        <article className="card"><small>Since-open initiated Δ</small><strong className={currentSinceOpen ? currentSinceOpen.initiatedCr > 0 ? 'positive' : currentSinceOpen.initiatedCr < 0 ? 'negative' : '' : ''}>{currentSinceOpen ? `${currentSinceOpen.initiatedCr > 0 ? '+' : ''}${formatCr(currentSinceOpen.initiatedCr)} Cr` : 'Unavailable'}</strong><span>{currentSinceOpen ? `${currentSinceOpen.readPct}% classified · baseline ${openingLabel}` : 'No since-open baseline at this replay time'}</span></article>
      </section>
      <section className="card pinlane-card pin-pressure-card"><div className="section-head"><div><h2>Pin pressure · top five strikes</h2><p>Gamma-weighted OI ranking at {formatTime(current.at)} · pressure is relative to the leading strike</p></div><span className="count">{currentPressureRows.length} candidates</span></div>
        {currentPressureRows.length ? <div className="pin-pressure-table-wrap"><table className="pin-pressure-table"><thead><tr><th>Rank</th><th>Strike</th><th>Pressure · % of #1</th><th>Gamma share</th><th>ΔOI since open</th><th>CE Δ</th><th>PE Δ</th><th>Net Δ</th><th>OI held</th></tr></thead><tbody>{currentPressureRows.map((row) => <tr key={row.strike} className={row.strike === currentPinStrike ? 'confirmed' : ''}>
          <td><span className={`pin-pressure-rank rank-${row.rank}`}>#{row.rank}</span></td><td className="pin-pressure-strike">{row.strike.toLocaleString('en-IN')}{row.strike === currentPinStrike && <span className="pin-pressure-confirmed"> · confirmed</span>}</td>
          <td><div className="pin-pressure-bar-cell"><div className="pin-pressure-track"><i style={{ width: `${Math.min(100, row.pressurePct)}%` }} /></div><b>{row.pressurePct.toFixed(0)}%</b></div></td>
          <td>{row.gammaSharePct.toFixed(1)}%</td><td className={row.oiChange === null ? '' : row.oiChange > 0 ? 'positive' : row.oiChange < 0 ? 'negative' : ''}>{row.oiChange === null ? '—' : `${row.oiChange > 0 ? '+' : ''}${(row.oiChange / 1e6).toFixed(2)}m`}</td>
          <td className={row.callDeltaCr === null ? '' : 'positive'}>{row.callDeltaCr === null ? '—' : `+${formatCr(row.callDeltaCr)} Cr`}</td><td className={row.putDeltaCr === null ? '' : 'negative'}>{row.putDeltaCr === null ? '—' : `${formatCr(row.putDeltaCr)} Cr`}</td><td className={row.netDeltaCr === null ? '' : row.netDeltaCr > 0 ? 'positive' : row.netDeltaCr < 0 ? 'negative' : ''}>{row.netDeltaCr === null ? '—' : `${row.netDeltaCr > 0 ? '+' : ''}${formatCr(row.netDeltaCr)} Cr`}</td><td>{(row.oi / 1e6).toFixed(2)}m</td>
        </tr>)}</tbody></table></div> : <p className="context-empty">No usable gamma values in this capture.</p>}
        <p className="pin-pressure-note">Pressure = strike gamma × OI relative to the top strike. ΔOI compares with the opening capture. Net Δ treats all contracts as bought; these are descriptive estimates, not dealer positioning or expiry predictions.</p>
      </section>
      <section className="card pinlane-strike-flow"><div className="section-head"><div><h2>Initiated Δ since pin set / flip</h2><p>Accumulated capture-to-capture flow at the pin and ATM · contextual direction estimate, not a forecast</p></div><span className="count">{pinFlowBaselineLabel}</span></div>
        {currentSinceOpen ? <div className="pinlane-flow-grid">
          <article><small>Confirmed pin · {currentPinStrike?.toLocaleString('en-IN') ?? 'unavailable'}</small><strong className={flowColorClass(confirmedStrikeFlow)}>{confirmedStrikeFlow && confirmedStrikeFlow.readPct > 0 ? `${confirmedStrikeFlow.initiatedCr > 0 ? '+' : ''}${formatCr(confirmedStrikeFlow.initiatedCr)} Cr` : '—'}</strong><span>{confirmedStrikeFlow && confirmedStrikeFlow.readPct > 0 ? `${flowTilt(confirmedStrikeFlow)} · ${confirmedStrikeFlow.readPct}% classified at this strike · ${pinFlowBaselineLabel}` : 'No classifiable strike-level flow since pin baseline'}</span></article>
          {atmStrike !== null && atmStrike !== currentPinStrike && <article><small>ATM · {atmStrike.toLocaleString('en-IN')} · nearest strike to spot</small><strong className={flowColorClass(atmStrikeFlow)}>{atmStrikeFlow && atmStrikeFlow.readPct > 0 ? `${atmStrikeFlow.initiatedCr > 0 ? '+' : ''}${formatCr(atmStrikeFlow.initiatedCr)} Cr` : '—'}</strong><span>{atmStrikeFlow && atmStrikeFlow.readPct > 0 ? `${flowTilt(atmStrikeFlow)} · ${atmStrikeFlow.readPct}% classified at this strike · ${pinFlowBaselineLabel}` : 'No classifiable strike-level flow since pin baseline'}</span></article>}
          {atmStrike !== null && atmStrike === currentPinStrike && <article><small>ATM · {atmStrike.toLocaleString('en-IN')} · same as confirmed pin</small><strong className={flowColorClass(atmStrikeFlow)}>{atmStrikeFlow && atmStrikeFlow.readPct > 0 ? `${atmStrikeFlow.initiatedCr > 0 ? '+' : ''}${formatCr(atmStrikeFlow.initiatedCr)} Cr` : '—'}</strong><span>{atmStrikeFlow && atmStrikeFlow.readPct > 0 ? `${flowTilt(atmStrikeFlow)} · ${atmStrikeFlow.readPct}% classified at this strike · ${pinFlowBaselineLabel}` : 'No classifiable strike-level flow since pin baseline'}</span></article>}
          {competingStrike !== null && competingStrike !== atmStrike && competingStrike !== currentPinStrike && <article><small>{currentPinPoint?.rawPin !== currentPinStrike ? 'Contesting strike' : 'Close competitor'} · {competingStrike.toLocaleString('en-IN')}</small><strong className={flowColorClass(competingStrikeFlow)}>{competingStrikeFlow && competingStrikeFlow.readPct > 0 ? `${competingStrikeFlow.initiatedCr > 0 ? '+' : ''}${formatCr(competingStrikeFlow.initiatedCr)} Cr` : '—'}</strong><span>{competingStrikeFlow && competingStrikeFlow.readPct > 0 ? `${flowTilt(competingStrikeFlow)} · ${competingStrikeFlow.readPct}% classified at this strike · ${pinFlowBaselineLabel}` : 'No classifiable strike-level flow since pin baseline'}</span></article>}
        </div> : <p className="context-empty">Strike-level initiated Δ is unavailable before the selected session baseline.</p>}
      </section>
      <section className="card pinlane-card"><div className="section-head"><div><h2>Spot in the pin lane</h2><p>{INSTRUMENT_LABELS[symbol]} · {current.expiry ?? 'expiry unavailable'} · through {formatTime(current.at)}</p></div><span className="count">{visibleHistory.length} captures</span></div>
        {pinHistory.some((point) => point.pin !== null) ? <PinLaneChart points={pinHistory} selectablePoints={fullPinStateHistory} strikeStep={strikeStep} selectPoint={(index) => setSelectedIndex(index)} /> : <p className="context-empty">No provider gamma values are available for this session, so the pin lane cannot be estimated.</p>}
        <div className="pinlane-definition"><strong>{state}</strong><span>{stateExplanation}</span></div>
        <details className="pinlane-method"><summary>How this view defines the states</summary><ul><li><b>Pin smoothing:</b> retain the confirmed strike until a challenger leads it by at least {PIN_SWITCH_MARGIN_PCT}% for {PIN_SWITCH_CONFIRMATIONS} consecutive captures.</li><li><b>Pin-flow baseline:</b> reset when the initial pin is set or a pin flip is confirmed; accumulate strike-level initiated flow from that capture. Gaps over two minutes are skipped.</li><li><b>Weak / contested:</b> the top-two raw strikes are less than {PIN_SWITCH_MARGIN_PCT}% apart, or a challenger is still waiting for confirmation.</li><li><b>Stable:</b> the confirmed strike appears in at least 80% of recent captures.</li><li><b>Locked:</b> stable for at least five minutes, with spot staying within half the captured strike spacing of that strike.</li><li><b>Breaking:</b> spot was inside the confirmed lane at the five-minute baseline and is now outside it.</li><li><b>Shifting:</b> none of the above; it is not a directional forecast.</li></ul><p>Historical pins are recalculated from each saved snapshot. During replay, only captures up to the selected time are used.</p></details>
      </section>
      <section className="card pinlane-transitions pin-session-log"><div className="section-head"><div><h2>Pin session log</h2><p>One reading per 15-minute interval · newest first · select a time to replay</p></div><span className="count">{sessionPinLog.length} readings</span></div>
        {sessionPinLog.length ? <div className="pin-session-log-wrap"><table className="pin-session-log-table"><thead><tr><th>IST</th><th>Pin</th><th>Move</th><th>State</th><th>Pressure</th><th>Spot</th><th>Pin − spot</th><th>Held</th></tr></thead><tbody>{sessionPinLog.map(({ index, point }, rowIndex) => {
          const previous = sessionPinLog[rowIndex + 1]?.point
          const move = point.pin !== null && previous?.pin !== null && previous?.pin !== undefined && point.pin !== previous.pin ? `${point.pin > previous.pin ? '↑' : '↓'} from ${previous.pin.toLocaleString('en-IN')}` : '·'
          const distance = point.pin === null ? null : point.pin - point.spot
          const pressurePct = pressureForPoint(index, point.pin)
          return <tr key={point.at}><td><button type="button" className="pin-log-time" onClick={() => setSelectedIndex(index)}>{sessionTime(point.at)}</button></td><td className="pin-pressure-strike">{point.pin?.toLocaleString('en-IN') ?? '—'}{point.rawPin === point.pin ? <small> #1</small> : ''}</td><td>{move}</td><td><span className={`pin-log-state ${point.state.toLowerCase().replaceAll(' / ', '-').replaceAll(' ', '-')}`}>{point.state}</span></td><td>{pressurePct === null ? '—' : `${pressurePct.toFixed(0)}%`}</td><td>{point.spot.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</td><td className={distance !== null && distance >= 0 ? 'positive' : 'negative'}>{distance === null ? '—' : `${distance > 0 ? '+' : ''}${distance.toFixed(0)}`}</td><td>{pinHeldFor(index)}</td></tr>
        })}</tbody></table></div> : <p className="context-empty">No readings in this session yet.</p>}
      </section>
      <section className="card pinlane-transitions"><div className="section-head"><div><h2>Pin-state transitions</h2><p>{stateTransitionCount} state changes · {pinFlipCount} confirmed pin flips · through {formatTime(current.at)} · click an event to replay</p></div><span className={`pinlane-status ${state.toLowerCase().replaceAll(' / ', '-').replaceAll(' ', '-')}`}>{state}</span></div>
        <div className="pinlane-transition-filters" role="group" aria-label="Transition history filter"><button type="button" className={transitionFilter === 'all' ? 'active' : ''} aria-pressed={transitionFilter === 'all'} onClick={() => setTransitionFilter('all')}>All states ({transitions.length})</button><button type="button" className={transitionFilter === 'pin-flips' ? 'active' : ''} aria-pressed={transitionFilter === 'pin-flips'} onClick={() => setTransitionFilter('pin-flips')}>Pin flips only ({pinFlipCount})</button></div>
        {displayedTransitions.length ? <ol className="pinlane-transition-list">{displayedTransitions.map((event) => <li key={`${event.index}-${event.kind}-${event.label}`}><button type="button" onClick={() => setSelectedIndex(event.index)} aria-label={`Replay ${event.label} at ${formatTime(event.at)}`}><time>{formatTime(event.at)}</time><strong className={`pinlane-transition-state ${event.kind} ${event.state.toLowerCase().replaceAll(' / ', '-').replaceAll(' ', '-')}`}>{event.label}</strong><span>{event.pin === null ? 'Pin unavailable' : `Pin ${event.pin.toLocaleString('en-IN')}`}</span></button></li>)}</ol> : <p className="context-empty">No matching events in the captured part of this session.</p>}
      </section>
    </>}
  </main>
}

export function NearbyOIWallTab({ active = true, onNotification, focusRequest, onFocusRequestHandled }: { active?: boolean; onNotification?: (notification: NewAppNotification) => void; focusRequest?: { symbol: InstrumentSymbol; requestId: number } | null; onFocusRequestHandled?: (requestId: number) => void }) {
  const [initialUrlState] = useState(initialOiWallUrlState)
  const [barMetric, setBarMetric] = useState<OIWallBarMetric>(initialUrlState.metric)
  const [selectedSymbols, setSelectedSymbols] = useState<InstrumentSymbol[]>([initialUrlState.symbol])
  const [instrumentMenuOpen, setInstrumentMenuOpen] = useState(false)
  const [instrumentQuery, setInstrumentQuery] = useState('')
  const instrumentPickerRef = useRef<HTMLDivElement>(null)
  const [priceMode, setPriceMode] = useState<'spot' | 'futures'>('spot')
  const [chartClickTarget, setChartClickTarget] = useState<'start' | 'end'>('end')
  const [ignoreOpeningFiveMinutes, setIgnoreOpeningFiveMinutes] = useState(() => localStorage.getItem('hedgewall:oi-wall-ignore-opening-five') !== 'false')
  const [oiCompareStartOverride, setOiCompareStartOverride] = useState<string | null>(null)
  const [expandedSymbol, setExpandedSymbol] = useState<InstrumentSymbol | null>(initialUrlState.symbol)
  const [snapshotsBySymbol, setSnapshotsBySymbol] = useState<Partial<Record<InstrumentSymbol, RecordedQuoteSnapshot[]>>>({})
  const [oiHistoryBySymbol, setOiHistoryBySymbol] = useState<Partial<Record<InstrumentSymbol, { session: string; expiry: string; ignoreOpeningFive: boolean; revision: number; history: OIWallPoint[]; flow: Array<{ initiatedCr: number; readPct: number } | null> }>>>({})
  const [sessionsBySymbol, setSessionsBySymbol] = useState<Partial<Record<InstrumentSymbol, string[]>>>({})
  const [expiriesBySymbol, setExpiriesBySymbol] = useState<Partial<Record<InstrumentSymbol, string[]>>>({})
  const [selectedExpiryBySymbol, setSelectedExpiryBySymbol] = useState<Partial<Record<InstrumentSymbol, string>>>({})
  const [selectedSession, setSelectedSession] = useState(initialUrlState.session)
  const [replayAt, setReplayAt] = useState<string | null>(initialUrlState.at)
  const [chartRange, setChartRange] = useState<{ start: number; end: number } | null>(null)
  const [loading, setLoading] = useState(false)
  const [errors, setErrors] = useState<Partial<Record<InstrumentSymbol, string>>>({})
  const [lastLoaded, setLastLoaded] = useState<Date | null>(null)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const manualSymbolRef = useRef(false)
  const sessionsRef = useRef<Partial<Record<InstrumentSymbol, string[]>>>({})
  const sessionErrorsRef = useRef<Partial<Record<InstrumentSymbol, string>>>({})
  const snapshotCacheRef = useRef<Partial<Record<InstrumentSymbol, { session: string; expiry: string; rows: RecordedQuoteSnapshot[] }>>>({})
  const oiHistoryCacheRef = useRef(oiHistoryBySymbol)
  oiHistoryCacheRef.current = oiHistoryBySymbol
  const selectedSessionRef = useRef(selectedSession)
  selectedSessionRef.current = selectedSession
  const selectedSymbolsKey = selectedSymbols.join(',')
  const sessionAvailabilityKey = selectedSymbols.map((symbol) => (sessionsBySymbol[symbol] ?? []).join(',')).join('|')

  useEffect(() => {
    if (!active) return
    const url = new URL(window.location.href)
    url.searchParams.set('tab', 'oiwalls')
    url.searchParams.set('symbol', selectedSymbols[0] ?? 'NIFTY')
    if (selectedSession) url.searchParams.set('session', selectedSession)
    else url.searchParams.delete('session')
    if (replayAt) url.searchParams.set('at', replayAt)
    else url.searchParams.delete('at')
    url.searchParams.set('metric', barMetric)
    window.history.replaceState(null, '', url)
  }, [active, selectedSymbolsKey, selectedSession, replayAt, barMetric])

  useEffect(() => {
    const onPopState = () => {
      const query = new URLSearchParams(window.location.search)
      if (query.get('tab') !== 'oiwalls') return
      const requested = initialOiWallUrlState()
      manualSymbolRef.current = true
      setSelectedSymbols([requested.symbol])
      setExpandedSymbol(requested.symbol)
      setBarMetric(requested.metric)
      setSelectedSession(requested.session)
      setReplayAt(requested.at)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    localStorage.setItem('hedgewall:oi-wall-ignore-opening-five', String(ignoreOpeningFiveMinutes))
  }, [ignoreOpeningFiveMinutes])


  useEffect(() => {
    if (!instrumentMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (!instrumentPickerRef.current?.contains(event.target as Node)) setInstrumentMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setInstrumentMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [instrumentMenuOpen])

  useEffect(() => {
    if (!focusRequest) return
    manualSymbolRef.current = true
    setSelectedSymbols([focusRequest.symbol])
    setExpandedSymbol(focusRequest.symbol)
    setReplayAt(null)
    setOiCompareStartOverride(null)
    setChartRange(null)
    onFocusRequestHandled?.(focusRequest.requestId)
  }, [focusRequest, onFocusRequestHandled])


  useEffect(() => {
    if (!active) return
    let disposed = false
    const loadSessions = async () => {
      const settled = await Promise.all(selectedSymbols.map(async (symbol) => {
        try {
          const expiryResponse = await fetch(`/api/positioning/expiries?symbol=${symbol}`, { cache: 'no-store' })
          if (!expiryResponse.ok) throw new Error('expiry lookup failed')
          const expiryBody = await expiryResponse.json() as { expiries?: string[] }
          const expiries = expiryBody.expiries ?? []
          const preferred = selectedExpiryBySymbol[symbol] ?? localStorage.getItem(`hedgewall:expiry:${symbol}`) ?? ''
          const expiry = expiries.includes(preferred) ? preferred : expiries[0] ?? ''
          const query = new URLSearchParams({ symbol })
          if (expiry) query.set('expiry', expiry)
          const response = await fetch(`/api/positioning/sessions?${query}`, { cache: 'no-store' })
          if (!response.ok) throw new Error('session lookup failed')
          const body = await response.json() as { sessions?: string[] }
          return [symbol, (body.sessions ?? []).slice().sort(), expiries, expiry, ''] as const
        } catch (cause) {
          return [symbol, [] as string[], [] as string[], '', `${INSTRUMENT_LABELS[symbol]} sessions could not be loaded${cause instanceof Error ? `: ${cause.message}` : '.'}`] as const
        }
      }))
      if (disposed) return
      if (!manualSymbolRef.current && selectedSymbols.length === 1 && selectedSymbols[0] === 'NIFTY' && !(settled[0]?.[1]?.length)) {
        for (const fallback of INDEX_SYMBOLS.filter((item) => item !== 'NIFTY')) {
          try {
            const fallbackResponse = await fetch(`/api/positioning/sessions?symbol=${fallback}`, { cache: 'no-store' })
            if (!fallbackResponse.ok) continue
            const fallbackBody = await fallbackResponse.json() as { sessions?: string[] }
            if ((fallbackBody.sessions ?? []).length > 0) {
              if (!disposed) {
                setSelectedSymbols([fallback])
                setExpandedSymbol(fallback)
              }
              return
            }
          } catch { /* Keep default NIFTY message if fallback probe fails. */ }
        }
      }
      const next = Object.fromEntries(settled.map(([symbol, dates]) => [symbol, dates])) as Partial<Record<InstrumentSymbol, string[]>>
      setExpiriesBySymbol((current) => ({ ...current, ...Object.fromEntries(settled.map(([symbol, , expiries]) => [symbol, expiries])) }))
      setSelectedExpiryBySymbol((current) => ({ ...current, ...Object.fromEntries(settled.map(([symbol, , , expiry]) => [symbol, expiry])) }))
      for (const [symbol, , , expiry] of settled) if (expiry) localStorage.setItem(`hedgewall:expiry:${symbol}`, expiry)
      sessionErrorsRef.current = Object.fromEntries(settled.filter(([, , , , error]) => error).map(([symbol, , , , error]) => [symbol, error]))
      sessionsRef.current = { ...sessionsRef.current, ...next }
      setSessionsBySymbol(sessionsRef.current)
      setErrors({ ...sessionErrorsRef.current })
      const all = [...new Set(selectedSymbols.flatMap((symbol) => next[symbol] ?? []))].sort()
      const requested = selectedSessionRef.current
      const session = requested && all.includes(requested) ? requested : all.at(-1) ?? ''
      if (session !== requested) { setSelectedSession(session); setReplayAt(null); setChartRange(null) }
    }
    void loadSessions().catch((cause) => { if (!disposed) setErrors((current) => ({ ...current, [selectedSymbols[0]!]: cause instanceof Error ? cause.message : 'Could not load sessions.' })) })
    return () => { disposed = true }
  }, [active, selectedSymbolsKey, refreshNonce, Object.entries(selectedExpiryBySymbol).map(([symbol, expiry]) => `${symbol}:${expiry}`).join('|')])

  useEffect(() => {
    if (!active || !selectedSession || !selectedSymbols.length) return
    let disposed = false
    const loadSnapshots = async () => {
      if (document.visibilityState !== 'visible') return
      const hasCachedRows = selectedSymbols.some((symbol) => {
        const cached = snapshotCacheRef.current[symbol]
        return cached?.session === selectedSession && cached.expiry === (selectedExpiryBySymbol[symbol] ?? '') && cached.rows.length > 0
      })
      // Keep the chart stable during background polling. Only expose loading
      // while the first snapshot set is being fetched; toggling this state on
      // every poll caused the large SVG and embedded OI-build panel to rerender.
      if (!hasCachedRows) setLoading(true)
      const settled = await Promise.all(selectedSymbols.map(async (symbol) => {
        if (sessionErrorsRef.current[symbol]) return [symbol, [] as RecordedQuoteSnapshot[], sessionErrorsRef.current[symbol]!] as const
        const expiry = selectedExpiryBySymbol[symbol] ?? ''
        if (!(sessionsRef.current[symbol] ?? []).includes(selectedSession)) return [symbol, [] as RecordedQuoteSnapshot[], ''] as const
        const cached = snapshotCacheRef.current[symbol]
        const previous = cached?.session === selectedSession && cached.expiry === expiry ? cached.rows : []
        const query = new URLSearchParams({ symbol, session: selectedSession })
        if (expiry) query.set('expiry', expiry)
        if (previous.at(-1)?.at) query.set('since', previous.at(-1)!.at)
        const cachedHistory = oiHistoryCacheRef.current[symbol]
        if (!isCommoditySymbol(symbol)) {
          query.set('includeOiWallHistory', 'true')
          query.set('ignoreOpeningFive', String(ignoreOpeningFiveMinutes))
          if (cachedHistory?.session === selectedSession && cachedHistory.expiry === expiry && cachedHistory.ignoreOpeningFive === ignoreOpeningFiveMinutes) query.set('oiWallHistoryRevision', String(cachedHistory.revision))
        }
        const response = await fetch(`/api/positioning/snapshots?${query}`, { cache: 'no-store' })
        if (!response.ok) throw new Error(`${INSTRUMENT_LABELS[symbol]} snapshots failed to load`)
        const body = await response.json() as { snapshots?: RecordedQuoteSnapshot[]; oiWallHistory?: { revision: number; ignoreOpeningFive: boolean; unchanged?: boolean; history?: Array<Omit<OIWallPoint, 'initiatedDeltaSinceOpenByStrike'> & { initiatedDeltaSinceOpenByStrike: Array<[number, number]> }>; flow?: Array<{ initiatedCr: number; readPct: number } | null> } }
        if (body.oiWallHistory?.history && body.oiWallHistory.flow) {
          const cache = { session: selectedSession, expiry, ignoreOpeningFive: body.oiWallHistory.ignoreOpeningFive, revision: body.oiWallHistory.revision,
            history: body.oiWallHistory.history.map((point) => ({ ...point, initiatedDeltaSinceOpenByStrike: new Map(point.initiatedDeltaSinceOpenByStrike) })), flow: body.oiWallHistory.flow }
          oiHistoryCacheRef.current = { ...oiHistoryCacheRef.current, [symbol]: cache }
          setOiHistoryBySymbol((current) => current[symbol]?.revision === cache.revision && current[symbol]?.ignoreOpeningFive === cache.ignoreOpeningFive ? current : { ...current, [symbol]: cache })
        } else if (cachedHistory && body.oiWallHistory?.unchanged && cachedHistory.revision !== body.oiWallHistory.revision) {
          oiHistoryCacheRef.current = { ...oiHistoryCacheRef.current, [symbol]: undefined }
        }
        const incoming = (body.snapshots ?? [])
          .filter((row) => row.symbol === symbol || (!row.symbol && symbol === 'NIFTY'))
          .filter((row) => Number.isFinite(Date.parse(row.at)) && Number.isFinite(row.spot) && Array.isArray(row.legs))
          .sort((a, b) => a.at.localeCompare(b.at))
        if (!incoming.length && cached?.session === selectedSession && cached.expiry === expiry) return [symbol, previous, ''] as const
        const merged = new Map(previous.map((row) => [row.at, row]))
        for (const row of incoming) merged.set(row.at, row)
        const rows = [...merged.values()].sort((a, b) => a.at.localeCompare(b.at)).filter((row) => sessionDate(row.at) === selectedSession)
        return [symbol, rows, ''] as const
      }).map(async (promise) => {
        try { return await promise } catch (cause) { return [selectedSymbols[0]!, [] as RecordedQuoteSnapshot[], cause instanceof Error ? cause.message : 'Could not load snapshots.'] as const }
      }))
      if (disposed) return
      const nextRows: Partial<Record<InstrumentSymbol, RecordedQuoteSnapshot[]>> = {}
      const nextErrors: Partial<Record<InstrumentSymbol, string>> = { ...sessionErrorsRef.current }
      let dataChanged = false
      for (const [symbol, rows, error] of settled) {
        nextRows[symbol] = rows
        const previous = snapshotCacheRef.current[symbol]
        if (!previous || previous.session !== selectedSession || previous.expiry !== (selectedExpiryBySymbol[symbol] ?? '')
          || previous.rows.length !== rows.length || previous.rows.at(-1)?.at !== rows.at(-1)?.at) dataChanged = true
        snapshotCacheRef.current[symbol] = { session: selectedSession, expiry: selectedExpiryBySymbol[symbol] ?? '', rows }
        if (error) nextErrors[symbol] = error
        else delete nextErrors[symbol]
      }
      setSnapshotsBySymbol((current) => {
        const changed = selectedSymbols.some((symbol) => current[symbol] !== nextRows[symbol])
        return changed ? { ...current, ...nextRows } : current
      })
      setErrors((current) => {
        const keys = new Set([...Object.keys(current), ...Object.keys(nextErrors)])
        const changed = [...keys].some((key) => current[key as InstrumentSymbol] !== nextErrors[key as InstrumentSymbol])
        return changed ? nextErrors : current
      })
      if (dataChanged || !hasCachedRows) setLastLoaded(new Date())
      setLoading(false)
    }
    void loadSnapshots()
    const timer = window.setInterval(() => void loadSnapshots(), 10_000)
    document.addEventListener('visibilitychange', loadSnapshots)
    return () => { disposed = true; window.clearInterval(timer); document.removeEventListener('visibilitychange', loadSnapshots) }
  }, [active, selectedSession, selectedSymbolsKey, sessionAvailabilityKey, refreshNonce, ignoreOpeningFiveMinutes, Object.entries(selectedExpiryBySymbol).map(([symbol, expiry]) => `${symbol}:${expiry}`).join('|')])

  const sessions = [...new Set(selectedSymbols.flatMap((symbol) => sessionsBySymbol[symbol] ?? []))].sort()
  const availableReplayTimes = useMemo(() => [...new Set(selectedSymbols.flatMap((symbol) => (snapshotsBySymbol[symbol] ?? []).filter((row) => istDayMs(Date.parse(row.at)) === selectedSession).map((row) => row.at)))].sort(), [selectedSymbolsKey, selectedSession, snapshotsBySymbol])
  const availableReplayTimesMs = useMemo(() => availableReplayTimes.map((at) => Date.parse(at)), [availableReplayTimes])
  const defaultOiCompareStart = availableReplayTimes[0] ?? null
  const histories = useMemo(() => Object.fromEntries(selectedSymbols.map((symbol) => {
    const snapshots = (snapshotsBySymbol[symbol] ?? []).filter((row) => istDayMs(Date.parse(row.at)) === selectedSession)
    const flowBaselineIndex = ignoreOpeningFiveMinutes
      ? snapshots.findIndex((row) => formatIstClock(row.at).slice(0, 5) >= '09:20')
      : (() => {
        const openingIndex = snapshots.findIndex((row) => {
          const hm = formatIstClock(row.at).slice(0, 5)
          return hm >= '09:15' && hm <= '09:20'
        })
        return openingIndex >= 0 ? openingIndex : snapshots.length ? 0 : -1
      })()
    const customOiStart = oiCompareStartOverride ?? defaultOiCompareStart
    const customOiStartMs = customOiStart ? Date.parse(customOiStart) : null
    const customOiBaselineIndex = customOiStartMs !== null
      ? snapshots.reduce((best, row, index) => Date.parse(row.at) <= customOiStartMs ? index : best, -1)
      : -1
    const openingIndex = snapshots.findIndex((row) => {
      const hm = formatIstClock(row.at).slice(0, 5)
      return hm >= '09:15' && hm <= '09:20'
    })
    const oiBaselineIndex = customOiBaselineIndex >= 0 ? customOiBaselineIndex : openingIndex >= 0 ? openingIndex : snapshots.length ? 0 : -1
    const oiOnly = isCommoditySymbol(symbol)
    const cached = oiHistoryBySymbol[symbol]
    const compatibleCache = !oiOnly && cached?.session === selectedSession && cached.expiry === (selectedExpiryBySymbol[symbol] ?? '') && cached.ignoreOpeningFive === ignoreOpeningFiveMinutes && cached.history.length === snapshots.length
    const baseHistory = compatibleCache ? cached.history : buildOiWallHistory(snapshots, flowBaselineIndex, 0, oiOnly)
    const baselineIndex = oiBaselineIndex < 0 ? snapshots.length : oiBaselineIndex
    const baselineAtTarget = snapshots[baselineIndex]?.at ?? null
    const alreadyAligned = baselineIndex === 0 || (baseHistory.length > 0 && baseHistory[0]!.oiBaselineAt === baselineAtTarget)
    const baselineLegs = alreadyAligned ? null : new Map((snapshots[baselineIndex]?.legs ?? []).map((leg) => [`${leg.strike}:${leg.optionType}`, leg.oi]))
    const history = alreadyAligned ? baseHistory : baseHistory.map((point, index) => {
      const profileForBaseline = (rows: OIWallProfileRow[]) => rows.map((row) => ({ ...row,
        callOiChange: index < baselineIndex ? null : row.callOi === null || baselineLegs!.get(`${row.strike}:CE`) === undefined ? null : row.callOi - baselineLegs!.get(`${row.strike}:CE`)!,
        putOiChange: index < baselineIndex ? null : row.putOi === null || baselineLegs!.get(`${row.strike}:PE`) === undefined ? null : row.putOi - baselineLegs!.get(`${row.strike}:PE`)!,
      }))
      return { ...point, profile: profileForBaseline(point.profile), displayProfile: profileForBaseline(point.displayProfile), oiBaselineAt: baselineAtTarget }
    })
    return [symbol, { snapshots, history, flow: compatibleCache ? cached.flow : oiOnly ? snapshots.map(() => null) : buildSinceOpenFlowSeries(snapshots, flowBaselineIndex) }]
  })), [selectedSymbolsKey, selectedSession, snapshotsBySymbol, oiHistoryBySymbol, ignoreOpeningFiveMinutes, oiCompareStartOverride, defaultOiCompareStart, selectedExpiryBySymbol]) as Partial<Record<InstrumentSymbol, { snapshots: RecordedQuoteSnapshot[]; history: OIWallPoint[]; flow: Array<{ initiatedCr: number; readPct: number } | null> }>>
  const timeline = useMemo(() => [...new Set(selectedSymbols.flatMap((symbol) => (histories[symbol]?.history ?? []).map((point) => point.at)))].sort(), [selectedSymbolsKey, histories])
  const timelineTimesMs = useMemo(() => timeline.map((at) => Date.parse(at)), [timeline])
  const futuresAvailableCount = selectedSymbols.filter((symbol) => histories[symbol]?.snapshots.some((snapshot) => snapshot.futuresPrice != null)).length
  const oiCompareStart = oiCompareStartOverride ?? defaultOiCompareStart
  const targetAt = replayAt ?? timeline.at(-1) ?? null
  const targetTime = targetAt ? Date.parse(targetAt) : null
  const lastZoomFollowReplayAt = useRef(targetAt)
  useEffect(() => {
    if (!targetAt) {
      lastZoomFollowReplayAt.current = targetAt
      return
    }
    const previousAt = lastZoomFollowReplayAt.current
    lastZoomFollowReplayAt.current = targetAt
    if (!previousAt || previousAt === targetAt) return
    const replayMinute = sessionSecondsMs(Date.parse(targetAt)) / 60
    setChartRange((range) => {
      if (!range || (replayMinute >= range.start && replayMinute <= range.end)) return range
      const duration = range.end - range.start
      if (!(duration > 0)) return range
      const preferredStart = replayMinute > range.end
        ? replayMinute - duration * .8
        : replayMinute - duration * .2
      const sessionStart = 9 * 60 + 15
      const sessionEnd = 15 * 60 + 40
      const start = Math.max(sessionStart, Math.min(sessionEnd - duration, preferredStart))
      return { start, end: start + duration }
    })
  }, [targetAt])
  const replayInsertionIndex = targetTime === null ? -1 : lowerBoundMs(timelineTimesMs, targetTime)
  const replayExactIndex = replayInsertionIndex >= 0 && replayInsertionIndex < timeline.length && timelineTimesMs[replayInsertionIndex] === targetTime ? replayInsertionIndex : -1
  const replayBeforeIndex = replayExactIndex >= 0 ? replayExactIndex - 1 : replayInsertionIndex - 1
  const replayAfterIndex = replayExactIndex >= 0 ? replayExactIndex + 1 : replayInsertionIndex
  const canReplayBack = targetTime !== null && replayBeforeIndex >= 0
  const canReplayForward = targetTime !== null && replayAfterIndex < timeline.length
  const setReplayStep = (direction: number) => {
    if (targetTime === null) return
    const lowerLimit = oiCompareStart ? lowerBoundMs(timelineTimesMs, Date.parse(oiCompareStart)) : 0
    const desired = targetTime + direction * 30_000
    const desiredIndex = lowerBoundMs(timelineTimesMs, desired)
    const minimum = direction < 0 ? lowerLimit : replayAfterIndex
    const maximum = direction < 0 ? replayBeforeIndex : timeline.length - 1
    if (minimum > maximum || maximum < 0 || minimum >= timeline.length) return
    const candidates = [Math.max(minimum, Math.min(maximum, desiredIndex)), Math.max(minimum, Math.min(maximum, desiredIndex - 1))]
    const nextIndex = candidates.reduce((best, index) => Math.abs(timelineTimesMs[index]! - desired) < Math.abs(timelineTimesMs[best]! - desired) ? index : best, candidates[0]!)
    setReplayAt(nextIndex === timeline.length - 1 ? null : timeline[nextIndex]!)
  }
  const selectCompareStart = (at: string) => {
    const end = targetAt ?? at
    setOiCompareStartOverride(Date.parse(at) > Date.parse(end) ? end : at)
  }
  const selectCompareEnd = (at: string) => {
    const selectedAt = oiCompareStart && Date.parse(at) < Date.parse(oiCompareStart) ? oiCompareStart : at
    setReplayAt(selectedAt === timeline.at(-1) ? null : selectedAt)
  }
  const replayShortcutRef = useRef({ targetTime, canReplayBack, canReplayForward, setReplayStep })
  replayShortcutRef.current = { targetTime, canReplayBack, canReplayForward, setReplayStep }
  useEffect(() => {
    if (!active) return
    const handleReplayShortcut = (event: KeyboardEvent) => {
      const target = event.target
      if (!event.shiftKey || event.altKey || event.ctrlKey || event.metaKey
        || (target instanceof HTMLElement && (target.isContentEditable
          || target.tagName === 'TEXTAREA'
          || (target.tagName === 'INPUT' && !['range', 'checkbox', 'radio'].includes((target as HTMLInputElement).type))))) return
      const direction = event.key === 'ArrowLeft' || event.code === 'ArrowLeft' ? -1
        : event.key === 'ArrowRight' || event.code === 'ArrowRight' ? 1 : 0
      const current = replayShortcutRef.current
      if (!direction || current.targetTime === null || (direction < 0 ? !current.canReplayBack : !current.canReplayForward)) return
      event.preventDefault()
      event.stopPropagation()
      current.setReplayStep(direction)
    }
    document.addEventListener('keydown', handleReplayShortcut, true)
    return () => document.removeEventListener('keydown', handleReplayShortcut, true)
  }, [active])
  const toggleSymbol = (symbol: InstrumentSymbol) => {
    manualSymbolRef.current = true
    setReplayAt(null)
    setOiCompareStartOverride(null)
    setSelectedSymbols([symbol])
    if (isCommoditySymbol(symbol)) setPriceMode('spot')
    setExpandedSymbol(symbol)
    setInstrumentMenuOpen(false)
    setInstrumentQuery('')
  }
  const latestSession = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })

  return <main className="pinbreak-page oi-wall-multi-page">
    <header className="pinbreak-header oi-wall-header">
      <div>
        <div className="eyebrow">OI WALLS · MARKET DIRECTION</div>
        <h1>OI Walls</h1>
      </div>
      <div className="pinbreak-refresh">
        <span>{loading ? 'Refreshing…' : lastLoaded ? `Updated ${lastLoaded.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : 'Waiting for data'}</span>
        <button type="button" className="secondary" onClick={() => setRefreshNonce((value) => value + 1)} disabled={loading}>Refresh</button>
      </div>
    </header>
    <section className="pinbreak-controls card oi-wall-multi-controls">
      <div className="oi-wall-instrument-picker" ref={instrumentPickerRef}>
        <span className="oi-wall-picker-label">Instrument</span>
        <button type="button" className="oi-wall-picker-trigger" aria-haspopup="listbox" aria-expanded={instrumentMenuOpen} onClick={() => setInstrumentMenuOpen((open) => !open)}>
          <span>{selectedSymbols[0] ? INSTRUMENT_LABELS[selectedSymbols[0]] : 'Choose an instrument'}</span><span aria-hidden="true">⌄</span>
        </button>
        {instrumentMenuOpen && <div className="oi-wall-picker-menu" role="listbox" aria-label="Select one instrument">
          <input className="oi-wall-picker-search" type="search" autoFocus placeholder="Search indices, stocks, commodities" aria-label="Search instruments" value={instrumentQuery} onChange={(event) => setInstrumentQuery(event.target.value)} />
          {([['Indices', INDEX_SYMBOLS], ['Stocks', STOCK_SYMBOLS], ['Commodities · MCX', COMMODITY_SYMBOLS]] as const).map(([group, symbols]) => {
            const matching = symbols.filter((symbol) => INSTRUMENT_LABELS[symbol].toLowerCase().includes(instrumentQuery.trim().toLowerCase()) || symbol.toLowerCase().includes(instrumentQuery.trim().toLowerCase()))
            return matching.length ? <div className="oi-wall-picker-group" key={group} role="group" aria-label={group}><small>{group}</small>{matching.map((symbol) => {
              const isSelected = selectedSymbols.includes(symbol)
              return <button type="button" role="option" aria-selected={isSelected} key={symbol} className={isSelected ? 'selected' : ''} onClick={() => toggleSymbol(symbol)}><span>{INSTRUMENT_LABELS[symbol]}</span><span className="oi-wall-picker-check" aria-hidden="true">{isSelected ? '✓' : ''}</span></button>
            })}</div> : null
          })}
          {!([...INDEX_SYMBOLS, ...STOCK_SYMBOLS, ...COMMODITY_SYMBOLS] as InstrumentSymbol[]).some((symbol) => INSTRUMENT_LABELS[symbol].toLowerCase().includes(instrumentQuery.trim().toLowerCase()) || symbol.toLowerCase().includes(instrumentQuery.trim().toLowerCase())) && <p className="oi-wall-picker-empty">No matching instruments</p>}
        </div>}
      </div>
      {selectedSymbols.filter((symbol) => (['NIFTY', 'SENSEX', ...COMMODITY_SYMBOLS] as string[]).includes(symbol) && (expiriesBySymbol[symbol] ?? []).length > 1).map((symbol) => <label className="oi-wall-field" key={`expiry:${symbol}`}>Expiry<select aria-label={`${INSTRUMENT_LABELS[symbol]} expiry`} value={selectedExpiryBySymbol[symbol] ?? ''} onChange={(event) => {
        localStorage.setItem(`hedgewall:expiry:${symbol}`, event.target.value)
        setSelectedExpiryBySymbol((current) => ({ ...current, [symbol]: event.target.value }))
        setReplayAt(null); setOiCompareStartOverride(null); setChartRange(null)
      }}>{expiriesBySymbol[symbol]!.map((expiry) => <option key={expiry} value={expiry}>{expiry}</option>)}</select></label>)}
      <label className="oi-wall-field oi-wall-session-field">Session<select aria-label="OI wall session" value={selectedSession} onChange={(event) => { setSelectedSession(event.target.value); setReplayAt(null); setOiCompareStartOverride(null); setChartRange(null); event.currentTarget.blur() }} disabled={!sessions.length}>{sessions.map((day) => <option key={day} value={day}>{timeLabel(day)}</option>)}</select></label>
      {!isCommoditySymbol(selectedSymbols[0]) && <div className="oi-wall-field oi-wall-price-field"><span>Price</span><div className="oi-wall-price-options" role="radiogroup" aria-label="Chart price"><label><input type="radio" name="oi-wall-price" value="spot" checked={priceMode === 'spot'} onChange={() => setPriceMode('spot')} /> Spot</label><label><input type="radio" name="oi-wall-price" value="futures" checked={priceMode === 'futures'} onChange={() => setPriceMode('futures')} /> Futures</label></div><label className="oi-wall-open-filter"><input type="checkbox" checked={ignoreOpeningFiveMinutes} onChange={(event) => setIgnoreOpeningFiveMinutes(event.target.checked)} /> Skip 09:15–09:20</label></div>}
    </section>
    {priceMode === 'futures' && futuresAvailableCount < selectedSymbols.length && <p className="oi-wall-sync-note">Front-month futures are captured from live sessions onward. No futures history is available yet for {selectedSymbols.filter((symbol) => !histories[symbol]?.snapshots.some((snapshot) => snapshot.futuresPrice != null)).map((symbol) => INSTRUMENT_LABELS[symbol]).join(', ')} in this session.</p>}
    <div className={`oi-wall-multi-grid${selectedSymbols.length === 1 ? ' single-instrument' : ''}`}>{selectedSymbols.map((symbol) => {
      const data = histories[symbol]
      const points = data?.history ?? []
      const snapshots = data?.snapshots ?? []
      const visibleCount = targetTime === null ? points.length : lowerBoundAt(points, targetTime + 1)
      const visibleHistory = points.slice(0, visibleCount)
      const visibleDelta = (data?.flow ?? []).slice(0, visibleCount)
      const message = errors[symbol] ?? (sessionsBySymbol[symbol]?.includes(selectedSession) ? 'Waiting for option-chain captures.' : `No ${INSTRUMENT_LABELS[symbol]} captures for this session.`)
      const expanded = expandedSymbol === symbol
      const compareEndIndex = targetTime !== null ? Math.max(0, lowerBoundMs(availableReplayTimesMs, targetTime + 1) - 1) : 0
      const rawCompareStartIndex = oiCompareStart ? Math.max(0, lowerBoundMs(availableReplayTimesMs, Date.parse(oiCompareStart))) : 0
      const compareStartIndex = Math.min(rawCompareStartIndex, compareEndIndex)
      const activeTimelineIndex = replayExactIndex >= 0 ? replayExactIndex : Math.max(0, replayBeforeIndex)
      return <section className={`card pinlane-card oi-wall-card${expanded ? ' expanded' : ''}`} key={`${symbol}:${selectedSession}`}>
        <div className="section-head">
          <div><h2>{INSTRUMENT_LABELS[symbol]} · {snapshots.at(-1)?.expiry ?? 'expiry unavailable'}{visibleHistory.at(-1) ? ` · ${formatIstClock(visibleHistory.at(-1)!.at)} IST` : ''}</h2></div>
          <div className="oi-wall-card-actions">
            <span className="count">{visibleHistory.length} captures</span>
            <button type="button" className="secondary" aria-expanded={expanded} aria-label={`${expanded ? 'Collapse' : 'Expand'} ${INSTRUMENT_LABELS[symbol]} chart`} onClick={() => setExpandedSymbol((current) => current === symbol ? null : symbol)}>{expanded ? 'Collapse' : 'Expand'}</button>
          </div>
        </div>
        {visibleHistory.length ? <>
          <OIWallReplay key={symbol} points={visibleHistory} scalePoints={points} snapshots={snapshots} selectPoint={(index) => { const point = points[index]; if (!point) return; if (chartClickTarget === 'start') selectCompareStart(point.at); else selectCompareEnd(point.at) }} onReplayAt={(at) => setReplayAt(at === timeline.at(-1) ? null : at)} onReplayStep={setReplayStep} canReplayBack={canReplayBack} canReplayForward={canReplayForward} initiatedDeltaSeries={visibleDelta} scaleInitiatedDeltaSeries={data?.flow ?? []} symbol={symbol} session={selectedSession} onNotification={onNotification} isLive={active && selectedSession === latestSession} followingLatest={replayAt === null} chartRange={chartRange} onChartRangeChange={setChartRange} priceMode={priceMode} ignoreOpeningFiveMinutes={ignoreOpeningFiveMinutes} oiCompareStartAt={oiCompareStart} compareTimes={availableReplayTimes} compareStartIndex={compareStartIndex} compareEndIndex={compareEndIndex} chartClickTarget={chartClickTarget} onCompareStart={selectCompareStart} onCompareEnd={selectCompareEnd} onChartClickTarget={setChartClickTarget} onReplayLatest={() => setReplayAt(null)} expanded={expanded} barMetric={barMetric} setBarMetric={setBarMetric} timelineLength={timeline.length} timelineIndex={activeTimelineIndex} onTimelineIndexChange={(index) => setReplayAt(index >= timeline.length - 1 ? null : timeline[index] ?? null)} oiBuilds={<OIBuildsTab key={`oi-builds-${symbol}`} active={active} embedded linkedSymbol={symbol} linkedSession={selectedSession} linkedSnapshots={snapshots} linkedStartAt={['change', 'premium-change', 'writing'].includes(barMetric) && oiCompareStartOverride ? oiCompareStart : null} linkedEndAt={targetAt} linkedPeriod={barMetric === 'change-5m' || barMetric === 'net-delta-5m' ? 5 : barMetric === 'change-15m' ? 15 : ['change-30m', 'premium-change-30m', 'net-delta-30m'].includes(barMetric) ? 30 : 'open'} />} />
        </> : <p className="context-empty oi-wall-empty">{message}</p>}
      </section>
    })}</div>
  </main>
}
