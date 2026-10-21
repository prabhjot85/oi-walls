import { buildPositioningSnapshot } from './classify'
import type { RawOptionLeg, PositioningSnapshot } from '../types/options'

export interface TimeframeSnapshotInput {
  at: string
  spot: number
  legs: RawOptionLeg[]
}

export type RollingWindowKey = 'last_5m' | 'last_15m' | 'last_30m'

export interface WindowReading {
  verdict: PositioningSnapshot['verdict'] | null
  initiatedCr: number | null
  readPct: number
  matchedLegs: number
  totalLegs: number
}

const ROLLING_WINDOWS: { key: RollingWindowKey; minutes: number }[] = [
  { key: 'last_5m', minutes: 5 },
  { key: 'last_15m', minutes: 15 },
  { key: 'last_30m', minutes: 30 },
]

function findBaselineIndex(snapshots: readonly TimeframeSnapshotInput[], endpoint: number, minutes: number): number {
  const target = Date.parse(snapshots[endpoint].at) - minutes * 60_000
  let low = 0
  let high = endpoint
  let found = -1
  while (low <= high) {
    const middle = (low + high) >>> 1
    if (Date.parse(snapshots[middle].at) <= target) {
      found = middle
      low = middle + 1
    } else high = middle - 1
  }
  return found >= 0 && target - Date.parse(snapshots[found].at) <= 2 * 60_000 ? found : -1
}

export function getRollingWindowReading(
  snapshots: readonly TimeframeSnapshotInput[],
  endpoint: number,
  minutes: number,
): WindowReading {
  const current = snapshots[endpoint]
  if (!current) return { verdict: null, initiatedCr: null, readPct: 0, matchedLegs: 0, totalLegs: 0 }
  const baselineIndex = findBaselineIndex(snapshots, endpoint, minutes)
  if (baselineIndex < 0) return { verdict: null, initiatedCr: null, readPct: 0, matchedLegs: 0, totalLegs: current.legs.length }

  const previousLegs = new Map(snapshots[baselineIndex].legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
  let matchedLegs = 0
  const legs = current.legs.map((leg) => {
    const previous = previousLegs.get(`${leg.strike}:${leg.optionType}`)
    if (!previous) return { ...leg, comparisonAvailable: false }
    matchedLegs += 1
    return { ...leg, prevOi: previous.oi, prevLtp: previous.ltp, comparisonAvailable: true }
  })
  if (matchedLegs === 0) return { verdict: null, initiatedCr: null, readPct: 0, matchedLegs, totalLegs: current.legs.length }

  const result = buildPositioningSnapshot(legs, current.spot)
  return {
    verdict: result.verdict,
    initiatedCr: result.summary.initiatedCr,
    readPct: result.summary.readPct,
    matchedLegs,
    totalLegs: current.legs.length,
  }
}

export function getAllRollingWindowReadings(snapshots: readonly TimeframeSnapshotInput[], endpoint: number): Record<RollingWindowKey, WindowReading> {
  return Object.fromEntries(ROLLING_WINDOWS.map(({ key, minutes }) => [key, getRollingWindowReading(snapshots, endpoint, minutes)])) as Record<RollingWindowKey, WindowReading>
}
