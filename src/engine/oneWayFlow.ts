import type { OIWallFrame } from './oiWalls'
import { buildOiWallHistory } from './oiWalls'
import type { InstrumentSymbol } from '../types/market'

export interface OneWayFlowCandidate {
  symbol: InstrumentSymbol
  direction: 'bullish' | 'bearish'
  setupType: 'trend' | 'rollover'
  at: string
  spot: number
  netDeltaSinceOpenCr: number
  netDelta15mCr: number
  netDelta5mCr: number
  oneWayPct: number
  alignedIntervals: number
  measuredIntervals: number
}

export interface OneWayFlowScanResult {
  symbol: InstrumentSymbol
  candidate: OneWayFlowCandidate | null
  reason: 'warming-up' | 'no-clear-one-way-flow' | 'recent-flow-opposes' | 'capture-gap' | 'candidate'
}

const WINDOW_15M_MS = 15 * 60_000
const WINDOW_5M_MS = 5 * 60_000
const MAX_GAP_MS = 2 * 60_000
const MIN_ONE_WAY_PCT = 65
const MIN_ALIGNED_INTERVAL_PCT = 60
const MIN_INTERVAL_DELTA_CR = 0.05

function totalDelta(map: ReadonlyMap<number, number>): number {
  let total = 0
  for (const value of map.values()) total += value
  return total
}

function findBaselineIndex(frames: readonly OIWallFrame[], currentIndex: number, windowMs: number): number {
  const target = Date.parse(frames[currentIndex]!.at) - windowMs
  for (let index = currentIndex - 1; index >= 0; index -= 1) {
    if (Date.parse(frames[index]!.at) <= target) return index
  }
  return -1
}

function intervalIsContinuous(frames: readonly OIWallFrame[], start: number, end: number): boolean {
  for (let index = start + 1; index <= end; index += 1) {
    const elapsed = Date.parse(frames[index]!.at) - Date.parse(frames[index - 1]!.at)
    if (elapsed <= 0 || elapsed > MAX_GAP_MS || frames[index]!.expiry !== frames[index - 1]!.expiry) return false
  }
  return true
}

function readoutAt<T extends OIWallFrame>(symbol: InstrumentSymbol, frames: readonly T[], points: ReturnType<typeof buildOiWallHistory>, currentIndex: number): OneWayFlowScanResult {
  if (frames.length < 2 || currentIndex < 1) return { symbol, candidate: null, reason: 'warming-up' }
  const currentFrame = frames[currentIndex]!
  const currentPoint = points[currentIndex]!
  if (currentPoint.spot === null) return { symbol, candidate: null, reason: 'capture-gap' }
  const currentDelta = totalDelta(currentPoint.initiatedDeltaSinceOpenByStrike)
  if (currentDelta === 0) return { symbol, candidate: null, reason: 'warming-up' }

  const baseline15 = findBaselineIndex(frames, currentIndex, WINDOW_15M_MS)
  const baseline5 = findBaselineIndex(frames, currentIndex, WINDOW_5M_MS)
  if (baseline15 < 0 || baseline5 < 0
    || Date.parse(frames[currentIndex]!.at) - Date.parse(frames[baseline15]!.at) > WINDOW_15M_MS + MAX_GAP_MS
    || Date.parse(frames[currentIndex]!.at) - Date.parse(frames[baseline5]!.at) > WINDOW_5M_MS + MAX_GAP_MS
    || frames[baseline15]!.expiry !== currentFrame.expiry
    || !intervalIsContinuous(frames, baseline15, currentIndex)) {
    return { symbol, candidate: null, reason: 'warming-up' }
  }

  const delta15 = currentDelta - totalDelta(points[baseline15]!.initiatedDeltaSinceOpenByStrike)
  const delta5 = currentDelta - totalDelta(points[baseline5]!.initiatedDeltaSinceOpenByStrike)
  const strikeFlows = [...currentPoint.initiatedDeltaSinceOpenByStrike.values()]
  const gross = strikeFlows.reduce((sum, value) => sum + Math.abs(value), 0)
  const oneWayPct = gross > 0 ? Math.abs(currentDelta) / gross * 100 : 0
  if (oneWayPct < MIN_ONE_WAY_PCT) return { symbol, candidate: null, reason: 'no-clear-one-way-flow' }

  const direction = Math.sign(delta15)
  if (!direction || direction !== Math.sign(delta5)) {
    return { symbol, candidate: null, reason: 'recent-flow-opposes' }
  }

  let alignedIntervals = 0
  let measuredIntervals = 0
  for (let index = baseline5 + 1; index <= currentIndex; index += 1) {
    const change = totalDelta(points[index]!.initiatedDeltaSinceOpenByStrike)
      - totalDelta(points[index - 1]!.initiatedDeltaSinceOpenByStrike)
    if (Math.abs(change) < MIN_INTERVAL_DELTA_CR) continue
    measuredIntervals += 1
    if (Math.sign(change) === direction) alignedIntervals += 1
  }
  if (measuredIntervals < 4 || alignedIntervals / measuredIntervals * 100 < MIN_ALIGNED_INTERVAL_PCT) {
    return { symbol, candidate: null, reason: 'recent-flow-opposes' }
  }

  return {
    symbol,
    reason: 'candidate',
    candidate: {
      symbol,
      direction: direction > 0 ? 'bullish' : 'bearish',
      setupType: direction === Math.sign(currentDelta) ? 'trend' : 'rollover',
      at: currentFrame.at,
      spot: currentFrame.spot,
      netDeltaSinceOpenCr: currentDelta,
      netDelta15mCr: delta15,
      netDelta5mCr: delta5,
      oneWayPct: Math.round(oneWayPct),
      alignedIntervals,
      measuredIntervals,
    },
  }
}

/**
 * Detects instrument-wide one-sided initiated flow. Positive net delta is
 * bullish and negative is bearish. A trend agrees with since-open delta; a
 * rollover is detected when the 15-minute move turns against that level and
 * the 5-minute move and most recent 30-second captures confirm the turn.
 */
export function buildOneWayFlowReadout<T extends OIWallFrame>(symbol: InstrumentSymbol, frames: readonly T[]): OneWayFlowScanResult {
  if (!frames.length) return { symbol, candidate: null, reason: 'warming-up' }
  const points = buildOiWallHistory(frames)
  return readoutAt(symbol, frames, points, frames.length - 1)
}

/** Build every replay-time reading from one history pass, for one-time backfill only. */
export function buildOneWayFlowReadoutSeries<T extends OIWallFrame>(symbol: InstrumentSymbol, frames: readonly T[]): OneWayFlowScanResult[] {
  if (!frames.length) return []
  const points = buildOiWallHistory(frames)
  return frames.map((_, index) => readoutAt(symbol, frames, points, index))
}
