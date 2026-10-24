import type { OptionType, RawOptionLeg } from '../src/types/options.js'
import { config, setIndstocksAuthState } from './config.js'
import { getQuoteSnapshotsSince, recordFlowSurgeEvent, saveQuoteSnapshot } from './positioningDb.js'
import { isNseTradingDay } from '../src/utils/nseCalendar.js'
import { FLOW_INSTRUMENT_SYMBOLS, INDEX_SYMBOLS, STOCK_SYMBOLS, type IndexSymbol, type StockSymbol } from '../src/types/market.js'
import { findFlowSurgeEpisodes } from './flowSurge.js'

const INDEX_CONFIG: Record<IndexSymbol, { underlying: string; exchange: 'NSE' | 'BSE'; indexNames: string[] }> = {
  NIFTY: { underlying: 'NIFTY', exchange: 'NSE', indexNames: ['NIFTY 50'] },
  BANKNIFTY: { underlying: 'BANKNIFTY', exchange: 'NSE', indexNames: ['NIFTY BANK', 'BANKNIFTY', 'BANK NIFTY'] },
  SENSEX: { underlying: 'SENSEX', exchange: 'BSE', indexNames: ['SENSEX', 'BSE SENSEX'] },
}
const expiryCache = new Map<IndexSymbol, { day: string; expiry: string }>()
let indexIdCache: Promise<Map<string, string>> | null = null
let equityIdCache: Promise<Map<string, string>> | null = null
const stockExpiryCache = new Map<StockSymbol, { day: string; expiry: string }>()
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
  expiry: string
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

function recordDetectedFlowSurges(now = Date.now()): void {
  const since = new Date(now - 20 * 60_000).toISOString()
  for (const symbol of FLOW_INSTRUMENT_SYMBOLS) {
    const snapshots = getQuoteSnapshotsSince(symbol, since)
    for (const event of findFlowSurgeEpisodes(symbol, snapshots)) {
      const recorded = recordFlowSurgeEvent(event)
      if (recorded) console.log(`Recorded ${event.direction} flow-surge event for ${symbol} at ${indiaParts(new Date(event.at)).time} IST`)
    }
  }
}

function isMarketOpen(): boolean {
  const { time, weekday } = indiaParts()
  return isNseTradingDay(new Date()) && !['Sat', 'Sun'].includes(weekday) && time >= '09:15' && time <= '15:40'
}

async function getIndexIds(): Promise<Map<string, string>> {
  if (!indexIdCache) {
    indexIdCache = fetch(`${config.indstocks.baseUrl}/market/instruments?source=index`, {
      headers: { Authorization: config.indstocks.accessToken },
    }).then(async (response) => {
      if (!response.ok) throw new Error(`INDstocks index master request failed (${response.status}).`)
      const csv = (await response.text()).replace(/^\uFEFF/, '')
      return new Map(csv.split(/\r?\n/).slice(1).flatMap((line) => {
        const [exchange, name, id] = line.split(',').map((part) => part.trim())
        return exchange && name && id ? [[`${exchange}:${name.toUpperCase()}`, id] as const] : []
      }))
    }).catch((error) => { indexIdCache = null; throw error })
  }
  return indexIdCache
}

async function getIndexId(symbol: IndexSymbol): Promise<string> {
  if (symbol === 'NIFTY') return '40000001'
  const { exchange, indexNames } = INDEX_CONFIG[symbol]
  const ids = await getIndexIds()
  for (const name of indexNames) {
    const id = ids.get(`${exchange}:${name}`)
    if (id) return id
  }
  throw new Error(`INDstocks index master did not include ${symbol} (${exchange}).`)
}

async function getExpiry(symbol: IndexSymbol): Promise<string> {
  const { day } = indiaParts()
  const cached = expiryCache.get(symbol)
  if (cached?.day === day) return cached.expiry
  const response = await fetch(`${config.indstocks.baseUrl}/market/instruments/expiries?underlying=${INDEX_CONFIG[symbol].underlying}&segment=DERIVATIVE`, {
    headers: { Authorization: config.indstocks.accessToken },
  })
  const body = await response.json() as ApiEnvelope<string[]>
  if (!response.ok || !body.data) throw new Error(body.message ?? `INDstocks expiry request failed (${response.status})`)
  const expiry = body.data.find((date) => date >= day)
  if (!expiry) throw new Error(`INDstocks returned no upcoming ${symbol} option expiry.`)
  expiryCache.set(symbol, { day, expiry })
  return expiry
}

async function getEquityIds(): Promise<Map<string, string>> {
  if (!equityIdCache) {
    equityIdCache = fetch(`${config.indstocks.baseUrl}/market/instruments?source=equity`, {
      headers: { Authorization: config.indstocks.accessToken },
    }).then(async (response) => {
      if (!response.ok) throw new Error(`INDstocks equity master request failed (${response.status}).`)
      const rows = (await response.text()).replace(/^\uFEFF/, '').split(/\r?\n/)
      const headers = rows[0]?.split(',').map((part) => part.trim().toUpperCase()) ?? []
      const col = (name: string) => headers.indexOf(name)
      const ids = new Map<string, string>()
      for (const row of rows.slice(1)) {
        const values = row.split(',').map((part) => part.trim())
        const exchange = values[col('EXCH')]
        const id = values[col('SECURITY_ID')]
        const symbol = values[col('SYMBOL_NAME')] || values[col('TRADING_SYMBOL')]
        if (exchange === 'NSE' && id && symbol && STOCK_SYMBOLS.includes(symbol as StockSymbol)) ids.set(symbol, id)
      }
      return ids
    }).catch((error) => { equityIdCache = null; throw error })
  }
  return equityIdCache
}

