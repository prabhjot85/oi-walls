import axios from 'axios'
import type { OptionType, RawOptionLeg } from '../types/options'
import type { IndexSymbol } from '../types/market'

const BASE = '/api/indstocks'
const NIFTY_INDEX_ID = '40000001'
const INDEX_ALIASES: Record<IndexSymbol, { underlying: string; exchange: 'NSE' | 'BSE'; names: string[] }> = {
  NIFTY: { underlying: 'NIFTY', exchange: 'NSE', names: ['NIFTY 50', 'NIFTY'] },
  BANKNIFTY: { underlying: 'BANKNIFTY', exchange: 'NSE', names: ['NIFTY BANK', 'BANKNIFTY', 'BANK NIFTY'] },
  SENSEX: { underlying: 'SENSEX', exchange: 'BSE', names: ['SENSEX', 'BSE SENSEX'] },
}
const expiryCache = new Map<IndexSymbol, { day: string; expiry: string }>()
let indexIdsCache: Promise<Map<string, string>> | null = null

interface ApiEnvelope<T> {
  status?: string
  message?: string
  debug_info?: string
  data: T
}

interface OptionLeg {
  last_price: number
  previous_close_price: number
  oi: number
  previous_oi: number
  volume?: number
  top_bid_price?: number
  top_ask_price?: number
  iv?: number
  greeks: { delta: number; gamma?: number }
}

interface OptionChain {
  underlying_ltp: number
  expiry: string
  strikes: Record<string, { ce?: OptionLeg; pe?: OptionLeg }>
}

function throwApiError(error: unknown): never {
  if (axios.isAxiosError(error)) {
    const body = error.response?.data as { message?: string; debug_info?: string; error?: string } | undefined
    const detail = [body?.message, body?.debug_info, body?.error].filter(Boolean).join(': ')
    if (detail) throw new Error(detail)
  }
  throw error
}

async function fetchIndexIds(): Promise<Map<string, string>> {
  if (!indexIdsCache) {
    indexIdsCache = axios.get<string>(`${BASE}/market/instruments`, { params: { source: 'index' } })
      .then(({ data }) => {
        const rows = String(data).replace(/^\uFEFF/, '').split(/\r?\n/).slice(1)
        return new Map(rows.flatMap((row) => {
          const [exchange, name, securityId] = row.split(',').map((part) => part.trim())
          return exchange && name && securityId ? [[`${exchange}:${name.toUpperCase()}`, securityId] as const] : []
        }))
      }).catch((error) => { indexIdsCache = null; throwApiError(error) })
  }
  return indexIdsCache
}

async function getUnderlyingId(symbol: IndexSymbol): Promise<string> {
  if (symbol === 'NIFTY') return NIFTY_INDEX_ID
  const { exchange, names } = INDEX_ALIASES[symbol]
  const ids = await fetchIndexIds()
  for (const name of names) {
    const id = ids.get(`${exchange}:${name}`)
    if (id) return id
  }
  throw new Error(`INDstocks index master did not include ${symbol} (${exchange}).`)
}

async function fetchNearestExpiry(symbol: IndexSymbol): Promise<string> {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const cached = expiryCache.get(symbol)
  if (cached?.day === today) return cached.expiry
  try {
    const response = await axios.get<ApiEnvelope<string[]>>(`${BASE}/market/instruments/expiries`, {
      params: { underlying: INDEX_ALIASES[symbol].underlying, segment: 'DERIVATIVE' },
    })
    const expiry = response.data.data.find((date) => date >= today)
    if (!expiry) throw new Error(`INDstocks returned no upcoming ${symbol} option expiry.`)
    expiryCache.set(symbol, { day: today, expiry })
    return expiry
  } catch (error) {
    throwApiError(error)
  }
}

/** Fetch one supported index option chain using INDstocks' server-side authenticated API. */
export async function fetchIndstocksOptionChain(symbol: IndexSymbol = 'NIFTY'): Promise<{ spot: number; legs: RawOptionLeg[]; expiry: string }> {
  const expiry = await fetchNearestExpiry(symbol)
  let chain: OptionChain
  try {
    const response = await axios.get<ApiEnvelope<OptionChain>>(`${BASE}/market/option-chain`, {
      params: {
        exchange: INDEX_ALIASES[symbol].exchange,
        segment: 'INDEX',
        'underlying-scrip': await getUnderlyingId(symbol),
        expiry,
        strike_count: 30,
      },
    })
    chain = response.data.data
  } catch (error) {
    throwApiError(error)
  }

  const legs: RawOptionLeg[] = []
  for (const [strikeText, pair] of Object.entries(chain.strikes)) {
    const strike = Number(strikeText)
    for (const [optionType, leg] of [
      ['CE', pair.ce],
      ['PE', pair.pe],
    ] as const) {
      if (!leg) continue
      const comparisonAvailable = Number.isFinite(leg.previous_oi) && Number.isFinite(leg.previous_close_price)
      legs.push({
        strike,
        optionType: optionType as OptionType,
        oi: leg.oi,
        prevOi: comparisonAvailable ? leg.previous_oi : leg.oi,
        ltp: leg.last_price,
        prevLtp: comparisonAvailable ? leg.previous_close_price : leg.last_price,
        delta: leg.greeks.delta,
        gamma: leg.greeks.gamma,
        iv: leg.iv,
        volume: leg.volume,
        bid: leg.top_bid_price,
        ask: leg.top_ask_price,
        comparisonAvailable,
      })
    }
  }

  return { spot: chain.underlying_ltp, legs, expiry: chain.expiry || expiry }
}
