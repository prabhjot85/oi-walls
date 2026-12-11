import { buildSinceOpenFlowSeries, type SinceOpenFrame } from './sinceOpenFlow'
import type { InstrumentSymbol } from '../types/market'

export interface DeltaRocSurge {
  at: string
  direction: 'bullish' | 'bearish'
  deltaCr: number
  referenceCr: number
  drawdownPct: number
  rocCrPerMinute: number
  readPct: number
}

const ROC_WINDOW_MS = 2 * 60_000
const BASELINE_TOLERANCE_MS = 90_000
const MIN_REFERENCE_CR = 5_000
const MIN_DRAWNDOWN_PCT = 20
export const DELTA_ROC_MIN_RATE_BY_INSTRUMENT: Partial<Record<InstrumentSymbol, number>> = {
  NIFTY: 900,
  BANKNIFTY: 350,
  SENSEX: 650,
}
const CONFIRM_READINGS = 2
const MIN_HISTORY_MS = 10 * 60_000
const MIN_EVENT_GAP_MS = 10 * 60_000

function baselineIndexAtOrBefore(frames: readonly SinceOpenFrame[], endpoint: number, targetAt: number): number {
  let low = 0
  let high = endpoint
  let found = -1
  while (low <= high) {
    const middle = (low + high) >>> 1
    if (Date.parse(frames[middle]!.at) <= targetAt) { found = middle; low = middle + 1 }
    else high = middle - 1
  }
  return found >= 0 && targetAt - Date.parse(frames[found]!.at) <= BASELINE_TOLERANCE_MS ? found : -1
}

/** Detect a fast reversal in the path-accumulated since-open initiated delta. */
export function findDeltaRocSurges<T extends SinceOpenFrame>(frames: readonly T[], instrument: InstrumentSymbol = 'NIFTY'): DeltaRocSurge[] {
  const openingIndex = frames.findIndex((frame) => {
    const time = new Date(frame.at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
    return time >= '09:15' && time <= '09:20'
  })
  if (openingIndex < 0) return []
  const cumulative = buildSinceOpenFlowSeries(frames, openingIndex)
  const minRocCrPerMinute = DELTA_ROC_MIN_RATE_BY_INSTRUMENT[instrument] ?? 900
  const events: DeltaRocSurge[] = []
  let mode: 'bullish' | 'bearish' | null = null
  let segmentHigh = 0
  let segmentLow = 0
  let lastEventAt = Number.NEGATIVE_INFINITY
  let pending: { direction: 'bullish' | 'bearish'; count: number; extremeCr: number; drawdownPct: number; rate: number } | null = null

  for (let index = openingIndex; index < frames.length; index += 1) {
    const current = cumulative[index]
    const frame = frames[index]!
    if (!current) continue
    const deltaCr = current.initiatedCr
    if (index === openingIndex) {
      segmentHigh = deltaCr
      segmentLow = deltaCr
      continue
    }
    if (mode === 'bearish') segmentLow = Math.min(segmentLow, deltaCr)
    else if (mode === 'bullish') segmentHigh = Math.max(segmentHigh, deltaCr)
    else {
      segmentHigh = Math.max(segmentHigh, deltaCr)
      segmentLow = Math.min(segmentLow, deltaCr)
    }

    const baselineIndex = baselineIndexAtOrBefore(frames, index, Date.parse(frame.at) - ROC_WINDOW_MS)
    const baseline = baselineIndex >= openingIndex ? cumulative[baselineIndex] : null
    const elapsed = baseline ? (Date.parse(frame.at) - Date.parse(frames[baselineIndex]!.at)) / 60_000 : 0
    if (!baseline || elapsed <= 0 || current.readPct < 50 || baseline.readPct < 50) {
      pending = null
      continue
    }

    const rate = (deltaCr - baseline.initiatedCr) / elapsed
    let direction: 'bullish' | 'bearish' | null = null
    let extremeCr = 0
    let drawdownPct = 0
    const enoughHistory = Date.parse(frame.at) - Date.parse(frames[openingIndex]!.at) >= MIN_HISTORY_MS
    if (enoughHistory && mode !== 'bearish' && (mode !== null || Math.abs(segmentHigh) >= MIN_REFERENCE_CR) && deltaCr < segmentHigh) {
      const scale = Math.max(Math.abs(segmentHigh), MIN_REFERENCE_CR)
      const drawdownCr = segmentHigh - deltaCr
      drawdownPct = drawdownCr / scale * 100
      if (drawdownCr >= Math.max(1_000, scale * MIN_DRAWNDOWN_PCT / 100) && rate <= -minRocCrPerMinute) {
        direction = 'bearish'
        extremeCr = segmentHigh
      }
    }
    if (!direction && enoughHistory && mode !== 'bullish' && (mode !== null || Math.abs(segmentLow) >= MIN_REFERENCE_CR) && deltaCr > segmentLow) {
      const scale = Math.max(Math.abs(segmentLow), MIN_REFERENCE_CR)
      const reboundCr = deltaCr - segmentLow
      drawdownPct = reboundCr / scale * 100
      if (reboundCr >= Math.max(1_000, scale * MIN_DRAWNDOWN_PCT / 100) && rate >= minRocCrPerMinute) {
        direction = 'bullish'
        extremeCr = segmentLow
      }
    }

    if (!direction || Date.parse(frame.at) - lastEventAt < MIN_EVENT_GAP_MS) {
      pending = null
      continue
    }
    pending = pending?.direction === direction
      ? { ...pending, count: pending.count + 1, extremeCr, drawdownPct, rate }
      : { direction, count: 1, extremeCr, drawdownPct, rate }
    if (pending.count < CONFIRM_READINGS) continue

    events.push({
      at: frame.at,
      direction,
      deltaCr,
      referenceCr: pending.extremeCr,
      drawdownPct: pending.drawdownPct,
      rocCrPerMinute: pending.rate,
      readPct: current.readPct,
    })
    mode = direction
    segmentHigh = deltaCr
    segmentLow = deltaCr
    lastEventAt = Date.parse(frame.at)
    pending = null
  }

  return events
}
