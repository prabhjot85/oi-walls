import { create } from 'zustand'
import type { PositioningSnapshot, RawOptionLeg } from '../types/options'
import { buildPositioningSnapshot } from '../engine/classify'
import { getMockOptionChain, MOCK_SPOT } from '../api/mock'
import { fetchIndstocksOptionChain } from '../api/indstocks'
import { INSTRUMENT_LABELS, isIndexSymbol, isInstrumentSymbol, MULTI_INDEX_CAPTURE_START_DATE, type InstrumentSymbol } from '../types/market'

interface PositioningStore {
  snapshot: PositioningSnapshot | null
  liveSnapshots: RecordedQuoteSnapshot[]
  loading: boolean
  error: string | null
  useMock: boolean
  activeSymbol: InstrumentSymbol
  lastRefreshed: Date | null

  load: (symbol?: InstrumentSymbol) => Promise<void>
  setUseMock: (v: boolean) => void
  setActiveSymbol: (symbol: InstrumentSymbol) => void
}

export interface RecordedQuoteSnapshot {
  at: string
  spot: number
  legs: RawOptionLeg[]
  expiry?: string
  source?: 'indstocks' | 'nse_eod'
  symbol?: InstrumentSymbol
}

async function getBackendArchive(symbol: InstrumentSymbol, since?: string): Promise<RecordedQuoteSnapshot[]> {
  await migrateLegacyArchive()
  const query = new URLSearchParams({ symbol })
  if (since) query.set('since', since)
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
  return getBackendArchive(snapshot.symbol ?? 'NIFTY')
}

const USE_MOCK = import.meta.env.VITE_USE_MOCK !== 'false'
let latestLoadId = 0

export const usePositioningStore = create<PositioningStore>((set, get) => ({
  snapshot: null,
  liveSnapshots: [],
  loading: false,
  error: null,
  useMock: USE_MOCK,
  activeSymbol: (() => {
    const saved = localStorage.getItem('hedgewall:index')
    return isInstrumentSymbol(saved) ? saved : 'NIFTY'
  })(),
  lastRefreshed: null,

  setUseMock: (v) => {
    latestLoadId += 1
    set({ useMock: v, snapshot: null, error: null, loading: false, lastRefreshed: null })
  },
  setActiveSymbol: (symbol) => {
    latestLoadId += 1
    localStorage.setItem('hedgewall:index', symbol)
    set({ activeSymbol: symbol, snapshot: null, liveSnapshots: [], error: null, loading: false, lastRefreshed: null })
  },

  load: async (requestedSymbol) => {
    if (get().loading) return
    const symbol = requestedSymbol ?? get().activeSymbol
    const requestId = ++latestLoadId
    set({ loading: true, error: null })
    try {
      let snapshot: PositioningSnapshot
      let archivedForSymbol: RecordedQuoteSnapshot[] | undefined

      if (get().useMock) {
        const legs = getMockOptionChain()
        snapshot = buildPositioningSnapshot(legs, MOCK_SPOT)
      } else {
        const statusResponse = await fetch('/api/auth/status')
        const status = await statusResponse.json() as { provider?: string }
        const previous = get().activeSymbol === symbol ? get().liveSnapshots : []
        const updates = await getBackendArchive(symbol, previous.at(-1)?.at)
        const byTimestamp = new Map(previous.map((item) => [item.at, item]))
        for (const item of updates) byTimestamp.set(item.at, item)
        let archived = [...byTimestamp.values()].sort((a, b) => a.at.localeCompare(b.at))
        const sessionDate = (at: string) => new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
        const retainedDays = new Set([...new Set(archived.map(({ at }) => sessionDate(at)))].sort().slice(-5))
        archived = archived.filter(({ at }) => retainedDays.has(sessionDate(at)))
        if (!archived.length && status.provider === 'indstocks') {
          if (isIndexSymbol(symbol)) {
            const live = await fetchIndstocksOptionChain(symbol)
            archived = await saveBackendSnapshot({ at: new Date().toISOString(), spot: live.spot, legs: live.legs, expiry: live.expiry, source: 'indstocks', symbol })
          }
        }
        if (!archived.length) {
          throw new Error(status.provider === 'indstocks'
            ? `No ${INSTRUMENT_LABELS[symbol]} snapshots are stored yet. The recorder will capture this instrument during market hours; refresh after its first snapshot.`
            : 'Import NSE historical CSV files or configure INDSTOCKS_TOKEN in .env.local to load market data.')
        }
        archivedForSymbol = archived
        const latest = archived[archived.length - 1]
        if (!latest) throw new Error(`No ${symbol} snapshots are stored yet. Restart the API server to apply index-specific storage; it will capture supported indexes during market hours.`)
        snapshot = buildPositioningSnapshot(latest.legs, latest.spot)
      }

      if (requestId !== latestLoadId) return
      set({ snapshot, ...(archivedForSymbol ? { liveSnapshots: archivedForSymbol } : {}), loading: false, lastRefreshed: new Date() })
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
