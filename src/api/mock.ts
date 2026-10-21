/**
 * Mock data matching the July 9 example from the HedgeWall video.
 * Used when VITE_USE_MOCK=true or no live provider is configured.
 */

import type { RawOptionLeg } from '../types/options'

export const MOCK_SPOT = 24070

function seededRandom(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
}

// Generates a realistic mock option chain around 24,070
export function getMockOptionChain(): RawOptionLeg[] {
  const random = seededRandom(240709)
  const spot = MOCK_SPOT
  const strikes = Array.from({ length: 25 }, (_, i) => 23150 + i * 50).concat(
    Array.from({ length: 25 }, (_, i) => 24350 + i * 50)
  ).concat(
    Array.from({ length: 10 }, (_, i) => 23650 + i * 50) // ATM zone
  )

  const uniqueStrikes = [...new Set(strikes)].sort((a, b) => a - b)

  function callDelta(strike: number): number {
    const mono = (spot - strike) / spot
    return Math.min(0.95, Math.max(0.05, 0.5 + mono / 0.3))
  }

  // Simulate the video scenario: massive put short buildup at 24,000
  function oiMultiplier(strike: number, type: 'CE' | 'PE'): number {
    const atm = 24000
    const dist = Math.abs(strike - atm) / 50
    if (type === 'PE' && strike <= atm) return Math.max(0.5, 3 - dist * 0.15)
    if (type === 'CE' && strike >= atm) return Math.max(0.5, 2.5 - dist * 0.12)
    return 1
  }

  const legs: RawOptionLeg[] = []

  for (const strike of uniqueStrikes) {
    const cd = callDelta(strike)

    // ── Call ──────────────────────────────────────────────────────────────────
    const callBaseOi = Math.round(200000 * oiMultiplier(strike, 'CE'))
    const callDeltaOi = Math.round(callBaseOi * (random() * 0.12 - 0.03)) // −3% to +12%
    const callPrevOi = callBaseOi - callDeltaOi
    const callLtp = Math.max(0.5, ((spot - strike) + 200) * cd * 0.8)
    const callPrevLtp =
      callDeltaOi > 0
      ? callLtp * (1 + 0.04 * random()) // OI up, premium up → long buildup
      : callLtp * (1 - 0.03 * random())

    legs.push({
      strike,
      optionType: 'CE',
      oi: callBaseOi,
      prevOi: callPrevOi,
      ltp: callLtp,
      prevLtp: callPrevLtp,
      delta: cd,
      comparisonAvailable: true,
    })

    // ── Put ───────────────────────────────────────────────────────────────────
    const putBaseOi = Math.round(250000 * oiMultiplier(strike, 'PE'))
    // At 24,000: simulate the 68-lakh short buildup from the video
    const is24k = strike === 24000
    const putDeltaOi = is24k
      ? 6800000 // +68 lakh shares
        : Math.round(putBaseOi * (random() * 0.1 - 0.02))
    const putPrevOi = putBaseOi - putDeltaOi
    const putLtp = Math.max(0.5, ((strike - spot) + 200) * (1 - cd) * 0.8)
    // Short buildup: OI up, premium down
    const putPrevLtp = is24k
      ? putLtp * 1.06
      : putDeltaOi < 0
        ? putLtp * (1 + 0.03 * random()) // long unwind
        : putLtp * (1 - 0.02 * random()) // short buildup typical

    legs.push({
      strike,
      optionType: 'PE',
      oi: putBaseOi,
      prevOi: putPrevOi,
      ltp: putLtp,
      prevLtp: putPrevLtp,
      delta: -(1 - cd),
      comparisonAvailable: true,
    })
  }

  return legs
}

/** A deterministic replay frame: open values stay fixed while current values advance. */
export function getMockOptionChainAt(progress: number): RawOptionLeg[] {
  const t = Math.max(0, Math.min(1, progress))
  return getMockOptionChain().map((leg) => ({
    ...leg,
    oi: Math.round(leg.prevOi + (leg.oi - leg.prevOi) * t),
    ltp: leg.prevLtp + (leg.ltp - leg.prevLtp) * t,
  }))
}