async function getStockExpiry(symbol: StockSymbol): Promise<string> {
  const { day } = indiaParts()
  const cached = stockExpiryCache.get(symbol)
  if (cached?.day === day) return cached.expiry
  const response = await fetch(`${config.indstocks.baseUrl}/market/instruments/expiries?underlying=${symbol}&segment=DERIVATIVE`, {
    headers: { Authorization: config.indstocks.accessToken },
  })
  const body = await response.json() as ApiEnvelope<string[]>
  if (!response.ok || !body.data) throw new Error(body.message ?? `INDstocks ${symbol} expiry request failed (${response.status})`)
  const expiry = body.data.find((date) => date >= day)
  if (!expiry) throw new Error(`INDstocks returned no upcoming monthly ${symbol} option expiry.`)
  stockExpiryCache.set(symbol, { day, expiry })
  return expiry
}

async function fetchChain(symbol: IndexSymbol): Promise<{ spot: number; legs: RawOptionLeg[]; expiry: string }> {
  const expiry = await getExpiry(symbol)
  const { exchange } = INDEX_CONFIG[symbol]
  const params = new URLSearchParams({
    exchange, segment: 'INDEX', 'underlying-scrip': await getIndexId(symbol),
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
  if (!legs.length) throw new Error(`INDstocks returned an empty ${symbol} option chain.`)
  return { spot: body.data.underlying_ltp, legs, expiry: body.data.expiry || expiry }
}

async function fetchStockChain(symbol: StockSymbol): Promise<{ spot: number; legs: RawOptionLeg[]; expiry: string }> {
  const [expiry, equityIds] = await Promise.all([getStockExpiry(symbol), getEquityIds()])
  const underlyingId = equityIds.get(symbol)
  if (!underlyingId) throw new Error(`INDstocks NSE equity master did not include ${symbol}.`)
  const params = new URLSearchParams({ exchange: 'NSE', segment: 'EQUITY', 'underlying-scrip': underlyingId, expiry, strike_count: '30' })
  const response = await fetch(`${config.indstocks.baseUrl}/market/option-chain?${params}`, {
    headers: { Authorization: config.indstocks.accessToken },
  })
  const body = await response.json() as ApiEnvelope<OptionChain>
  if (!response.ok || !body.data?.strikes) throw new Error(body.message ?? `INDstocks ${symbol} option-chain request failed (${response.status})`)
  const legs: RawOptionLeg[] = []
  for (const [strikeText, pair] of Object.entries(body.data.strikes)) {
    const strike = Number(strikeText)
    for (const [optionType, leg] of [['CE', pair.ce], ['PE', pair.pe]] as const) {
      if (!leg) continue
      const comparisonAvailable = Number.isFinite(leg.previous_oi) && Number.isFinite(leg.previous_close_price)
      legs.push({ strike, optionType, oi: leg.oi, prevOi: comparisonAvailable ? leg.previous_oi : leg.oi,
        ltp: leg.last_price, prevLtp: comparisonAvailable ? leg.previous_close_price : leg.last_price,
        delta: leg.greeks.delta, gamma: leg.greeks.gamma, iv: leg.iv, volume: leg.volume,
        bid: leg.top_bid_price, ask: leg.top_ask_price, comparisonAvailable })
    }
  }
  if (!legs.length) throw new Error(`INDstocks returned an empty ${symbol} option chain.`)
  return { spot: body.data.underlying_ltp, legs, expiry: body.data.expiry || expiry }
}

async function capture(): Promise<void> {
  if (recording || !config.indstocks.accessToken || !isMarketOpen()) return
  recording = true
  try {
    let tokenRejected = false
    for (let offset = 0; offset < FLOW_INSTRUMENT_SYMBOLS.length; offset += 3) {
      const batch = FLOW_INSTRUMENT_SYMBOLS.slice(offset, offset + 3)
      await Promise.all(batch.map(async (symbol) => {
        try {
          const chain = INDEX_SYMBOLS.includes(symbol as IndexSymbol)
            ? await fetchChain(symbol as IndexSymbol)
            : await fetchStockChain(symbol as StockSymbol)
          saveQuoteSnapshot({ at: new Date().toISOString(), ...chain, symbol }, symbol)
          console.log(`Recorded ${symbol} option-chain snapshot at ${indiaParts().time} IST`)
        } catch (error) {
          const message = error instanceof Error ? error.message : 'unknown error'
          if (/access_token|token.*(?:incorrect|expired|revoked)|re-authenticate/i.test(message)) {
            tokenRejected = true
            setIndstocksAuthState('invalid')
          }
          console.error(`${symbol} snapshot capture failed:`, message)
        }
      }))
    }
    recordDetectedFlowSurges()
    if (!tokenRejected) setIndstocksAuthState('valid')
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error'
    if (/access_token|token.*(?:incorrect|expired|revoked)|re-authenticate/i.test(message)) {
      setIndstocksAuthState('invalid')
    }
    console.error('Option-chain snapshot capture failed:', message)
  } finally {
    recording = false
  }
}

export function capturePositioningNow(): void {
  void capture()
}

export function startPositioningRecorder(): void {
  if (!config.indstocks.accessToken) {
    console.log('Option-chain recorder is idle; set INDSTOCKS_TOKEN to enable it.')
    return
  }
  void capture()
  const delay = 30_000 - (Date.now() % 30_000)
  setTimeout(() => {
    void capture()
    setInterval(() => void capture(), 30_000)
  }, delay).unref()
  console.log('Index and stock option-chain recorder enabled (one snapshot per instrument every 30 seconds, 09:15–15:40 IST on trading days).')
}
