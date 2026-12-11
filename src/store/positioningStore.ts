import { create } from 'zustand'
import type { PositioningSnapshot, RawOptionLeg } from '../types/options'
import { buildPositioningSnapshot } from '../engine/classify'
import { getMockOptionChain, MOCK_SPOT } from '../api/mock'
import { fetchIndstocksOptionChain } from '../api/indstocks'
import { INSTRUMENT_LABELS, isIndexSymbol, isInstrumentSymbol, MULTI_INDEX_CAPTURE_START_DATE, type InstrumentSymbol } from '../types/market'

interface PositioningStore {
  snapshot: PositioningSnapshot | null
  liveSnapshots: RecordedQuoteSnapshot[]
  availableSessions: string[]
  availableExpiries: string[]
  loading: boolean
  error: string | null
  useMock: boolean
  activeSymbol: InstrumentSymbol
  activeExpiry: string
  lastRefreshed: Date | null

  load: (symbol?: InstrumentSymbol, session?: string, expiry?: string) => Promise<void>
  setUseMock: (v: boolean) => void
  setActiveSymbol: (symbol: InstrumentSymbol) => void
  setActiveExpiry: (expiry: string) => void
}

export interface RecordedQuoteSnapshot {
  at: string
  spot: number
  futuresPrice?: number | null
  legs: RawOptionLeg[]
  expiry?: string
  source?: 'indstocks' | 'nse_eod'
  symbol?: InstrumentSymbol
}

async function getBackendArchive(symbol: InstrumentSymbol, since?: string, session?: string, closeOnly = false, expiry?: string): Promise<RecordedQuoteSnapshot[]> {
  await migrateLegacyArchive()
  const query = new URLSearchParams({ symbol })
  if (since) query.set('since', since)
  if (session) query.set('session', session)
  if (closeOnly) query.set('close', 'true')
  if (expiry) query.set('expiry', expiry)
  const response = await fetch(`/api/positioning/snapshots?${query}`)
  if (!response.ok) throw new Error('Could not load the backend positioning archive.')
  const body = await response.json() as { snapshots: RecordedQuoteSnapshot[] }
  // Before multi-index capture was added, unlabelled archive rows were NIFTY.
  // On the rollout day onward, the old timestamp-only database can contain mixed
  // indices, so only explicitly tagged rows are safe to show.
  return body.snapshots.filter((snapshot) => {
    if (snapshot.symbol) return snapshot.symbol === symbol
    const sessionDate = new Date(snapshot.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    return symbol === 'NIFTY' && sessionDate < MULTI_INDEX_CAPTURE_START_DATE
  })
}

async function getBackendExpiries(symbol: InstrumentSymbol): Promise<string[]> {
  const response = await fetch(`/api/positioning/expiries?symbol=${encodeURIComponent(symbol)}`, { cache: 'no-store' })
  if (!response.ok) throw new Error('Could not load available expiries.')
  const body = await response.json() as { expiries?: string[] }
  return body.expiries ?? []
}

async function getBackendSessions(symbol: InstrumentSymbol, expiry?: string): Promise<string[]> {
  await migrateLegacyArchive()
  const query = new URLSearchParams({ symbol })
  if (expiry) query.set('expiry', expiry)
  const response = await fetch(`/api/positioning/sessions?${query}`, { cache: 'no-store' })
  if (!response.ok) throw new Error('Could not load available positioning sessions.')
  const body = await response.json() as { sessions?: string[] }
  return (body.sessions ?? []).slice().sort()
}

async function migrateLegacyArchive(): Promise<void> {
  const marker = 'hedgewall-live-quotes:migrated:v1'
  if (localStorage.getItem(marker)) return
  const snapshots: RecordedQuoteSnapshot[] = []
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index)
    if (!key?.startsWith('hedgewall-live-quotes:') || key === marker) continue
    try {
      const compact = JSON.parse(localStorage.getItem(key) ?? '[]') as Array<{
        at: string
        spot: number
        legs: Array<[number, 'CE' | 'PE', number, number, number]>
      }>
      for (const item of compact) snapshots.push({
        at: item.at,
        spot: item.spot,
        legs: item.legs.map(([strike, optionType, oi, ltp, delta]) => ({
          strike, optionType, oi, prevOi: oi, ltp, prevLtp: ltp, delta,
        })),
      })
    } catch {
      // Ignore malformed local archive entries and continue importing valid days.
    }
  }
  if (!snapshots.length) {
    localStorage.setItem(marker, '1')
    return
  }
  const sessionDays = [...new Set(snapshots.map(({ at }) =>
    new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  ))].sort().slice(-2)
  const retained = snapshots.filter(({ at }) => sessionDays.includes(
    new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  ))
  const response = await fetch('/api/positioning/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshots: retained }),
  })
  if (response.ok) localStorage.setItem(marker, '1')
}

