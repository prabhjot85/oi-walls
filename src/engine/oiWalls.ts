import { buildPremiumBasedPositioningSnapshot } from './sinceOpenFlow'
import type { ClassifiedLeg, RawOptionLeg } from '../types/options'

export interface OIWallFrame {
  at: string
  spot: number
  futuresPrice?: number | null
  symbol?: string
  expiry?: string
  legs: RawOptionLeg[]
}

export interface OIWallProfileRow {
  strike: number
  callOi: number | null
  putOi: number | null
  callLtp: number | null
  putLtp: number | null
  callOiChange: number | null
  putOiChange: number | null
  /** Gross inferred short-buildup activity; later covering is not deducted. */
  callShortBuildCr: number | null
  putShortBuildCr: number | null
  /** Estimated short-buildup exposure added by this capture versus the prior capture. */
  callShortBuildStepCr: number | null
  putShortBuildStepCr: number | null
  /** Classified initiated net-delta flow accumulated over the trailing 15 minutes. */
  initiatedDelta15mCr: number | null
  /** Classified initiated net-delta flow accumulated over the trailing 5 minutes. */
  initiatedDelta5mCr: number | null
  /** Classified initiated net-delta flow accumulated over the trailing 30 minutes. */
  initiatedDelta30mCr: number | null
  /** Classified initiated net-delta flow accumulated since the session baseline. */
  initiatedDeltaSinceOpenCr: number | null
  initiatedReadPct15m: number
  dominantOi: number
  /** Unknown if either side is missing; balanced if both sides are equal. */
  dominantSide: 'CE' | 'PE' | null
}

export interface OIWallShortBuildupStrike {
  strike: number
  optionType: 'CE' | 'PE'
  deltaCr: number
}

export interface OIWallPoint {
  at: string
  spot: number | null
  futuresPrice: number | null
  /** Current ATM-centered profile used by wall detection and signals. */
  profile: OIWallProfileRow[]
  /** Chart-only profile: session opening strikes plus the current ATM range. */
  displayProfile: OIWallProfileRow[]
  /** Cumulative classified initiated delta for every strike through this capture. */
  initiatedDeltaSinceOpenByStrike: ReadonlyMap<number, number>
  /** Gross short-buildup activity accumulated up to this capture, across strikes. */
  shortBuildupStrikes: OIWallShortBuildupStrike[]
  baselineAt: string
  oiBaselineAt: string | null
  hasOpeningBaseline: boolean
  skippedIntervals: number
}

const MAX_GAP_MS = 2 * 60_000
const IST_OFFSET_MS = 330 * 60_000

function sessionClock(at: string): { day: string; minute: number } {
  const local = new Date(Date.parse(at) + IST_OFFSET_MS)
  return { day: local.toISOString().slice(0, 10), minute: local.getUTCHours() * 60 + local.getUTCMinutes() }
}

const keyFor = (leg: RawOptionLeg) => `${leg.strike}:${leg.optionType}`
const validOi = (leg: RawOptionLeg | undefined): leg is RawOptionLeg => Boolean(leg && Number.isFinite(leg.oi) && leg.oi >= 0)

function nearbyStrikes(legs: readonly RawOptionLeg[], spot: number | null): number[] {
  if (spot === null) return []
  const strikes = [...new Set(legs.map((leg) => leg.strike).filter(Number.isFinite))].sort((a, b) => a - b)
  if (!strikes.length) return []
  const nearest = strikes.reduce((best, strike, index) => Math.abs(strike - spot) < Math.abs(strikes[best]! - spot) ? index : best, 0)
  // Keep ATM centered with up to nine listed strikes on either side (19 rows total).
  return strikes.slice(Math.max(0, nearest - 9), nearest + 10)
}

