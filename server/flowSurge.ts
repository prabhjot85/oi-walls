import { buildSinceOpenFlowSeries, subtractSinceOpenFlows } from '../src/engine/sinceOpenFlow.js'
import type { StoredQuoteSnapshot } from './positioningDb.js'
import { INSTRUMENT_LABELS, type InstrumentSymbol } from '../src/types/market.js'

export interface FlowWindowReading {
  initiatedCr: number
  readPct: number
  matchedLegs: number
  totalLegs: number
}

export interface InstrumentFlowSurge {
  symbol: InstrumentSymbol
  label: string
  status: 'waiting' | 'warming' | 'ready' | 'stale'
  at: string | null
  expiry: string | null
  spot: number | null
  oneMinute: FlowWindowReading | null
  fiveMinute: FlowWindowReading | null
  fifteenMinute: FlowWindowReading | null
  priorFiveMinute: FlowWindowReading | null
  impulseCr: number | null
  surge: 'bullish' | 'bearish' | null
}

export interface FlowSurgeEpisode {
  eventKey: string
  symbol: InstrumentSymbol
  sessionDate: string
  at: string
  direction: 'bullish' | 'bearish'
  expiry: string
  spot: number
  fiveMinuteCr: number
  priorFiveMinuteCr: number
  fifteenMinuteCr: number
  readPct: number
}

const BASELINE_TOLERANCE_MS = 2 * 60_000
const MIN_SURGE_FLOW_CR = 100
const SURGE_MULTIPLIER = 1.5
const MIN_READ_PCT = 50
const SURGE_CONFIRM_READINGS = 3
// At a 30-second capture cadence, require a 15-minute lull before a later
// burst in the same direction becomes a new episode. Opposite surges still
// need three consecutive reads and can turn the episode sooner.
const SURGE_CLEAR_READINGS = 30

