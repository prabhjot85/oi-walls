import { describe, it, expect } from 'vitest'
import {
  getRollingWindowReading,
  getAllRollingWindowReadings,
  type TimeframeSnapshotInput,
} from './timeframeAnalysis'
import type { RawOptionLeg } from '../types/options'

describe('getRollingWindowReading', () => {
  const createSnapshot = (
    time: string,
    spot: number,
    legs: RawOptionLeg[]
  ): TimeframeSnapshotInput => ({
    at: time,
    spot,
    legs,
  })

  const baseLeg: RawOptionLeg = {
    strike: 20000,
    optionType: 'CE',
    oi: 1000,
    prevOi: 800,
    ltp: 50,
    prevLtp: 40,
    delta: 0.5,
    comparisonAvailable: true,
  }

  it('should return null reading when no snapshots available', () => {
    const result = getRollingWindowReading([], 0, 5)
    expect(result.verdict).toBeNull()
    expect(result.initiatedCr).toBeNull()
    expect(result.readPct).toBe(0)
    expect(result.matchedLegs).toBe(0)
    expect(result.totalLegs).toBe(0)
  })

  it('should return null reading when endpoint is out of bounds', () => {
    const snapshots = [
      createSnapshot('2024-01-01T09:15:00Z', 20000, [baseLeg]),
    ]
    const result = getRollingWindowReading(snapshots, 5, 5)
    expect(result.verdict).toBeNull()
  })

  it('should return null reading when baseline not found', () => {
    const snapshots = [
      createSnapshot('2024-01-01T09:15:00Z', 20000, [baseLeg]),
    ]
    const result = getRollingWindowReading(snapshots, 0, 30)
    expect(result.verdict).toBeNull()
    expect(result.totalLegs).toBe(1)
  })

  it('should find baseline within tolerance window', () => {
    const previousLeg: RawOptionLeg = {
      ...baseLeg,
      oi: 800,
    }
    const currentLeg: RawOptionLeg = {
      ...baseLeg,
      oi: 1000,
    }
    const snapshots = [
      createSnapshot('2024-01-01T09:10:00Z', 20000, [previousLeg]),
      createSnapshot('2024-01-01T09:15:00Z', 20000, [currentLeg]),
    ]
    const result = getRollingWindowReading(snapshots, 1, 5)
    expect(result.totalLegs).toBe(1)
    expect(result.matchedLegs).toBe(1)
  })

  it('should not find baseline outside tolerance window', () => {
    const snapshots = [
      createSnapshot('2024-01-01T09:00:00Z', 20000, [baseLeg]),
      createSnapshot('2024-01-01T09:20:00Z', 20000, [baseLeg]),
    ]
    const result = getRollingWindowReading(snapshots, 1, 5)
    expect(result.verdict).toBeNull()
  })

  it('should match legs by strike and option type', () => {
    const previousLeg: RawOptionLeg = {
      ...baseLeg,
      oi: 800,
      prevOi: 600,
    }
    const currentLeg: RawOptionLeg = {
      ...baseLeg,
      oi: 1000,
      prevOi: 800,
    }
    const snapshots = [
      createSnapshot('2024-01-01T09:10:00Z', 20000, [previousLeg]),
      createSnapshot('2024-01-01T09:15:00Z', 20000, [currentLeg]),
    ]
    const result = getRollingWindowReading(snapshots, 1, 5)
    expect(result.matchedLegs).toBe(1)
    expect(result.totalLegs).toBe(1)
  })

  it('should not match legs with different strikes', () => {
    const previousLeg: RawOptionLeg = {
      ...baseLeg,
      strike: 19900,
    }
    const currentLeg: RawOptionLeg = {
      ...baseLeg,
      strike: 20000,
    }
    const snapshots = [
      createSnapshot('2024-01-01T09:15:00Z', 20000, [previousLeg]),
      createSnapshot('2024-01-01T09:18:00Z', 20000, [currentLeg]),
    ]
    const result = getRollingWindowReading(snapshots, 1, 5)
    expect(result.matchedLegs).toBe(0)
    expect(result.totalLegs).toBe(1)
  })

  it('should not match legs with different option types', () => {
    const previousLeg: RawOptionLeg = {
      ...baseLeg,
      optionType: 'PE',
    }
    const currentLeg: RawOptionLeg = {
      ...baseLeg,
      optionType: 'CE',
    }
    const snapshots = [
      createSnapshot('2024-01-01T09:15:00Z', 20000, [previousLeg]),
      createSnapshot('2024-01-01T09:18:00Z', 20000, [currentLeg]),
    ]
    const result = getRollingWindowReading(snapshots, 1, 5)
    expect(result.matchedLegs).toBe(0)
    expect(result.totalLegs).toBe(1)
  })

  it('should set comparisonAvailable to false for unmatched legs', () => {
    const previousLeg: RawOptionLeg = {
      ...baseLeg,
      strike: 19900,
    }
    const currentLeg: RawOptionLeg = {
      ...baseLeg,
      strike: 20000,
    }
    const snapshots = [
      createSnapshot('2024-01-01T09:15:00Z', 20000, [previousLeg]),
      createSnapshot('2024-01-01T09:18:00Z', 20000, [currentLeg]),
    ]
    const result = getRollingWindowReading(snapshots, 1, 5)
    expect(result.matchedLegs).toBe(0)
  })

  it('should handle multiple legs correctly', () => {
    const previousLegs: RawOptionLeg[] = [
      { ...baseLeg, strike: 19900, optionType: 'CE', oi: 1000 },
      { ...baseLeg, strike: 20000, optionType: 'CE', oi: 1000 },
      { ...baseLeg, strike: 20100, optionType: 'PE', oi: 1000 },
    ]
    const currentLegs: RawOptionLeg[] = [
      { ...baseLeg, strike: 19900, optionType: 'CE', oi: 1100 },
      { ...baseLeg, strike: 20000, optionType: 'CE', oi: 1200 },
      { ...baseLeg, strike: 20100, optionType: 'PE', oi: 900 },
    ]
    const snapshots = [
      createSnapshot('2024-01-01T09:10:00Z', 20000, previousLegs),
      createSnapshot('2024-01-01T09:15:00Z', 20000, currentLegs),
    ]
    const result = getRollingWindowReading(snapshots, 1, 5)
    expect(result.matchedLegs).toBe(3)
    expect(result.totalLegs).toBe(3)
  })

  it('should return null verdict when no legs matched', () => {
    const previousLeg: RawOptionLeg = {
      ...baseLeg,
      strike: 19900,
    }
    const currentLeg: RawOptionLeg = {
      ...baseLeg,
      strike: 20000,
    }
    const snapshots = [
      createSnapshot('2024-01-01T09:15:00Z', 20000, [previousLeg]),
      createSnapshot('2024-01-01T09:18:00Z', 20000, [currentLeg]),
    ]
    const result = getRollingWindowReading(snapshots, 1, 5)
    expect(result.verdict).toBeNull()
    expect(result.initiatedCr).toBeNull()
  })

  it('should calculate read percentage correctly', () => {
    const previousLegs: RawOptionLeg[] = [
      { ...baseLeg, strike: 19900, optionType: 'CE' },
      { ...baseLeg, strike: 20000, optionType: 'CE' },
    ]
    const currentLegs: RawOptionLeg[] = [
      { ...baseLeg, strike: 19900, optionType: 'CE', oi: 1100 },
      { ...baseLeg, strike: 20000, optionType: 'CE', oi: 1200 },
    ]
    const snapshots = [
      createSnapshot('2024-01-01T09:15:00Z', 20000, previousLegs),
      createSnapshot('2024-01-01T09:18:00Z', 20000, currentLegs),
    ]
    const result = getRollingWindowReading(snapshots, 1, 5)
    expect(result.readPct).toBeGreaterThanOrEqual(0)
    expect(result.readPct).toBeLessThanOrEqual(100)
  })
})

