import { create } from 'zustand'
import type { PositioningSnapshot, RawOptionLeg } from '../types/options'
import { buildPositioningSnapshot } from '../engine/classify'
import { getMockOptionChain, MOCK_SPOT } from '../api/mock'
import { fetchIndstocksOptionChain } from '../api/indstocks'

interface PositioningStore {
  snapshot: PositioningSnapshot | null
  liveSnapshots: RecordedQuoteSnapshot[]
  loading: boolean
  error: string | null
  useMock: boolean
  lastRefreshed: Date | null

  load: () => Promise<void>
  setUseMock: (v: boolean) => void
}

export interface RecordedQuoteSnapshot {
  at: string
  spot: number
  legs: RawOptionLeg[]
  source?: 'indstocks' | 'nse_eod'
}

async function getBackendArchive(): Promise<RecordedQuoteSnapshot[]> {
  await migrateLegacyArchive()
  const response = await fetch('/api/positioning/snapshots')
  if (!response.ok) throw new Error('Could not load the backend positioning archive.')
  const body = await response.json() as { snapshots: RecordedQuoteSnapshot[] }
  return body.snapshots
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
  return getBackendArchive()
}

const USE_MOCK = import.meta.env.VITE_USE_MOCK !== 'false'

export const usePositioningStore = create<PositioningStore>((set, get) => ({
  snapshot: null,
  liveSnapshots: [],
  loading: false,
  error: null,
  useMock: USE_MOCK,
  lastRefreshed: null,

  setUseMock: (v) => set({ useMock: v, snapshot: null, error: null, lastRefreshed: null }),

  load: async () => {
    if (get().loading) return
    set({ loading: true, error: null })
    try {
      let snapshot: PositioningSnapshot

      if (get().useMock) {
        const legs = getMockOptionChain()
        snapshot = buildPositioningSnapshot(legs, MOCK_SPOT)
      } else {
        const statusResponse = await fetch('/api/auth/status')
        const status = await statusResponse.json() as { provider?: string }
        let archived = await getBackendArchive()
        if (!archived.length && status.provider === 'indstocks') {
          const live = await fetchIndstocksOptionChain()
          archived = await saveBackendSnapshot({ at: new Date().toISOString(), spot: live.spot, legs: live.legs, source: 'indstocks' })
        }
        if (!archived.length) {
          throw new Error(status.provider === 'indstocks'
            ? 'No quote snapshots are stored yet. The backend recorder retries until 15:40 IST on trading days.'
            : 'Import NSE historical CSV files or configure INDSTOCKS_TOKEN in .env.local to load market data.')
        }
        set({ liveSnapshots: archived })
        const latest = archived[archived.length - 1]
        if (!latest) throw new Error('No quote snapshots are stored yet. The backend recorder retries until 15:40 IST on trading days.')
        snapshot = buildPositioningSnapshot(latest.legs, latest.spot)
      }

      set({ snapshot, loading: false, lastRefreshed: new Date() })
    } catch (e) {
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
