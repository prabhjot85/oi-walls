import { buildPositioningSnapshot } from './classify'
import type { PositioningSnapshot, QuadrantData, RawOptionLeg, StrikeRow } from '../types/options'

export interface SinceOpenFlowSnapshot {
  initiatedCr: number
  initiatedLongCr: number
  initiatedShortCr: number
  readPct: number
  classifiedShares: number
  totalDeltaOiShares: number
  byStrike: Map<number, number>
  /** Cumulative delta exposure for short-buildup contracts, keyed as `${strike}:${optionType}`. */
  byShortBuildup: Map<string, number>
  byQuadrant: Map<QuadrantData['class'], { callCr: number; putCr: number }>
}

export interface SinceOpenFrame {
  at: string
  spot: number
  legs: RawOptionLeg[]
  expiry?: string
}

const MAX_INTERVAL_GAP_MS = 2 * 60_000
const NEUTRAL_THRESHOLD_CR = 100

function sameSession(left: SinceOpenFrame, right: SinceOpenFrame): boolean {
  if (left.expiry || right.expiry) return Boolean(left.expiry && right.expiry && left.expiry === right.expiry)
  return new Date(left.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    === new Date(right.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

function emptyReading(): SinceOpenFlowSnapshot {
  return {
    initiatedCr: 0, initiatedLongCr: 0, initiatedShortCr: 0, readPct: 0,
    classifiedShares: 0, totalDeltaOiShares: 0,
    byStrike: new Map(), byShortBuildup: new Map(), byQuadrant: new Map(),
  }
}

function addTo(map: Map<number, number>, key: number, value: number): void {
  map.set(key, (map.get(key) ?? 0) + value)
}

function copyReading(reading: SinceOpenFlowSnapshot): SinceOpenFlowSnapshot {
  return { ...reading, byStrike: new Map(reading.byStrike), byShortBuildup: new Map(reading.byShortBuildup), byQuadrant: new Map([...reading.byQuadrant].map(([key, value]) => [key, { ...value }])) }
}

function signedOptionDelta(delta: number, optionType: 'CE' | 'PE'): number | null {
  if (!Number.isFinite(delta) || Math.abs(delta) > 1.05) return null
  return optionType === 'CE' ? Math.abs(delta) : -Math.abs(delta)
}

/**
 * Apply the OI plus spot-adjusted premium-change classifier to two chain captures.
 * Adjusts the baseline LTP by midpoint option delta × spot move so mechanical
 * underlying price movements do not masquerade as aggressive buying or writing.
 */
export function buildPremiumBasedPositioningSnapshot(current: SinceOpenFrame, baseline: SinceOpenFrame): PositioningSnapshot {
  const oldLegs = new Map(baseline.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
  const spotChange = Number.isFinite(current.spot) && Number.isFinite(baseline.spot) && current.spot > 0 && baseline.spot > 0
    ? current.spot - baseline.spot
    : 0
  const legs = current.legs.map((leg) => {
    const old = oldLegs.get(`${leg.strike}:${leg.optionType}`)
    if (!old) return { ...leg, comparisonAvailable: false }
    const currentDelta = signedOptionDelta(leg.delta, leg.optionType)
    const oldDelta = signedOptionDelta(old.delta, old.optionType)
    const effectiveDelta = currentDelta !== null && oldDelta !== null
      ? (currentDelta + oldDelta) / 2
      : (currentDelta ?? oldDelta ?? 0)
    const comparable = Number.isFinite(leg.oi) && Number.isFinite(old.oi)
      && Number.isFinite(leg.ltp) && Number.isFinite(old.ltp)
    const expectedPrevLtp = comparable ? old.ltp + effectiveDelta * spotChange : old.ltp
    return {
      ...leg,
      prevOi: old.oi,
      prevLtp: expectedPrevLtp,
      comparisonAvailable: comparable,
    }
  })
  return buildPositioningSnapshot(legs, current.spot)
}

/** Difference two cumulative since-open readings to get a captured rolling window. */
export function subtractSinceOpenFlows(end: SinceOpenFlowSnapshot, start: SinceOpenFlowSnapshot): SinceOpenFlowSnapshot {
  const byStrike = new Map<number, number>()
  for (const strike of new Set([...end.byStrike.keys(), ...start.byStrike.keys()])) byStrike.set(strike, (end.byStrike.get(strike) ?? 0) - (start.byStrike.get(strike) ?? 0))
  const byShortBuildup = new Map<string, number>()
  for (const key of new Set([...end.byShortBuildup.keys(), ...start.byShortBuildup.keys()])) byShortBuildup.set(key, (end.byShortBuildup.get(key) ?? 0) - (start.byShortBuildup.get(key) ?? 0))
  const byQuadrant = new Map<QuadrantData['class'], { callCr: number; putCr: number }>()
  for (const key of new Set([...end.byQuadrant.keys(), ...start.byQuadrant.keys()])) {
    const last = end.byQuadrant.get(key) ?? { callCr: 0, putCr: 0 }
    const first = start.byQuadrant.get(key) ?? { callCr: 0, putCr: 0 }
    byQuadrant.set(key, { callCr: last.callCr - first.callCr, putCr: last.putCr - first.putCr })
  }
  const reading = {
    initiatedCr: end.initiatedCr - start.initiatedCr,
    initiatedLongCr: end.initiatedLongCr - start.initiatedLongCr,
    initiatedShortCr: end.initiatedShortCr - start.initiatedShortCr,
    classifiedShares: end.classifiedShares - start.classifiedShares,
    totalDeltaOiShares: end.totalDeltaOiShares - start.totalDeltaOiShares,
    byStrike, byShortBuildup, byQuadrant, readPct: 0,
  }
  reading.readPct = reading.totalDeltaOiShares > 0 ? Math.round(reading.classifiedShares / reading.totalDeltaOiShares * 100) : 0
  return reading
}

/**
 * Original premium-based initiated estimate. Classify each adjacent capture
 * using the option's OI and premium changes. Gaps over two minutes are skipped
 * because their path cannot be reliably attributed.
 */
export function buildSinceOpenFlowSeries<T extends SinceOpenFrame>(frames: readonly T[], openingIndex: number): Array<SinceOpenFlowSnapshot | null> {
  const output: Array<SinceOpenFlowSnapshot | null> = Array.from({ length: frames.length }, () => null)
  const opening = frames[openingIndex]
  if (!opening) return output

  const running = emptyReading()
  output[openingIndex] = copyReading(running)
  for (let index = openingIndex + 1; index < frames.length; index += 1) {
    const previous = frames[index - 1]!
    const current = frames[index]!
    const elapsed = Date.parse(current.at) - Date.parse(previous.at)
    if (elapsed > 0 && elapsed <= MAX_INTERVAL_GAP_MS && sameSession(previous, current)) {
      const step = buildPremiumBasedPositioningSnapshot(current, previous)
      running.initiatedCr += step.summary.initiatedCr
      running.initiatedLongCr += step.summary.initiatedLongCr
      running.initiatedShortCr += step.summary.initiatedShortCr
      running.classifiedShares += step.summary.classifiedShares
      running.totalDeltaOiShares += step.summary.totalDeltaOiShares
      for (const strike of step.strikes) {
        addTo(running.byStrike, strike.strike, strike.initiatedDeltaCr)
        for (const leg of [strike.call, strike.put]) {
          if (leg?.oiClass !== 'short_buildup') continue
          const key = `${strike.strike}:${leg.optionType}`
          const deltaCr = Math.abs(leg.deltaOi) * Math.abs(leg.delta) * current.spot / 1e7
          running.byShortBuildup.set(key, (running.byShortBuildup.get(key) ?? 0) + deltaCr)
        }
      }
      for (const quadrant of step.quadrants) {
        const total = running.byQuadrant.get(quadrant.class) ?? { callCr: 0, putCr: 0 }
        total.callCr += quadrant.callInitiatedCr
        total.putCr += quadrant.putInitiatedCr
        running.byQuadrant.set(quadrant.class, total)
      }
    }
    running.readPct = running.totalDeltaOiShares > 0
      ? Math.round(running.classifiedShares / running.totalDeltaOiShares * 100)
      : 0
    output[index] = copyReading(running)
  }

  return output
}

/** Apply path-accumulated initiated flow while retaining current state/flow readings. */
export function withSinceOpenFlow(snapshot: PositioningSnapshot, reading: SinceOpenFlowSnapshot): PositioningSnapshot {
  const readPct = reading.totalDeltaOiShares > 0
    ? Math.round(reading.classifiedShares / reading.totalDeltaOiShares * 100)
    : 0
  const summary = {
    ...snapshot.summary,
    initiatedCr: reading.initiatedCr,
    initiatedLongCr: reading.initiatedLongCr,
    initiatedShortCr: reading.initiatedShortCr,
    readPct,
    classifiedShares: reading.classifiedShares,
    totalDeltaOiShares: reading.totalDeltaOiShares,
  }
  const strikes: StrikeRow[] = snapshot.strikes.map((strike) => ({
    ...strike,
    initiatedDeltaCr: reading.byStrike.get(strike.strike) ?? 0,
  }))
  const quadrants = snapshot.quadrants.map((quadrant) => {
    const amount = reading.byQuadrant.get(quadrant.class) ?? { callCr: 0, putCr: 0 }
    return { ...quadrant, callInitiatedCr: amount.callCr, putInitiatedCr: amount.putCr, totalInitiatedCr: amount.callCr + amount.putCr }
  })
  const verdict: PositioningSnapshot['verdict'] = Math.abs(summary.initiatedCr) < NEUTRAL_THRESHOLD_CR
    ? 'neutral'
    : summary.initiatedCr > 0 ? 'bullish' : 'bearish'
  return { ...snapshot, summary, strikes, quadrants, verdict }
}