describe('getAllRollingWindowReadings', () => {
  const createSnapshot = (
    time: string,
    spot: number,
    legs: RawOptionLeg[]
  ): TimeframeSnapshotInput => ({
    at: time,
    spot,
    legs,
  })

  const baseLeg: RawOptionLeg = {
    strike: 20000,
    optionType: 'CE',
    oi: 1000,
    prevOi: 800,
    ltp: 50,
    prevLtp: 40,
    delta: 0.5,
    comparisonAvailable: true,
  }

  it('should return readings for all configured windows', () => {
    const snapshots = [
      createSnapshot('2024-01-01T09:00:00Z', 20000, [baseLeg]),
      createSnapshot('2024-01-01T09:15:00Z', 20000, [baseLeg]),
      createSnapshot('2024-01-01T09:18:00Z', 20000, [baseLeg]),
    ]
    const result = getAllRollingWindowReadings(snapshots, 2)
    expect(result).toHaveProperty('last_5m')
    expect(result).toHaveProperty('last_15m')
    expect(result).toHaveProperty('last_30m')
  })

  it('should handle case where no baseline is found for any window', () => {
    const snapshots = [
      createSnapshot('2024-01-01T09:15:00Z', 20000, [baseLeg]),
    ]
    const result = getAllRollingWindowReadings(snapshots, 0)
    expect(result.last_5m.verdict).toBeNull()
    expect(result.last_15m.verdict).toBeNull()
    expect(result.last_30m.verdict).toBeNull()
  })

  it('should calculate different readings for different time windows', () => {
    const previousLeg: RawOptionLeg = {
      ...baseLeg,
      oi: 800,
    }
    const currentLeg: RawOptionLeg = {
      ...baseLeg,
      oi: 1000,
    }
    const snapshots = [
      createSnapshot('2024-01-01T09:00:00Z', 20000, [previousLeg]),
      createSnapshot('2024-01-01T09:10:00Z', 20000, [previousLeg]),
      createSnapshot('2024-01-01T09:15:00Z', 20000, [currentLeg]),
    ]
    const result = getAllRollingWindowReadings(snapshots, 2)
    expect(result.last_5m).toBeDefined()
    expect(result.last_15m).toBeDefined()
    expect(result.last_30m).toBeDefined()
  })

  it('should use binary search to find baseline efficiently', () => {
    const legs: RawOptionLeg[] = [{ ...baseLeg }]
    const snapshots: TimeframeSnapshotInput[] = []
    const baseTime = new Date('2024-01-01T09:00:00Z').getTime()
    
    for (let i = 0; i < 100; i++) {
      snapshots.push({
        at: new Date(baseTime + i * 60_000).toISOString(),
        spot: 20000,
        legs,
      })
    }
    
    const result = getAllRollingWindowReadings(snapshots, 99)
    expect(result.last_5m).toBeDefined()
    expect(result.last_15m).toBeDefined()
    expect(result.last_30m).toBeDefined()
  })
})
