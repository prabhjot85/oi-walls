import { buildOneWayFlowReadout, buildOneWayFlowReadoutSeries, type OneWayFlowCandidate, type OneWayFlowScanResult } from '../src/engine/oneWayFlow.js'
import { FLOW_INSTRUMENT_SYMBOLS } from '../src/types/market.js'
import {
  clearOneWaySetupEventsForSession, getOneWaySetupBackfilledSessions,
  getOneWaySetupHistory, getQuoteSnapshotExpiries, getQuoteSnapshotSessionDates, getQuoteSnapshotsForSession,
  markOneWaySetupSessionBackfilled, recordOneWaySetupObservation, setOneWaySetupEstimatedAlertTime,
} from './positioningDb.js'

const LIVE_CONFIRMATION_MS = 2 * 60_000
const MAX_CONFIRMATION_GAP_MS = 90_000

interface PendingConfirmation {
  direction: OneWayFlowCandidate['direction']
  setupType: OneWayFlowCandidate['setupType']
  startedAt: number
  lastAt: number
  confirmed: boolean
}

const pendingConfirmations = new Map<OneWayFlowCandidate['symbol'], PendingConfirmation>()

function recordCandidate(session: string, candidate: OneWayFlowCandidate, alertAt: string | null): boolean {
  const { created } = recordOneWaySetupObservation(session, candidate, alertAt)
  return created
}

function estimateHistoricalAlertTimes(
  session: string,
  symbol: OneWayFlowCandidate['symbol'],
  readouts: readonly OneWayFlowScanResult[],
): Map<string, string> {
  const alertTimes = new Map<string, string>()
  const episodes = new Map<string, { eventKey: string; lastAt: number }>()
  let pending: { direction: OneWayFlowCandidate['direction']; setupType: OneWayFlowCandidate['setupType']; eventKey: string; startedAt: number; lastAt: number } | null = null

  for (const { candidate } of readouts) {
    if (!candidate) {
      pending = null
      continue
    }
    const at = Date.parse(candidate.at)
    const episodeKey = `${candidate.direction}:${candidate.setupType}`
    const priorEpisode = episodes.get(episodeKey)
    const eventKey = priorEpisode && at > priorEpisode.lastAt && at - priorEpisode.lastAt <= 2 * 60_000
      ? priorEpisode.eventKey
      : `one-way-setup:${session}:${symbol}:${candidate.direction}:${candidate.setupType}:${candidate.at}`
    episodes.set(episodeKey, { eventKey, lastAt: at })

    if (!pending || pending.direction !== candidate.direction || pending.setupType !== candidate.setupType || at <= pending.lastAt || at - pending.lastAt > MAX_CONFIRMATION_GAP_MS) {
      pending = { direction: candidate.direction, setupType: candidate.setupType, eventKey, startedAt: at, lastAt: at }
      continue
    }
    pending.lastAt = at
    if (at - pending.startedAt >= LIVE_CONFIRMATION_MS && !alertTimes.has(pending.eventKey)) {
      alertTimes.set(pending.eventKey, candidate.at)
    }
  }
  return alertTimes
}

/** Called only after a new live recorder cycle; API polling never runs detection. */
export function recordLiveOneWaySetups(session: string): void {
  for (const symbol of FLOW_INSTRUMENT_SYMBOLS) {
    const expiry = getQuoteSnapshotExpiries(symbol, session)[0]
    const frames = getQuoteSnapshotsForSession(symbol, session, undefined, expiry)
    const { candidate } = buildOneWayFlowReadout(symbol, frames)
    const candidateAt = candidate ? Date.parse(candidate.at) : Number.NaN
    if (!candidate || Date.now() - candidateAt > MAX_CONFIRMATION_GAP_MS) {
      pendingConfirmations.delete(symbol)
      continue
    }

    const pending = pendingConfirmations.get(symbol)
    if (!pending || pending.direction !== candidate.direction || pending.setupType !== candidate.setupType || candidateAt <= pending.lastAt
      || candidateAt - pending.lastAt > MAX_CONFIRMATION_GAP_MS) {
      pendingConfirmations.set(symbol, { direction: candidate.direction, setupType: candidate.setupType, startedAt: candidateAt, lastAt: candidateAt, confirmed: false })
      continue
    }

    pending.lastAt = candidateAt
    if (!pending.confirmed && candidateAt - pending.startedAt >= LIVE_CONFIRMATION_MS) pending.confirmed = true
    if (pending.confirmed) recordCandidate(session, candidate, candidate.at)
  }
}

/** One-time historical pass. Stored episodes are then replayed without rerunning detection. */
export function backfillOneWaySetupSession(session: string, force = false): { session: string; snapshots: number; observations: number; episodes: number; skipped: boolean } {
  if (!force && getOneWaySetupBackfilledSessions().includes(session)) {
    return { session, snapshots: 0, observations: 0, episodes: 0, skipped: true }
  }

  clearOneWaySetupEventsForSession(session)
  let snapshots = 0
  let observations = 0
  let episodes = 0
  for (const symbol of FLOW_INSTRUMENT_SYMBOLS) {
    const expiry = getQuoteSnapshotExpiries(symbol, session)[0]
    const frames = getQuoteSnapshotsForSession(symbol, session, undefined, expiry)
    snapshots += frames.length
    const readouts = buildOneWayFlowReadoutSeries(symbol, frames)
    const estimatedAlertTimes = estimateHistoricalAlertTimes(session, symbol, readouts)
    for (const { candidate } of readouts) {
      if (!candidate) continue
      observations += 1
      if (recordCandidate(session, candidate, null)) episodes += 1
    }
    for (const event of getOneWaySetupHistory(session).filter((item) => item.symbol === symbol)) {
      setOneWaySetupEstimatedAlertTime(event.eventKey, estimatedAlertTimes.get(event.eventKey) ?? null)
    }
  }
  markOneWaySetupSessionBackfilled(session, snapshots, episodes)
  return { session, snapshots, observations, episodes, skipped: false }
}

/** Backfills previous retained sessions once; never emits notifications for old setups. */
export function backfillMissingOneWaySetupSessions(currentSession: string): Array<ReturnType<typeof backfillOneWaySetupSession>> {
  const completed = new Set(getOneWaySetupBackfilledSessions())
  return getQuoteSnapshotSessionDates().filter((session) => session < currentSession && !completed.has(session))
    .map((session) => backfillOneWaySetupSession(session))
}