/** Each point uses only that capture and earlier captures in the same session/expiry. */
export function buildOiWallHistory<T extends OIWallFrame>(frames: readonly T[], initiatedBaselineIndex = 0, oiBaselineIndex = 0, oiOnly = false): OIWallPoint[] {
  const points: OIWallPoint[] = []
  let previous: T | undefined
  let previousLegs = new Map<string, RawOptionLeg>()
  let baselineOi = new Map<string, number>()
  let writing = new Map<string, number>()
  let initiatedSinceOpenByStrike = new Map<number, number>()
  let baselineAt = ''
  let oiBaselineAt: string | null = null
  let hasOpeningBaseline = false
  let lastValidSpot: number | null = null
  let openingStrikes: number[] = []
  let sessionStrikes = new Set<number>()
  let skippedIntervals = 0
  let recentFlowSteps: Array<{ at: string; valid: boolean; byStrike: Map<number, { initiatedCr: number; totalChanged: number; classifiedChanged: number }> }> = []

  // If the requested opening reference has not been captured yet, keep
  // initiated delta unavailable rather than silently falling back to 09:15.
  const flowBaselineIndex = initiatedBaselineIndex < 0 ? frames.length : initiatedBaselineIndex

  for (const [index, frame] of frames.entries()) {
    const clock = sessionClock(frame.at)
    const reset = !previous || clock.day !== sessionClock(previous.at).day || frame.expiry !== previous.expiry
    const legs = new Map(frame.legs.map((leg) => [keyFor(leg), leg]))
    if (reset) {
      baselineAt = frame.at
      hasOpeningBaseline = clock.minute >= 9 * 60 + 15 && clock.minute <= 9 * 60 + 20
      // On a later day/expiry segment, start a fresh baseline immediately.
      // If the configured baseline is still ahead, wait for that capture.
      baselineOi = index >= oiBaselineIndex
        ? new Map(frame.legs.filter(validOi).map((leg) => [keyFor(leg), leg.oi]))
        : new Map()
      oiBaselineAt = index >= oiBaselineIndex ? frame.at : null
      writing = new Map()
      initiatedSinceOpenByStrike = new Map()
      skippedIntervals = 0
      lastValidSpot = null
      openingStrikes = []
      sessionStrikes = new Set<number>()
      recentFlowSteps = []
    }

    // OI change uses its own selected reference capture. This lets the UI
    // exclude the opening minutes without altering initiated-flow logic.
    if (index === oiBaselineIndex && !reset) {
      baselineOi = new Map(frame.legs.filter(validOi).map((leg) => [keyFor(leg), leg.oi]))
      oiBaselineAt = frame.at
    }

    let flowStepValid = false
    const flowStepByStrike = new Map<number, { initiatedCr: number; totalChanged: number; classifiedChanged: number }>()
    const shortBuildStep = new Map<string, number | null>()

    const validSpot = Number.isFinite(frame.spot) && frame.spot > 0
    const casArtifact = !oiOnly && validSpot && lastValidSpot !== null
      && clock.minute >= 15 * 60 + 20 && clock.minute <= 15 * 60 + 22
      && Math.abs(frame.spot - lastValidSpot) > Math.max(150, lastValidSpot * .006)
    const chartSpot = validSpot && !casArtifact ? frame.spot : null
    if (chartSpot !== null) lastValidSpot = chartSpot

    if (!oiOnly && !reset && previous) {
      const elapsed = Date.parse(frame.at) - Date.parse(previous.at)
      if (elapsed > 0 && elapsed <= MAX_GAP_MS && chartSpot !== null) {
        flowStepValid = true
        const adjustedStep = buildPremiumBasedPositioningSnapshot(frame, previous)
        const adjustedLegs = new Map<string, ClassifiedLeg>(adjustedStep.strikes.flatMap((strike) => [strike.call, strike.put]
          .filter((leg): leg is ClassifiedLeg => leg !== null)
          .map((leg) => [keyFor(leg), leg] as const)))
        for (const leg of frame.legs) {
          const key = keyFor(leg)
          const old = previousLegs.get(key)
          const classified = adjustedLegs.get(key)
          if (!validOi(leg) || !validOi(old) || !Number.isFinite(leg.delta) || !classified || classified.oiClass === 'unclassified') {
            shortBuildStep.set(key, null)
            continue
          }
          const amount = classified.oiClass === 'short_buildup'
            ? classified.deltaOi * Math.abs(leg.delta) * chartSpot / 1e7
            : 0
          shortBuildStep.set(key, amount)
          writing.set(key, (writing.get(key) ?? 0) + amount)
        }
        for (const strike of adjustedStep.strikes) {
          const flow = { initiatedCr: strike.initiatedDeltaCr, totalChanged: 0, classifiedChanged: 0 }
          if (index > flowBaselineIndex) {
            initiatedSinceOpenByStrike.set(strike.strike, (initiatedSinceOpenByStrike.get(strike.strike) ?? 0) + strike.initiatedDeltaCr)
          }
          for (const leg of [strike.call, strike.put]) {
            if (!leg || leg.oiClass === 'no_change') continue
            const changed = Math.abs(leg.deltaOi)
            flow.totalChanged += changed
            if (leg.oiClass !== 'unclassified') flow.classifiedChanged += changed
          }
          flowStepByStrike.set(strike.strike, flow)
        }
      } else skippedIntervals += 1
    }

    const referenceSpot = chartSpot ?? lastValidSpot
    const currentStrikes = nearbyStrikes(frame.legs, referenceSpot)
    for (const leg of frame.legs) {
      if (Number.isFinite(leg.strike)) sessionStrikes.add(leg.strike)
    }
    if (!openingStrikes.length && currentStrikes.length) openingStrikes = currentStrikes
    // Keep a continuous strike ladder spanning the opening and current ATM
    // ranges. The accumulated session set fills the gap when spot has moved
    // far enough that those two ranges no longer overlap. Signals still use
    // currentStrikes only.
    const displayLow = Math.min(openingStrikes[0] ?? Infinity, currentStrikes[0] ?? Infinity)
    const displayHigh = Math.max(openingStrikes.at(-1) ?? -Infinity, currentStrikes.at(-1) ?? -Infinity)
    const inRangeStrikes = [...sessionStrikes].filter((strike) => strike >= displayLow && strike <= displayHigh)
    // Keep three nearby 1,000-point reference strikes visible for SENSEX,
    // even when the normal ATM ±9 ladder does not reach them.
    const sensexReferenceStrikes = frames[0]?.symbol === 'SENSEX' && referenceSpot !== null
      ? (() => { const center = Math.round(referenceSpot / 1000) * 1000; return [center - 1000, center, center + 1000] })()
      : []
    const displayStrikes = [...new Set([...inRangeStrikes, ...sensexReferenceStrikes])].sort((a, b) => a - b)
    if (!oiOnly) recentFlowSteps.push({ at: frame.at, valid: flowStepValid, byStrike: flowStepByStrike })
    const oldestNeeded = Date.parse(frame.at) - 30 * 60_000 - MAX_GAP_MS
    while (recentFlowSteps.length > 1 && Date.parse(recentFlowSteps[1]!.at) < oldestNeeded) recentFlowSteps.shift()
    const trailingWindowFor = (windowMinutes: number) => {
      const target = Date.parse(frame.at) - windowMinutes * 60_000
      let baselineIndex = -1
      for (let index = recentFlowSteps.length - 1; index >= 0; index -= 1) {
        if (Date.parse(recentFlowSteps[index]!.at) <= target) { baselineIndex = index; break }
      }
      const baseline = baselineIndex >= 0 ? recentFlowSteps[baselineIndex]! : null
      const complete = Boolean(baseline && target - Date.parse(baseline.at) <= MAX_GAP_MS
        && recentFlowSteps.slice(baselineIndex + 1).every((step) => step.valid))
      const byStrike = new Map<number, { initiatedCr: number; totalChanged: number; classifiedChanged: number }>()
      if (complete && baseline) {
        for (const step of recentFlowSteps.slice(baselineIndex + 1)) {
          for (const [strike, flow] of step.byStrike) {
            const accumulated = byStrike.get(strike) ?? { initiatedCr: 0, totalChanged: 0, classifiedChanged: 0 }
            accumulated.initiatedCr += flow.initiatedCr
            accumulated.totalChanged += flow.totalChanged
            accumulated.classifiedChanged += flow.classifiedChanged
            byStrike.set(strike, accumulated)
          }
        }
      }
      return { complete, byStrike }
    }
    const trailing15m = oiOnly ? { complete: false, byStrike: new Map<number, { initiatedCr: number; totalChanged: number; classifiedChanged: number }>() } : trailingWindowFor(15)
    const trailing5m = oiOnly ? { complete: false, byStrike: new Map<number, { initiatedCr: number; totalChanged: number; classifiedChanged: number }>() } : trailingWindowFor(5)
    const trailing30m = oiOnly ? { complete: false, byStrike: new Map<number, { initiatedCr: number; totalChanged: number; classifiedChanged: number }>() } : trailingWindowFor(30)
    const rowForStrike = (strike: number): OIWallProfileRow => {
      const call = legs.get(`${strike}:CE`)
      const put = legs.get(`${strike}:PE`)
      const callOi = validOi(call) ? call.oi : null
      const putOi = validOi(put) ? put.oi : null
      const openingCall = baselineOi.get(`${strike}:CE`)
      const openingPut = baselineOi.get(`${strike}:PE`)
      const trailingFlow = trailing15m.byStrike.get(strike)
      const trailingFlow5m = trailing5m.byStrike.get(strike)
      const trailingFlow30m = trailing30m.byStrike.get(strike)
      return {
        strike,
        callOi,
        putOi,
        callLtp: call && Number.isFinite(call.ltp) && call.ltp >= 0 ? call.ltp : null,
        putLtp: put && Number.isFinite(put.ltp) && put.ltp >= 0 ? put.ltp : null,
        callOiChange: callOi !== null && openingCall !== undefined ? callOi - openingCall : null,
        putOiChange: putOi !== null && openingPut !== undefined ? putOi - openingPut : null,
        callShortBuildCr: callOi === null ? null : writing.get(`${strike}:CE`) ?? null,
        putShortBuildCr: putOi === null ? null : writing.get(`${strike}:PE`) ?? null,
        callShortBuildStepCr: flowStepValid ? shortBuildStep.get(`${strike}:CE`) ?? null : null,
        putShortBuildStepCr: flowStepValid ? shortBuildStep.get(`${strike}:PE`) ?? null : null,
        initiatedDelta15mCr: trailing15m.complete ? trailingFlow?.initiatedCr ?? 0 : null,
        initiatedDelta5mCr: trailing5m.complete ? trailingFlow5m?.initiatedCr ?? 0 : null,
        initiatedDelta30mCr: trailing30m.complete ? trailingFlow30m?.initiatedCr ?? 0 : null,
        initiatedDeltaSinceOpenCr: index < flowBaselineIndex ? null : initiatedSinceOpenByStrike.get(strike) ?? 0,
        initiatedReadPct15m: trailingFlow?.totalChanged ? Math.round(trailingFlow.classifiedChanged / trailingFlow.totalChanged * 100) : 0,
        dominantOi: Math.max(callOi ?? 0, putOi ?? 0),
        dominantSide: callOi === null || putOi === null || callOi === putOi ? null : callOi > putOi ? 'CE' : 'PE',
      }
    }
    const profile = currentStrikes.map(rowForStrike)
    const displayProfile = displayStrikes.map(rowForStrike)
    const shortBuildupStrikes = oiOnly ? [] : [...writing.entries()].flatMap(([key, deltaCr]) => {
      if (deltaCr <= 0) return []
      const separator = key.lastIndexOf(':')
      return [{ strike: Number(key.slice(0, separator)), optionType: key.slice(separator + 1) as 'CE' | 'PE', deltaCr }]
    })
    points.push({ at: frame.at, spot: chartSpot, futuresPrice: frame.futuresPrice != null && Number.isFinite(frame.futuresPrice) ? frame.futuresPrice : null, profile, displayProfile, initiatedDeltaSinceOpenByStrike: new Map(initiatedSinceOpenByStrike), shortBuildupStrikes, baselineAt, oiBaselineAt, hasOpeningBaseline, skippedIntervals })
    previous = frame
    previousLegs = legs
  }
  return points
}
