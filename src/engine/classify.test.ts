import { describe, it, expect } from 'vitest'
import {
  classifyLeg,
  buildStrikeRows,
  computeSummary,
  buildQuadrants,
  buildPositioningSnapshot,
} from './classify'
import { buildPremiumBasedPositioningSnapshot } from './sinceOpenFlow'
import type { RawOptionLeg } from '../types/options'

describe('classifyLeg', () => {
  it('should classify long buildup for calls (OI up, premium up)', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'CE',
      oi: 1000,
      prevOi: 800,
      ltp: 50,
      prevLtp: 40,
      delta: 0.5,
      comparisonAvailable: true,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('long_buildup')
    expect(result.deltaOi).toBe(200)
    expect(result.deltaPremium).toBe(10)
    expect(result.initiatedSign).toBe(1)
  })

  it('should classify short buildup for calls (OI up, premium down)', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'CE',
      oi: 1000,
      prevOi: 800,
      ltp: 35,
      prevLtp: 40,
      delta: 0.5,
      comparisonAvailable: true,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('short_buildup')
    expect(result.initiatedSign).toBe(-1)
  })

  it('should classify short cover for calls (OI down, premium up)', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'CE',
      oi: 800,
      prevOi: 1000,
      ltp: 50,
      prevLtp: 40,
      delta: 0.5,
      comparisonAvailable: true,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('short_cover')
    expect(result.initiatedSign).toBe(1)
  })

  it('should classify long unwind for calls (OI down, premium down)', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'CE',
      oi: 800,
      prevOi: 1000,
      ltp: 35,
      prevLtp: 40,
      delta: 0.5,
      comparisonAvailable: true,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('long_unwind')
    expect(result.initiatedSign).toBe(-1)
  })

  it('should classify long buildup for puts (OI up, premium up)', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'PE',
      oi: 1000,
      prevOi: 800,
      ltp: 50,
      prevLtp: 40,
      delta: -0.5,
      comparisonAvailable: true,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('long_buildup')
    expect(result.initiatedSign).toBe(-1)
  })

  it('should classify short buildup for puts (OI up, premium down)', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'PE',
      oi: 1000,
      prevOi: 800,
      ltp: 35,
      prevLtp: 40,
      delta: -0.5,
      comparisonAvailable: true,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('short_buildup')
    expect(result.initiatedSign).toBe(1)
  })

  it('should classify short cover for puts (OI down, premium up)', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'PE',
      oi: 800,
      prevOi: 1000,
      ltp: 50,
      prevLtp: 40,
      delta: -0.5,
      comparisonAvailable: true,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('short_cover')
    expect(result.initiatedSign).toBe(-1)
  })

  it('should classify long unwind for puts (OI down, premium down)', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'PE',
      oi: 800,
      prevOi: 1000,
      ltp: 35,
      prevLtp: 40,
      delta: -0.5,
      comparisonAvailable: true,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('long_unwind')
    expect(result.initiatedSign).toBe(1)
  })

  it('should classify as no_change when OI is unchanged', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'CE',
      oi: 1000,
      prevOi: 1000,
      ltp: 50,
      prevLtp: 40,
      delta: 0.5,
      comparisonAvailable: true,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('no_change')
  })

  it('should classify as unclassified when comparison is not available', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'CE',
      oi: 1000,
      prevOi: 800,
      ltp: 50,
      prevLtp: 40,
      delta: 0.5,
      comparisonAvailable: false,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('unclassified')
  })

  it('should classify as unclassified when premium is unchanged', () => {
    const leg: RawOptionLeg = {
      strike: 20000,
      optionType: 'CE',
      oi: 1000,
      prevOi: 800,
      ltp: 50,
      prevLtp: 50,
      delta: 0.5,
      comparisonAvailable: true,
    }
    const result = classifyLeg(leg)
    expect(result.oiClass).toBe('unclassified')
  })
})