async function saveBackendSnapshot(snapshot: RecordedQuoteSnapshot): Promise<RecordedQuoteSnapshot[]> {
  const response = await fetch('/api/positioning/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshots: [snapshot] }),
  })
  if (!response.ok) throw new Error('Could not save the positioning snapshot to the backend database.')
  const session = new Date(snapshot.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  return getBackendArchive(snapshot.symbol ?? 'NIFTY', undefined, session, false, snapshot.expiry)
}

const USE_MOCK = import.meta.env.VITE_USE_MOCK !== 'false'
let latestLoadId = 0

export const usePositioningStore = create<PositioningStore>((set, get) => ({
  snapshot: null,
  liveSnapshots: [],
  availableSessions: [],
  availableExpiries: [],
  loading: false,
  error: null,
  useMock: USE_MOCK,
  activeSymbol: (() => {
    const saved = localStorage.getItem('hedgewall:index')
    return isInstrumentSymbol(saved) ? saved : 'NIFTY'
  })(),
  activeExpiry: localStorage.getItem(`hedgewall:expiry:${localStorage.getItem('hedgewall:index') ?? 'NIFTY'}`) ?? '',
  lastRefreshed: null,

  setUseMock: (v) => {
    latestLoadId += 1
    set({ useMock: v, snapshot: null, error: null, loading: false, lastRefreshed: null })
  },
  setActiveSymbol: (symbol) => {
    latestLoadId += 1
    localStorage.setItem('hedgewall:index', symbol)
    set({ activeSymbol: symbol, activeExpiry: localStorage.getItem(`hedgewall:expiry:${symbol}`) ?? '', snapshot: null, liveSnapshots: [], availableSessions: [], availableExpiries: [], error: null, loading: false, lastRefreshed: null })
  },
  setActiveExpiry: (expiry) => {
    latestLoadId += 1
    localStorage.setItem(`hedgewall:expiry:${get().activeSymbol}`, expiry)
    set({ activeExpiry: expiry, snapshot: null, liveSnapshots: [], availableSessions: [], error: null, loading: false, lastRefreshed: null })
  },

  load: async (requestedSymbol, requestedSession, expiry) => {
    const symbol = requestedSymbol ?? get().activeSymbol
    // Every load gets an id; a newer request (for example, selecting a replay
    // day while an auto-refresh is in flight) supersedes the older response.
    const requestId = ++latestLoadId
    set({ loading: true, error: null })
    try {
      let snapshot: PositioningSnapshot
      let archivedForSymbol: RecordedQuoteSnapshot[] | undefined
      let availableSessions: string[] = []
      let availableExpiries: string[] = []

      if (get().useMock) {
        const legs = getMockOptionChain()
        snapshot = buildPositioningSnapshot(legs, MOCK_SPOT)
      } else {
        const statusResponse = await fetch('/api/auth/status')
        const status = await statusResponse.json() as { provider?: string }
        availableExpiries = await getBackendExpiries(symbol)
        const requestedExpiry = expiry ?? (get().activeSymbol === symbol ? get().activeExpiry : '')
        let selectedExpiry = requestedExpiry && availableExpiries.includes(requestedExpiry)
          ? requestedExpiry : availableExpiries[0] ?? ''
        if (selectedExpiry && get().activeSymbol === symbol && selectedExpiry !== get().activeExpiry) {
          localStorage.setItem(`hedgewall:expiry:${symbol}`, selectedExpiry)
          set({ activeExpiry: selectedExpiry })
        }
        availableSessions = await getBackendSessions(symbol, selectedExpiry || undefined)
        const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
        // If a saved expiry has rolled off, use the nearest upcoming chain for
        // the live session automatically while retaining the saved choice for replay days.
        if (!requestedSession && !availableSessions.includes(today) && availableExpiries[0] && selectedExpiry !== availableExpiries[0]) {
          const upcomingSessions = await getBackendSessions(symbol, availableExpiries[0])
          if (upcomingSessions.includes(today)) {
            selectedExpiry = availableExpiries[0]
            availableSessions = upcomingSessions
            localStorage.setItem(`hedgewall:expiry:${symbol}`, selectedExpiry)
            set({ activeExpiry: selectedExpiry, liveSnapshots: [], snapshot: null })
          }
        }
        const session = requestedSession && availableSessions.includes(requestedSession)
          ? requestedSession
          : availableSessions.includes(today) ? today : availableSessions.at(-1) ?? ''
        const previous = get().activeSymbol === symbol && get().activeExpiry === selectedExpiry ? get().liveSnapshots : []
        const dateOf = (at: string) => new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
        const currentSessionRows = previous.filter((item) => dateOf(item.at) === session)
        // The cache can contain only the prior session's close, or a short
        // tail mistakenly loaded from that close onward. Use incremental fetch
        // only when cached rows include intraday history; otherwise fetch the
        // full session so replay does not appear to start near the close.
        const firstCachedTime = currentSessionRows[0]
          ? new Date(currentSessionRows[0].at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
          : ''
        const cacheHasIntradayHistory = currentSessionRows.length > 1 && firstCachedTime < '15:00'
        const since = cacheHasIntradayHistory ? currentSessionRows.at(-1)?.at : undefined
        const updates = session ? await getBackendArchive(symbol, since, session, false, selectedExpiry || undefined) : []
        const byTimestamp = new Map(previous.map((item) => [`${item.at}:${item.expiry ?? ''}`, item]))
        for (const item of updates) byTimestamp.set(`${item.at}:${item.expiry ?? ''}`, item)
        const previousSessionDate = availableSessions.filter((day) => day < session).at(-1)
        const hasCachedClose = previousSessionDate !== undefined && previous.some((item) => {
          if (dateOf(item.at) !== previousSessionDate || item.source === 'nse_eod') return false
          const time = new Date(item.at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
          return time >= '15:15' && time <= '15:30'
        })
        if (previousSessionDate && !hasCachedClose) {
          const closeRows = await getBackendArchive(symbol, undefined, previousSessionDate, true, selectedExpiry || undefined)
          for (const item of closeRows) byTimestamp.set(`${item.at}:${item.expiry ?? ''}`, item)
        }
        let archived = [...byTimestamp.values()].sort((a, b) => a.at.localeCompare(b.at))
        const retainedDays = new Set(availableSessions.slice(-5))
        archived = archived.filter(({ at }) => retainedDays.has(dateOf(at)))
        if (!archived.some((item) => dateOf(item.at) === session) && status.provider === 'indstocks') {
          if (isIndexSymbol(symbol)) {
            const live = await fetchIndstocksOptionChain(symbol)
            // The on-demand client fetches only the broker's nearest expiry.
            // Never write that chain under a selected next-expiry label.
            if (!selectedExpiry || live.expiry === selectedExpiry) {
              const saved = await saveBackendSnapshot({ at: new Date().toISOString(), spot: live.spot, legs: live.legs, expiry: live.expiry, source: 'indstocks', symbol })
              archived = [...archived, ...saved].sort((a, b) => a.at.localeCompare(b.at))
              availableSessions = [...new Set([...availableSessions, dateOf(saved.at(-1)!.at)])].sort()
            }
          }
        }
        if (!archived.length) {
          throw new Error(status.provider === 'indstocks'
            ? `No ${INSTRUMENT_LABELS[symbol]} snapshots are stored yet. The recorder will capture this instrument during market hours; refresh after its first snapshot.`
            : 'Import NSE historical CSV files or configure INDSTOCKS_TOKEN in .env.local to load market data.')
        }
        archivedForSymbol = archived
        const latest = archived.filter((item) => dateOf(item.at) === session).at(-1) ?? archived.at(-1)
        if (!latest) throw new Error(`No ${symbol} snapshots are stored yet. Restart the API server to apply index-specific storage; it will capture supported indexes during market hours.`)
        snapshot = buildPositioningSnapshot(latest.legs, latest.spot)
      }

      if (requestId !== latestLoadId) return
      set({ snapshot, ...(archivedForSymbol ? { liveSnapshots: archivedForSymbol, availableSessions, availableExpiries } : {}), loading: false, lastRefreshed: new Date() })
    } catch (e) {
      if (requestId !== latestLoadId) return
      const responseMessage =
        typeof e === 'object' && e !== null && 'response' in e
          ? ((e as { response?: { status?: number; data?: { message?: string; error?: string } } }).response?.data?.message
            ?? (e as { response?: { status?: number; data?: { message?: string; error?: string } } }).response?.data?.error
            ?? ((e as { response?: { status?: number } }).response?.status === 429 ? 'INDstocks rate limit reached. Live refresh will retry shortly.' : undefined))
          : undefined
      set({
        error: responseMessage ?? (e instanceof Error ? e.message : 'Unknown error'),
        loading: false,
      })
    }
  },
}))
