import type { OptionType, RawOptionLeg } from '../src/types/options.js'
import { config, setIndstocksAuthState } from './config.js'
import { saveQuoteSnapshot } from './positioningDb.js'
import { isNseTradingDay } from '../src/utils/nseCalendar.js'

const NIFTY_INDEX_ID = '40000001'
let expiryCache: { day: string; expiry: string } | null = null
let recording = false

interface ApiEnvelope<T> {
  status?: string
  message?: string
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
  strikes: Record<string, { ce?: OptionLeg; pe?: OptionLeg }>
}

function indiaParts(date = new Date()): { day: string; time: string; weekday: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return { day: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}`, weekday: get('weekday') }
}

function isMarketOpen(): boolean {
  const { time, weekday } = indiaParts()
  return isNseTradingDay(new Date()) && !['Sat', 'Sun'].includes(weekday) && time >= '09:15' && time <= '15:40'
}

async function getExpiry(): Promise<string> {
  const { day } = indiaParts()
  if (expiryCache?.day === day) return expiryCache.expiry
  const response = await fetch(`${config.indstocks.baseUrl}/market/instruments/expiries?underlying=NIFTY&segment=DERIVATIVE`, {
    headers: { Authorization: config.indstocks.accessToken },
  })
  const body = await response.json() as ApiEnvelope<string[]>
  if (!response.ok || !body.data) throw new Error(body.message ?? `INDstocks expiry request failed (${response.status})`)
  const expiry = body.data.find((date) => date >= day)
  if (!expiry) throw new Error('INDstocks returned no upcoming NIFTY option expiry.')
  expiryCache = { day, expiry }
  return expiry
}

async function fetchChain(): Promise<{ spot: number; legs: RawOptionLeg[] }> {
  const expiry = await getExpiry()
  const params = new URLSearchParams({
    exchange: 'NSE', segment: 'INDEX', 'underlying-scrip': NIFTY_INDEX_ID,
    expiry, strike_count: '30',
  })
  const response = await fetch(`${config.indstocks.baseUrl}/market/option-chain?${params}`, {
    headers: { Authorization: config.indstocks.accessToken },
  })
  const body = await response.json() as ApiEnvelope<OptionChain>
  if (!response.ok || !body.data?.strikes) throw new Error(body.message ?? `INDstocks option-chain request failed (${response.status})`)

  const legs: RawOptionLeg[] = []
  for (const [strikeText, pair] of Object.entries(body.data.strikes)) {
    const strike = Number(strikeText)
    for (const [optionType, leg] of [['CE', pair.ce], ['PE', pair.pe]] as const) {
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
  if (!legs.length) throw new Error('INDstocks returned an empty NIFTY option chain.')
  return { spot: body.data.underlying_ltp, legs }
}

async function capture(): Promise<void> {
  if (recording || !config.indstocks.accessToken || !isMarketOpen()) return
  recording = true
  try {
    const chain = await fetchChain()
    saveQuoteSnapshot({ at: new Date().toISOString(), ...chain })
    setIndstocksAuthState('valid')
    console.log(`Recorded NIFTY option-chain snapshot at ${indiaParts().time} IST`)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error'
    if (/access_token|token.*(?:incorrect|expired|revoked)|re-authenticate/i.test(message)) {
      setIndstocksAuthState('invalid')
    }
    console.error('NIFTY snapshot capture failed:', message)
  } finally {
    recording = false
  }
}

export function capturePositioningNow(): void {
  void capture()
}

export function startPositioningRecorder(): void {
  if (!config.indstocks.accessToken) {
    console.log('NIFTY backend recorder is idle; set INDSTOCKS_TOKEN to enable it.')
    return
  }
  void capture()
  const delay = 60_000 - (Date.now() % 60_000)
  setTimeout(() => {
    void capture()
    setInterval(() => void capture(), 60_000)
  }, delay).unref()
  console.log('NIFTY backend recorder enabled (one snapshot per minute, 09:15–15:40 IST on trading days).')
}