function sessionDate(at: string): string {
  return new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

function advancePendingSurge(pending: { direction: 'bullish' | 'bearish'; count: number } | null, direction: 'bullish' | 'bearish') {
  return pending?.direction === direction ? { direction, count: pending.count + 1 } : { direction, count: 1 }
}

function readingBetween(current: StoredQuoteSnapshot, baseline: StoredQuoteSnapshot, snapshots: StoredQuoteSnapshot[], flows: ReturnType<typeof buildSinceOpenFlowSeries>): FlowWindowReading | null {
  if (current.expiry || baseline.expiry) {
    if (!current.expiry || !baseline.expiry || current.expiry !== baseline.expiry) return null
  } else if (sessionDate(current.at) !== sessionDate(baseline.at)) {
    // Legacy captures did not persist expiry. The recorder cached the chosen
    // expiry for each India session, so same-session comparisons remain valid.
    return null
  }
  const currentIndex = snapshots.indexOf(current)
  const baselineIndex = snapshots.indexOf(baseline)
  if (currentIndex <= baselineIndex || baselineIndex < 0) return null
  for (let index = baselineIndex + 1; index <= currentIndex; index += 1) {
    if (Date.parse(snapshots[index]!.at) - Date.parse(snapshots[index - 1]!.at) > BASELINE_TOLERANCE_MS) return null
  }
  const end = flows[currentIndex]
  const start = flows[baselineIndex]
  if (!end || !start) return null
  const summary = subtractSinceOpenFlows(end, start)
  const baselineKeys = new Set(baseline.legs.map((leg) => `${leg.strike}:${leg.optionType}`))
  const matchedLegs = current.legs.filter((leg) => baselineKeys.has(`${leg.strike}:${leg.optionType}`)).length
  if (!matchedLegs) return null
  return { initiatedCr: summary.initiatedCr, readPct: summary.readPct, matchedLegs, totalLegs: current.legs.length }
}

function atOrBefore(snapshots: StoredQuoteSnapshot[], targetAt: number): StoredQuoteSnapshot | null {
  const candidate = snapshots.reduce<StoredQuoteSnapshot | null>((closest, snapshot) =>
    Date.parse(snapshot.at) <= targetAt && (!closest || Date.parse(snapshot.at) > Date.parse(closest.at)) ? snapshot : closest, null)
  return candidate && targetAt - Date.parse(candidate.at) <= BASELINE_TOLERANCE_MS ? candidate : null
}

export function buildInstrumentFlowSurge(symbol: InstrumentSymbol, snapshots: StoredQuoteSnapshot[], now = Date.now()): InstrumentFlowSurge {
  const latest = snapshots.at(-1)
  const base = {
    symbol,
    label: INSTRUMENT_LABELS[symbol],
    at: latest?.at ?? null,
    expiry: latest?.expiry ?? null,
    spot: latest?.spot ?? null,
  }
  if (!latest) return {
    ...base, status: 'waiting', oneMinute: null, fiveMinute: null, fifteenMinute: null,
    priorFiveMinute: null, impulseCr: null, surge: null,
  }

  // Ignore snapshots captured after the server's evaluation time, useful in replay tests.
  const visibleSnapshots = snapshots.filter((snapshot) => Date.parse(snapshot.at) <= now)
  const current = visibleSnapshots.at(-1)
  if (!current) return {
    ...base, status: 'waiting', oneMinute: null, fiveMinute: null, fifteenMinute: null,
    priorFiveMinute: null, impulseCr: null, surge: null,
  }

  const openingIndex = visibleSnapshots.findIndex((snapshot) => sessionDate(snapshot.at) === sessionDate(current.at))
  const flowSeries = buildSinceOpenFlowSeries(visibleSnapshots, Math.max(0, openingIndex))
  const baseline = (minutesAgo: number) => atOrBefore(visibleSnapshots, Date.parse(current.at) - minutesAgo * 60_000)
  const one = baseline(1)
  const five = baseline(5)
  const ten = baseline(10)
  const fifteen = baseline(15)
  const oneMinute = one ? readingBetween(current, one, visibleSnapshots, flowSeries) : null
  const fiveMinute = five ? readingBetween(current, five, visibleSnapshots, flowSeries) : null
  const fifteenMinute = fifteen ? readingBetween(current, fifteen, visibleSnapshots, flowSeries) : null
  const priorFiveMinute = five && ten ? readingBetween(five, ten, visibleSnapshots, flowSeries) : null
  const fresh = now - Date.parse(current.at) <= 90_000
  const impulseCr = fiveMinute && priorFiveMinute ? fiveMinute.initiatedCr - priorFiveMinute.initiatedCr : null
  const aligned = Boolean(fiveMinute && fifteenMinute
    && Math.sign(fiveMinute.initiatedCr) === Math.sign(fifteenMinute.initiatedCr)
    && Math.sign(fiveMinute.initiatedCr) !== 0)
  const adequatelyRead = Boolean(fiveMinute && fifteenMinute && priorFiveMinute
    && fiveMinute.readPct >= MIN_READ_PCT && fifteenMinute.readPct >= MIN_READ_PCT
    && priorFiveMinute.readPct >= MIN_READ_PCT)
  const surge = fresh && aligned && adequatelyRead && impulseCr !== null
    && Math.sign(impulseCr) === Math.sign(fiveMinute!.initiatedCr)
    && Math.abs(fiveMinute!.initiatedCr) >= MIN_SURGE_FLOW_CR
    && Math.abs(fiveMinute!.initiatedCr) >= Math.abs(priorFiveMinute!.initiatedCr) * SURGE_MULTIPLIER
    ? fiveMinute!.initiatedCr > 0 ? 'bullish' : 'bearish'
    : null

  return {
    ...base, at: current.at, expiry: current.expiry ?? null, spot: current.spot,
    status: !fresh ? 'stale' : fiveMinute && fifteenMinute ? 'ready' : 'warming',
    oneMinute, fiveMinute, fifteenMinute, priorFiveMinute, impulseCr,
    surge,
  }
}

/** Detect episode starts after three qualifying reads; use hysteresis to avoid repeat events. */
export function findFlowSurgeEpisodes(symbol: InstrumentSymbol, snapshots: StoredQuoteSnapshot[]): FlowSurgeEpisode[] {
  const sorted = [...snapshots].sort((a, b) => a.at.localeCompare(b.at))
  const episodes: FlowSurgeEpisode[] = []
  let active: 'bullish' | 'bearish' | null = null
  let pending: { direction: 'bullish' | 'bearish'; count: number } | null = null
  let inactiveReadings = 0

  for (let index = 0; index < sorted.length; index += 1) {
    const current = sorted[index]!
    const currentAt = Date.parse(current.at)
    const recent = sorted.slice(0, index + 1).filter((snapshot) => currentAt - Date.parse(snapshot.at) <= 20 * 60_000)
    const reading = buildInstrumentFlowSurge(symbol, recent, currentAt)
    if (!reading.surge) {
      pending = null
      if (active) {
        inactiveReadings += 1
        if (inactiveReadings >= SURGE_CLEAR_READINGS) {
          active = null
          inactiveReadings = 0
        }
      }
      continue
    }
    if (reading.surge === active) {
      inactiveReadings = 0
      pending = null
      continue
    }
    pending = advancePendingSurge(pending, reading.surge)
    if (pending.count < SURGE_CONFIRM_READINGS || !reading.at || reading.spot === null
      || !reading.fiveMinute || !reading.priorFiveMinute || !reading.fifteenMinute) continue

    const day = sessionDate(reading.at)
    const direction: 'bullish' | 'bearish' = reading.surge
    episodes.push({
      eventKey: `${symbol}:${direction}:${reading.at}`,
      symbol, sessionDate: day, at: reading.at, direction, expiry: reading.expiry ?? 'not recorded', spot: reading.spot,
      fiveMinuteCr: reading.fiveMinute.initiatedCr,
      priorFiveMinuteCr: reading.priorFiveMinute.initiatedCr,
      fifteenMinuteCr: reading.fifteenMinute.initiatedCr,
      readPct: Math.min(reading.fiveMinute.readPct, reading.fifteenMinute.readPct, reading.priorFiveMinute.readPct),
    })
    active = direction
    inactiveReadings = 0
    pending = null
  }
  return episodes
}