describe('buildStrikeRows', () => {
  it('should build strike rows from classified legs', () => {
    const legs = [
      {
        strike: 20000,
        optionType: 'CE' as const,
        oi: 1000,
        prevOi: 800,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        deltaOi: 200,
        deltaPremium: 10,
        oiClass: 'long_buildup' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
      {
        strike: 20000,
        optionType: 'PE' as const,
        oi: 800,
        prevOi: 600,
        ltp: 30,
        prevLtp: 25,
        delta: -0.3,
        deltaOi: 200,
        deltaPremium: 5,
        oiClass: 'long_buildup' as const,
        initiatedSign: -1 as const,
        comparisonAvailable: true,
      },
    ]
    const result = buildStrikeRows(legs, 20000)
    expect(result).toHaveLength(1)
    expect(result[0].strike).toBe(20000)
    expect(result[0].call).not.toBeNull()
    expect(result[0].put).not.toBeNull()
  })

  it('should compute net delta Cr for each strike', () => {
    const legs = [
      {
        strike: 20000,
        optionType: 'CE' as const,
        oi: 1000,
        prevOi: 800,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        deltaOi: 200,
        deltaPremium: 10,
        oiClass: 'long_buildup' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
    ]
    const result = buildStrikeRows(legs, 20000)
    expect(result[0].stateDeltaCr).toBeCloseTo(1.0)
    expect(result[0].flowDeltaCr).toBeCloseTo(0.2)
  })

  it('should sort strikes by strike price', () => {
    const legs = [
      {
        strike: 20000,
        optionType: 'CE' as const,
        oi: 1000,
        prevOi: 800,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        deltaOi: 200,
        deltaPremium: 10,
        oiClass: 'long_buildup' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
      {
        strike: 19900,
        optionType: 'CE' as const,
        oi: 1000,
        prevOi: 800,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        deltaOi: 200,
        deltaPremium: 10,
        oiClass: 'long_buildup' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
    ]
    const result = buildStrikeRows(legs, 20000)
    expect(result[0].strike).toBe(19900)
    expect(result[1].strike).toBe(20000)
  })
})

describe('computeSummary', () => {
  it('should compute summary statistics', () => {
    const legs = [
      {
        strike: 20000,
        optionType: 'CE' as const,
        oi: 1000,
        prevOi: 800,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        deltaOi: 200,
        deltaPremium: 10,
        oiClass: 'long_buildup' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
      {
        strike: 20000,
        optionType: 'PE' as const,
        oi: 800,
        prevOi: 600,
        ltp: 30,
        prevLtp: 25,
        delta: -0.3,
        deltaOi: 200,
        deltaPremium: 5,
        oiClass: 'long_buildup' as const,
        initiatedSign: -1 as const,
        comparisonAvailable: true,
      },
    ]
    const result = computeSummary(legs, 20000)
    expect(result.stateCr).toBeDefined()
    expect(result.flowCr).toBeDefined()
    expect(result.initiatedCr).toBeDefined()
    expect(result.readPct).toBeGreaterThanOrEqual(0)
    expect(result.readPct).toBeLessThanOrEqual(100)
  })

  it('should calculate read percentage correctly', () => {
    const legs = [
      {
        strike: 20000,
        optionType: 'CE' as const,
        oi: 1000,
        prevOi: 800,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        deltaOi: 200,
        deltaPremium: 10,
        oiClass: 'long_buildup' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
      {
        strike: 20100,
        optionType: 'CE' as const,
        oi: 1000,
        prevOi: 1000,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        deltaOi: 0,
        deltaPremium: 10,
        oiClass: 'no_change' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
    ]
    const result = computeSummary(legs, 20000)
    expect(result.readPct).toBe(100)
  })

  it('should handle empty legs array', () => {
    const result = computeSummary([], 20000)
    expect(result.stateCr).toBe(0)
    expect(result.flowCr).toBe(0)
    expect(result.initiatedCr).toBe(0)
    expect(result.readPct).toBe(0)
  })
})

describe('buildQuadrants', () => {
  it('should build quadrant data for all OI classes', () => {
    const legs = [
      {
        strike: 20000,
        optionType: 'CE' as const,
        oi: 1000,
        prevOi: 800,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        deltaOi: 200,
        deltaPremium: 10,
        oiClass: 'long_buildup' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
      {
        strike: 20100,
        optionType: 'PE' as const,
        oi: 1000,
        prevOi: 800,
        ltp: 30,
        prevLtp: 35,
        delta: -0.3,
        deltaOi: 200,
        deltaPremium: -5,
        oiClass: 'short_buildup' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
    ]
    const result = buildQuadrants(legs, 20000)
    expect(result).toHaveLength(4)
    expect(result[0].class).toBe('long_buildup')
    expect(result[1].class).toBe('short_buildup')
    expect(result[2].class).toBe('short_cover')
    expect(result[3].class).toBe('long_unwind')
  })

  it('should exclude no_change and unclassified legs', () => {
    const legs = [
      {
        strike: 20000,
        optionType: 'CE' as const,
        oi: 1000,
        prevOi: 1000,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        deltaOi: 0,
        deltaPremium: 10,
        oiClass: 'no_change' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
      {
        strike: 20100,
        optionType: 'PE' as const,
        oi: 1000,
        prevOi: 800,
        ltp: 30,
        prevLtp: 30,
        delta: -0.3,
        deltaOi: 200,
        deltaPremium: 0,
        oiClass: 'unclassified' as const,
        initiatedSign: -1 as const,
        comparisonAvailable: true,
      },
    ]
    const result = buildQuadrants(legs, 20000)
    expect(result.every((q) => q.callInitiatedCr === 0 && q.putInitiatedCr === 0)).toBe(true)
  })

  it('should aggregate call and put initiated Cr correctly', () => {
    const legs = [
      {
        strike: 20000,
        optionType: 'CE' as const,
        oi: 1000,
        prevOi: 800,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        deltaOi: 200,
        deltaPremium: 10,
        oiClass: 'long_buildup' as const,
        initiatedSign: 1 as const,
        comparisonAvailable: true,
      },
      {
        strike: 20000,
        optionType: 'PE' as const,
        oi: 800,
        prevOi: 600,
        ltp: 30,
        prevLtp: 25,
        delta: -0.3,
        deltaOi: 200,
        deltaPremium: 5,
        oiClass: 'long_buildup' as const,
        initiatedSign: -1 as const,
        comparisonAvailable: true,
      },
    ]
    const result = buildQuadrants(legs, 20000)
    const longBuildup = result.find((q) => q.class === 'long_buildup')
    expect(longBuildup?.callInitiatedCr).toBeGreaterThan(0)
    expect(longBuildup?.putInitiatedCr).toBeGreaterThan(0)
  })
})

describe('buildPositioningSnapshot', () => {
  it('should build complete positioning snapshot', () => {
    const legs: RawOptionLeg[] = [
      {
        strike: 20000,
        optionType: 'CE',
        oi: 1000,
        prevOi: 800,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        comparisonAvailable: true,
      },
    ]
    const result = buildPositioningSnapshot(legs, 20000)
    expect(result.spot).toBe(20000)
    expect(result.timestamp).toBeInstanceOf(Date)
    expect(result.strikes).toBeDefined()
    expect(result.summary).toBeDefined()
    expect(result.quadrants).toBeDefined()
    expect(result.verdict).toBeDefined()
  })

  it('should return neutral verdict when initiated Cr is small', () => {
    const legs: RawOptionLeg[] = [
      {
        strike: 20000,
        optionType: 'CE',
        oi: 1000,
        prevOi: 999,
        ltp: 50,
        prevLtp: 49.9,
        delta: 0.5,
        comparisonAvailable: true,
      },
    ]
    const result = buildPositioningSnapshot(legs, 20000)
    expect(result.verdict).toBe('neutral')
  })

  it('should return bullish verdict when initiated Cr is positive and large', () => {
    const legs: RawOptionLeg[] = [
      {
        strike: 20000,
        optionType: 'CE',
        oi: 1000000,
        prevOi: 800000,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        comparisonAvailable: true,
      },
    ]
    const result = buildPositioningSnapshot(legs, 20000)
    expect(result.verdict).toBe('bullish')
  })

  it('should return bearish verdict when initiated Cr is negative and large', () => {
    const legs: RawOptionLeg[] = [
      {
        strike: 20000,
        optionType: 'PE',
        oi: 1000000,
        prevOi: 800000,
        ltp: 50,
        prevLtp: 40,
        delta: -0.5,
        comparisonAvailable: true,
      },
    ]
    const result = buildPositioningSnapshot(legs, 20000)
    expect(result.verdict).toBe('bearish')
  })

  it('ignores legs with NaN or out-of-range delta without poisoning summary', () => {
    const legs: RawOptionLeg[] = [
      {
        strike: 20000,
        optionType: 'CE',
        oi: 1_000_000,
        prevOi: 800_000,
        ltp: 50,
        prevLtp: 40,
        delta: 0.5,
        comparisonAvailable: true,
      },
      {
        strike: 22000,
        optionType: 'CE',
        oi: 500_000,
        prevOi: 400_000,
        ltp: 5,
        prevLtp: 4,
        delta: Number.NaN,
        comparisonAvailable: true,
      },
    ]
    const result = buildPositioningSnapshot(legs, 20000)
    expect(Number.isFinite(result.summary.initiatedCr)).toBe(true)
    expect(Number.isFinite(result.summary.stateCr)).toBe(true)
    expect(Number.isFinite(result.summary.flowCr)).toBe(true)
    expect(result.summary.initiatedCr).toBeGreaterThan(0)
  })
})

describe('buildPremiumBasedPositioningSnapshot (spot-adjusted Net Delta)', () => {
  it('classifies call writing during a spot bounce as short_buildup rather than long_buildup', () => {
    const baseline = {
      at: '2026-10-28T10:00:00+05:30',
      spot: 25_000,
      legs: [{
        strike: 25_000,
        optionType: 'CE' as const,
        oi: 1_000_000,
        prevOi: 1_000_000,
        ltp: 100,
        prevLtp: 100,
        delta: 0.5,
      }],
    }
    // Spot jumps +40 pts (mechanical call value +20 -> expected LTP 120),
    // yet call LTP only rises to 112 while call OI increases -> aggressive call writing.
    const current = {
      at: '2026-10-28T10:00:30+05:30',
      spot: 25_040,
      legs: [{
        strike: 25_000,
        optionType: 'CE' as const,
        oi: 1_100_000,
        prevOi: 1_000_000,
        ltp: 112,
        prevLtp: 100,
        delta: 0.5,
      }],
    }
    const snapshot = buildPremiumBasedPositioningSnapshot(current, baseline)
    const call = snapshot.strikes[0]?.call
    expect(call?.oiClass).toBe('short_buildup')
    expect(call?.initiatedSign).toBe(-1)
    expect(snapshot.summary.initiatedCr).toBeLessThan(0)
  })

  it('treats pure mechanical delta move with zero excess premium change as unclassified', () => {
    const baseline = {
      at: '2026-10-28T10:00:00+05:30',
      spot: 25_000,
      legs: [{
        strike: 25_000,
        optionType: 'PE' as const,
        oi: 1_000_000,
        prevOi: 1_000_000,
        ltp: 100,
        prevLtp: 100,
        delta: -0.5,
      }],
    }
    // Spot jumps +20 -> -0.5 delta put drops mechanically by 10 to 90.
    const current = {
      at: '2026-10-28T10:00:30+05:30',
      spot: 25_020,
      legs: [{
        strike: 25_000,
        optionType: 'PE' as const,
        oi: 1_100_000,
        prevOi: 1_000_000,
        ltp: 90,
        prevLtp: 100,
        delta: -0.5,
      }],
    }
    const snapshot = buildPremiumBasedPositioningSnapshot(current, baseline)
    expect(snapshot.strikes[0]?.put?.oiClass).toBe('unclassified')
    expect(snapshot.summary.initiatedCr).toBe(0)
  })
})
