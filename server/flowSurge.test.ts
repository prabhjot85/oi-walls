import { describe, expect, it } from 'vitest'
import { buildInstrumentFlowSurge, findFlowSurgeEpisodes } from './flowSurge.js'
import type { StoredQuoteSnapshot } from './positioningDb.js'

const end = Date.parse('2026-10-24T10:00:00.000Z')
const expiry = '2026-10-29'

function frame(minutesBeforeEnd: number, oi: number, ltp: number, options: { expiry?: string; addUnclassifiedLeg?: boolean } = {}): StoredQuoteSnapshot {
  const legs: StoredQuoteSnapshot['legs'] = [{
    strike: 25000, optionType: 'CE', oi, prevOi: oi, ltp, prevLtp: ltp, delta: 0.5, comparisonAvailable: true,
  }]
  if (options.addUnclassifiedLeg) legs.push({
    strike: 26000, optionType: 'CE', oi: oi * 10, prevOi: oi * 10, ltp: 5, prevLtp: 5, delta: 0.2, comparisonAvailable: true,
  })
  return {
    at: new Date(end - minutesBeforeEnd * 60_000).toISOString(), spot: 25000, legs,
    expiry: options.expiry ?? expiry, symbol: 'NIFTY',
  }
}

function bullishFrames(options: { smallRecentFlow?: boolean; mismatchFiveMinuteExpiry?: boolean; addUnclassifiedLeg?: boolean } = {}): StoredQuoteSnapshot[] {
  const recent = options.smallRecentFlow ? 60_000 : 200_000
  const fiveMinuteOi = 600_000 + 100_000 + 100_000
  const currentOi = fiveMinuteOi + recent
  return [
    frame(15, 600_000, 10, { addUnclassifiedLeg: options.addUnclassifiedLeg }),
    frame(10, 700_000, 15, { addUnclassifiedLeg: options.addUnclassifiedLeg }),
    frame(5, fiveMinuteOi, 20, {
      expiry: options.mismatchFiveMinuteExpiry ? '2026-11-26' : expiry,
      addUnclassifiedLeg: options.addUnclassifiedLeg,
    }),
    frame(1, currentOi - 40_000, 24, { addUnclassifiedLeg: options.addUnclassifiedLeg }),
    frame(0, currentOi, 25, { addUnclassifiedLeg: options.addUnclassifiedLeg }),
  ]
}

describe('flow surge monitor', () => {
  it('calculates non-overlapping one-, five-, and fifteen-minute flow windows', () => {
    const result = buildInstrumentFlowSurge('NIFTY', bullishFrames(), end)

    expect(result.status).toBe('ready')
    expect(result.oneMinute?.initiatedCr).toBeCloseTo(50)
    expect(result.fiveMinute?.initiatedCr).toBeCloseTo(250)
    expect(result.priorFiveMinute?.initiatedCr).toBeCloseTo(125)
    expect(result.fifteenMinute?.initiatedCr).toBeCloseTo(500)
    expect(result.impulseCr).toBeCloseTo(125)
    expect(result.surge).toBe('bullish')
  })

  it('requires history to warm each window', () => {
    const result = buildInstrumentFlowSurge('SBIN', [frame(1, 960_000, 24), frame(0, 1_000_000, 25)], end)
    expect(result.status).toBe('warming')
    expect(result.oneMinute?.initiatedCr).toBeCloseTo(50)
    expect(result.fiveMinute).toBeNull()
    expect(result.fifteenMinute).toBeNull()
    expect(result.surge).toBeNull()
  })

  it('does not compare snapshots from different expiries', () => {
    const result = buildInstrumentFlowSurge('NIFTY', bullishFrames({ mismatchFiveMinuteExpiry: true }), end)
    expect(result.fiveMinute).toBeNull()
    expect(result.surge).toBeNull()
  })

  it('marks stale data and suppresses stale surge notifications', () => {
    const result = buildInstrumentFlowSurge('NIFTY', bullishFrames(), end + 120_001)
    expect(result.status).toBe('stale')
    expect(result.fiveMinute?.initiatedCr).toBeCloseTo(250)
    expect(result.surge).toBeNull()
  })

  it('does not flag a surge below the minimum five-minute flow threshold', () => {
    const result = buildInstrumentFlowSurge('NIFTY', bullishFrames({ smallRecentFlow: true }), end)
    expect(result.fiveMinute?.initiatedCr).toBeCloseTo(75)
    expect(result.surge).toBeNull()
  })

  it('suppresses surge flags when most OI change is unclassified', () => {
    const result = buildInstrumentFlowSurge('NIFTY', bullishFrames({ addUnclassifiedLeg: true }), end)
    expect(result.fiveMinute?.readPct).toBeLessThan(50)
    expect(result.surge).toBeNull()
  })

  it('recognizes a bearish acceleration as bearish', () => {
    const bearish = bullishFrames().map((snapshot) => ({
      ...snapshot,
      legs: snapshot.legs.map((leg) => leg.strike === 25000
        ? { ...leg, ltp: 40 - leg.ltp, prevLtp: 40 - leg.prevLtp }
        : leg),
    }))
    const result = buildInstrumentFlowSurge('HDFCBANK', bearish, end)
    expect(result.fiveMinute?.initiatedCr).toBeCloseTo(-250)
    expect(result.fifteenMinute?.initiatedCr).toBeCloseTo(-500)
    expect(result.surge).toBe('bearish')
  })

  it('records an episode only after three consecutive captured surge readings', () => {
    const oneReading = bullishFrames()
    expect(findFlowSurgeEpisodes('NIFTY', oneReading)).toHaveLength(0)

    const twoReadings = [...oneReading, frame(-0.5, 1_020_000, 26)]
    expect(findFlowSurgeEpisodes('NIFTY', twoReadings)).toHaveLength(0)

    const continued = [...twoReadings, frame(-1, 1_040_000, 27)]
    const episodes = findFlowSurgeEpisodes('NIFTY', continued)
    expect(episodes).toHaveLength(1)
    expect(episodes[0]?.direction).toBe('bullish')
    expect(episodes[0]?.at).toBe(new Date(end + 60_000).toISOString())

    const sustained = [...continued, frame(-1.5, 1_060_000, 28)]
    expect(findFlowSurgeEpisodes('NIFTY', sustained)).toHaveLength(1)

    const lull = [...sustained]
    for (let step = 1; step <= 11; step += 1) {
      lull.push(frame(-1.5 - step / 2, 1_060_000, 28))
    }
    expect(findFlowSurgeEpisodes('NIFTY', lull)).toHaveLength(1)
  })
})
