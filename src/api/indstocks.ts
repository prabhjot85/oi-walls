import axios from 'axios'
import type { OptionType, RawOptionLeg } from '../types/options'

const BASE = '/api/indstocks'
const NIFTY_INDEX_ID = '40000001'
let expiryCache: { day: string; expiry: string } | null = null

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

async function fetchNearestNiftyExpiry(): Promise<string> {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  if (expiryCache?.day === today) return expiryCache.expiry
  try {
    const response = await axios.get<ApiEnvelope<string[]>>(`${BASE}/market/instruments/expiries`, {
      params: { underlying: 'NIFTY', segment: 'DERIVATIVE' },
    })
    const expiry = response.data.data.find((date) => date >= today)
    if (!expiry) throw new Error('INDstocks returned no upcoming NIFTY option expiry.')
    expiryCache = { day: today, expiry }
    return expiry
  } catch (error) {
    throwApiError(error)
  }
}

/** Fetch one NIFTY option chain using INDstocks' server-side authenticated API. */
export async function fetchIndstocksOptionChain(): Promise<{ spot: number; legs: RawOptionLeg[] }> {
  const expiry = await fetchNearestNiftyExpiry()
  let chain: OptionChain
  try {
    const response = await axios.get<ApiEnvelope<OptionChain>>(`${BASE}/market/option-chain`, {
      params: {
        exchange: 'NSE',
        segment: 'INDEX',
        'underlying-scrip': NIFTY_INDEX_ID,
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

  return { spot: chain.underlying_ltp, legs }
}
