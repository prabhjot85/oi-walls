import type { OptionType, RawOptionLeg } from '../src/types/options.js'
import { config, setIndstocksAuthState } from './config.js'
import { saveQuoteSnapshot } from './positioningDb.js'
import { isNseTradingDay } from '../src/utils/nseCalendar.js'
import { COMMODITY_SYMBOLS, FLOW_INSTRUMENT_SYMBOLS, INDEX_SYMBOLS, STOCK_SYMBOLS, type CommoditySymbol, type IndexSymbol, type InstrumentSymbol, type StockSymbol } from '../src/types/market.js'
import { recordLiveOneWaySetups } from './oneWayFlowScanner.js'

const INDEX_CONFIG: Record<IndexSymbol, { underlying: string; exchange: 'NSE' | 'BSE'; indexNames: string[] }> = {
  NIFTY: { underlying: 'NIFTY', exchange: 'NSE', indexNames: ['NIFTY 50'] },
  BANKNIFTY: { underlying: 'BANKNIFTY', exchange: 'NSE', indexNames: ['NIFTY BANK', 'BANKNIFTY', 'BANK NIFTY'] },
  SENSEX: { underlying: 'SENSEX', exchange: 'BSE', indexNames: ['SENSEX', 'BSE SENSEX'] },
}
const expiryCache = new Map<IndexSymbol, { day: string; expiries: string[] }>()
const futuresScripCache = new Map<InstrumentSymbol, { day: string; scripCode: string | null }>()
let indexIdCache: Promise<Map<string, string>> | null = null
let equityIdCache: Promise<Map<string, string>> | null = null
const stockExpiryCache = new Map<StockSymbol, { day: string; expiry: string }>()
let mcxMasterCache: { day: string; rows: Array<Record<string, string>> } | null = null
const activeCaptureSymbols = new Set<InstrumentSymbol>()
let nextDataRequestAt = 0
const FAST_INDEX_SYMBOLS: IndexSymbol[] = ['NIFTY', 'BANKNIFTY']
const SLOW_FLOW_SYMBOLS = FLOW_INSTRUMENT_SYMBOLS.filter((symbol) => !FAST_INDEX_SYMBOLS.includes(symbol as IndexSymbol))

// INDstocks documents a five-request-per-second data API limit. Keep a wider
// margin for shared account traffic and space all recorder requests, including
// instrument and expiry lookups, below that cap.
async function fetchIndstocks(url: string): Promise<Response> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const now = Date.now()
    const requestAt = Math.max(now, nextDataRequestAt)
    nextDataRequestAt = requestAt + 500
    if (requestAt > now) await new Promise((resolve) => setTimeout(resolve, requestAt - now))
    const response = await fetch(url, { headers: { Authorization: config.indstocks.accessToken } })
    if (response.status !== 429 || attempt === 2) return response
    const retryAfter = response.headers.get('retry-after')
    const retryAfterMs = retryAfter && Number.isFinite(Number(retryAfter))
      ? Number(retryAfter) * 1000
      : retryAfter ? Math.max(0, Date.parse(retryAfter) - Date.now()) : 0
    const backoffMs = Math.max(retryAfterMs, 1000 * 2 ** attempt)
    console.warn(`INDstocks data API rate limited a request; retrying after ${backoffMs}ms.`)
    await new Promise((resolve) => setTimeout(resolve, backoffMs))
  }
  throw new Error('INDstocks request retry loop ended unexpectedly.')
}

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

interface FuturesInstrument {
  security_id: string
  expiry: string
}

async function getFuturesScripCode(symbol: InstrumentSymbol): Promise<string | null> {
  const { day } = indiaParts()
  const cached = futuresScripCache.get(symbol)
  if (cached?.day === day) return cached.scripCode
  const isIndex = INDEX_SYMBOLS.includes(symbol as IndexSymbol)
  const underlying = isIndex ? INDEX_CONFIG[symbol as IndexSymbol].underlying : symbol
  const params = new URLSearchParams({
    underlying, segment: 'DERIVATIVE', instrument_type: isIndex ? 'FUTIDX' : 'FUTSTK', page: '1', page_size: '100',
  })
  const response = await fetchIndstocks(`${config.indstocks.baseUrl}/market/instruments/search?${params}`)
  const body = await response.json() as ApiEnvelope<{ instruments?: FuturesInstrument[] }>
  if (!response.ok || !body.data?.instruments) throw new Error(body.message ?? `${symbol} futures contract lookup failed (${response.status})`)
  const frontMonth = body.data.instruments.filter((contract) => contract.security_id && contract.expiry >= day)
    .sort((a, b) => a.expiry.localeCompare(b.expiry))[0]
  const scripCode = frontMonth ? `${symbol === 'SENSEX' ? 'BFO' : 'NFO'}_${frontMonth.security_id}` : null
  futuresScripCache.set(symbol, { day, scripCode })
  return scripCode
}

async function fetchFuturesPrices(symbols: readonly InstrumentSymbol[]): Promise<Map<InstrumentSymbol, number>> {
  const lookups = await Promise.allSettled(symbols.map(async (symbol) => [symbol, await getFuturesScripCode(symbol)] as const))
  const contracts = lookups.flatMap((lookup) => {
    if (lookup.status === 'fulfilled') return [lookup.value]
    console.warn('A front-month futures contract lookup failed:', lookup.reason instanceof Error ? lookup.reason.message : 'unknown error')
    return []
  })
  const groups = new Map<string, Array<readonly [InstrumentSymbol, string]>>()
  for (const [symbol, scripCode] of contracts) {
    if (!scripCode) continue
    const prefix = scripCode.slice(0, scripCode.indexOf('_'))
    groups.set(prefix, [...(groups.get(prefix) ?? []), [symbol, scripCode]])
  }
  const prices = new Map<InstrumentSymbol, number>()
  const quotes = await Promise.allSettled([...groups.values()].map(async (group) => {
    const scripCodes = group.map(([, code]) => code).join(',')
    const response = await fetchIndstocks(`${config.indstocks.baseUrl}/market/quotes/ltp?scrip-codes=${encodeURIComponent(scripCodes)}`)
    const body = await response.json() as ApiEnvelope<Record<string, { live_price?: number }>>
    if (!response.ok || !body.data) throw new Error(body.message ?? `Futures LTP request failed (${response.status})`)
    for (const [symbol, code] of group) {
      const price = body.data[code]?.live_price
      if (Number.isFinite(price) && price! > 0) prices.set(symbol, price!)
    }
  }))
  for (const quote of quotes) {
    if (quote.status === 'rejected') console.warn('A futures LTP batch failed:', quote.reason instanceof Error ? quote.reason.message : 'unknown error')
  }
  return prices
}

function indiaParts(date = new Date()): { day: string; time: string; weekday: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return { day: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}`, weekday: get('weekday') }
}

function isNseMarketOpen(): boolean {
  const { day, time } = indiaParts()
  // Muhurat F&O session (regular equity ends at 15:30; derivatives run to 15:40).
  if (day === '2026-11-08') return time >= '14:20' && time <= '15:40'
  return isNseTradingDay(new Date()) && time >= '09:15' && time <= '15:40'
}

function isMcxMarketOpen(): boolean {
  const { weekday, time } = indiaParts()
  if (weekday === 'Sat' || weekday === 'Sun') return false
  // MCX's evening close shifts seasonally. Use the conservative 23:30 boundary
  // until the exchange calendar/session hours are available from the provider.
  return time >= '09:00' && time <= '23:30'
}

function parseCsvRow(line: string): string[] {
  const cells: string[] = []
  let cell = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!
    if (char === '"' && line[index + 1] === '"' && quoted) { cell += '"'; index += 1 }
    else if (char === '"') quoted = !quoted
    else if (char === ',' && !quoted) { cells.push(cell); cell = '' }
    else cell += char
  }
  cells.push(cell)
  return cells.map((value) => value.trim())
}

async function getMcxMasterRows(): Promise<Array<Record<string, string>>> {
  const { day } = indiaParts()
  if (mcxMasterCache?.day === day) return mcxMasterCache.rows
  const response = await fetchIndstocks(`${config.indstocks.baseUrl}/market/instruments?source=mcx`)
  if (!response.ok) throw new Error(`INDstocks MCX instrument master request failed (${response.status}).`)
  const lines = (await response.text()).replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
  const headers = lines.length ? parseCsvRow(lines[0]!).map((name) => name.toUpperCase()) : []
  const rows = lines.slice(1).map(parseCsvRow).map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ''])))
  mcxMasterCache = { day, rows }
  return rows
}

interface McxContract {
  securityId: string
  expiry: string
  strike: number
  optionType?: OptionType
  instrumentName: string
}

interface McxQuote {
  live_price?: number
  last_price?: number
  prev_close?: number
  previous_close_price?: number
  open_interest?: number
  open_interest_change?: number
  oi?: number
  oi_change?: number
  volume?: number
}

async function fetchCommoditySnapshot(symbol: CommoditySymbol): Promise<{ spot: number; legs: RawOptionLeg[]; expiry: string }> {
  const today = indiaParts().day
  // The provider already scopes this instrument master to MCX. Avoid requiring
  // a redundant exchange column, which varies across master-file revisions.
  const rows = (await getMcxMasterRows()).filter((row) => row.SYMBOL_NAME?.trim().toUpperCase() === symbol)
  const options = rows.flatMap((row): McxContract[] => {
    const optionType = row.OPTION_TYPE?.toUpperCase()
    const strike = Number(row.STRIKE_PRICE)
    const expiry = row.EXPIRY_DATE
    const securityId = row.SECURITY_ID
    if (!securityId || !expiry || expiry < today || !Number.isFinite(strike) || !['CE', 'PE'].includes(optionType ?? '')) return []
    return [{ securityId, expiry, strike, optionType: optionType as OptionType, instrumentName: row.INSTRUMENT_NAME ?? '' }]
  })
  const futures = rows.flatMap((row): McxContract[] => {
    const expiry = row.EXPIRY_DATE
    if (!row.SECURITY_ID || !expiry || expiry < today || row.INSTRUMENT_NAME?.toUpperCase() !== 'FUTCOM') return []
    return [{ securityId: row.SECURITY_ID, expiry, strike: 0, instrumentName: row.INSTRUMENT_NAME }]
  }).sort((a, b) => a.expiry.localeCompare(b.expiry))
  if (!options.length || !futures.length) throw new Error(`INDstocks MCX master has no active ${symbol} option and futures contracts.`)
  const expiry = options.map((contract) => contract.expiry).sort()[0]!
  const expiryOptions = options.filter((contract) => contract.expiry === expiry)
  const future = futures[0]!
  const codes = [...expiryOptions.map((contract) => `MCX_${contract.securityId}`), `MCX_${future.securityId}`]
  const quotes = new Map<string, McxQuote>()
  // The full quote endpoint accepts up to 1,000 instruments per call.
  for (let offset = 0; offset < codes.length; offset += 900) {
    const batch = codes.slice(offset, offset + 900)
    const response = await fetchIndstocks(`${config.indstocks.baseUrl}/market/quotes/full?scrip-codes=${encodeURIComponent(batch.join(','))}`)
    const body = await response.json() as ApiEnvelope<Record<string, McxQuote>>
    if (!response.ok || !body.data) throw new Error(body.message ?? `INDstocks ${symbol} MCX quotes failed (${response.status})`)
    for (const [code, quote] of Object.entries(body.data)) quotes.set(code, quote)
  }
  const futureQuote = quotes.get(`MCX_${future.securityId}`)
  const spot = futureQuote?.live_price ?? futureQuote?.last_price
  if (!Number.isFinite(spot) || spot! <= 0) throw new Error(`INDstocks did not return a current ${symbol} MCX futures price.`)
  const legs = expiryOptions.flatMap((contract): RawOptionLeg[] => {
    const quote = quotes.get(`MCX_${contract.securityId}`)
    const oi = quote?.open_interest ?? quote?.oi
    const change = quote?.open_interest_change ?? quote?.oi_change
    const ltp = quote?.live_price ?? quote?.last_price
    if (!Number.isFinite(oi)) return []
    const prevLtp = quote?.prev_close ?? quote?.previous_close_price
    const hasOiChange = Number.isFinite(change)
    return [{
      strike: contract.strike,
      optionType: contract.optionType!,
      oi: oi!,
      prevOi: hasOiChange ? Math.max(0, oi! - change!) : oi!,
      // LTP is optional for raw OI/OI-change. Keep a neutral placeholder so
      // OI walls still render if an illiquid commodity option has no trade.
      ltp: Number.isFinite(ltp) ? ltp! : 0,
      prevLtp: Number.isFinite(prevLtp) ? prevLtp! : ltp!,
      // MCX quotes do not expose Greeks; commodity OI walls must not use these
      // placeholder fields for delta or writing-classification analytics.
      delta: 0,
      volume: quote?.volume,
      comparisonAvailable: hasOiChange,
    }]
  })
  if (!legs.length) throw new Error(`INDstocks returned no quoted ${symbol} option legs for expiry ${expiry}.`)
  return { spot: spot!, legs, expiry }
}

async function getIndexIds(): Promise<Map<string, string>> {
  if (!indexIdCache) {
    indexIdCache = fetchIndstocks(`${config.indstocks.baseUrl}/market/instruments?source=index`).then(async (response) => {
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

async function getExpiries(symbol: IndexSymbol): Promise<string[]> {
  const { day } = indiaParts()
  const cached = expiryCache.get(symbol)
  if (cached?.day === day) return cached.expiries
  const response = await fetchIndstocks(`${config.indstocks.baseUrl}/market/instruments/expiries?underlying=${INDEX_CONFIG[symbol].underlying}&segment=DERIVATIVE`)
  const body = await response.json() as ApiEnvelope<string[]>
  if (!response.ok || !body.data) throw new Error(body.message ?? `INDstocks expiry request failed (${response.status})`)
  const upcoming = body.data.filter((date) => date >= day).sort((a, b) => a.localeCompare(b))
  const expiries = (symbol === 'NIFTY' || symbol === 'SENSEX' ? upcoming.slice(0, 2) : upcoming.slice(0, 1))
  if (!expiries.length) throw new Error(`INDstocks returned no upcoming ${symbol} option expiry.`)
  expiryCache.set(symbol, { day, expiries })
  return expiries
}

async function getEquityIds(): Promise<Map<string, string>> {
  if (!equityIdCache) {
    equityIdCache = fetchIndstocks(`${config.indstocks.baseUrl}/market/instruments?source=equity`).then(async (response) => {
      if (!response.ok) throw new Error(`INDstocks equity master request failed (${response.status}).`)
      const rows = (await response.text()).replace(/^\uFEFF/, '').split(/\r?\n/)
      const headers = rows[0]?.split(',').map((part) => part.trim().toUpperCase()) ?? []
      const col = (name: string) => headers.indexOf(name)
      const ids = new Map<string, string>()
      for (const row of rows.slice(1)) {
        const values = row.split(',').map((part) => part.trim())
        const exchange = values[col('EXCH')]
        const id = values[col('SECURITY_ID')]
        // INDstocks SYMBOL_NAME is a display name (e.g. "Reliance Industries Ltd");
        // the trading symbol is the stable key used by STOCK_SYMBOLS.
        const symbol = values[col('TRADING_SYMBOL')] || values[col('SYMBOL_NAME')]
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
  const response = await fetchIndstocks(`${config.indstocks.baseUrl}/market/instruments/expiries?underlying=${symbol}&segment=DERIVATIVE`)
  const body = await response.json() as ApiEnvelope<string[]>
  if (!response.ok || !body.data) throw new Error(body.message ?? `INDstocks ${symbol} expiry request failed (${response.status})`)
  const expiry = body.data.find((date) => date >= day)
  if (!expiry) throw new Error(`INDstocks returned no upcoming monthly ${symbol} option expiry.`)
  stockExpiryCache.set(symbol, { day, expiry })
  return expiry
}

async function fetchChain(symbol: IndexSymbol, expiry: string): Promise<{ spot: number; legs: RawOptionLeg[]; expiry: string }> {
  const { exchange } = INDEX_CONFIG[symbol]
  const params = new URLSearchParams({
    exchange, segment: 'INDEX', 'underlying-scrip': await getIndexId(symbol),
    expiry, strike_count: '30',
  })
  const response = await fetchIndstocks(`${config.indstocks.baseUrl}/market/option-chain?${params}`)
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
  return { spot: body.data.underlying_ltp, legs, expiry }
}

async function fetchStockChain(symbol: StockSymbol): Promise<{ spot: number; legs: RawOptionLeg[]; expiry: string }> {
  const [expiry, equityIds] = await Promise.all([getStockExpiry(symbol), getEquityIds()])
  const underlyingId = equityIds.get(symbol)
  if (!underlyingId) throw new Error(`INDstocks NSE equity master did not include ${symbol}.`)
  const params = new URLSearchParams({ exchange: 'NSE', segment: 'EQUITY', 'underlying-scrip': underlyingId, expiry, strike_count: '30' })
  const response = await fetchIndstocks(`${config.indstocks.baseUrl}/market/option-chain?${params}`)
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

async function capture(symbols: readonly InstrumentSymbol[] = FLOW_INSTRUMENT_SYMBOLS, includeCommodities = true, scanSetups = true): Promise<void> {
  const nseOpen = isNseMarketOpen()
  const mcxOpen = isMcxMarketOpen()
  if (!config.indstocks.accessToken || (!nseOpen && !mcxOpen)) return
  const symbolsToCapture = nseOpen ? symbols.filter((symbol) => !activeCaptureSymbols.has(symbol)) : []
  const commoditiesToCapture = config.mcxCaptureEnabled && mcxOpen && includeCommodities
    ? COMMODITY_SYMBOLS.filter((symbol) => !activeCaptureSymbols.has(symbol))
    : []
  const lockedSymbols = [...symbolsToCapture, ...commoditiesToCapture]
  if (!lockedSymbols.length) return
  lockedSymbols.forEach((symbol) => activeCaptureSymbols.add(symbol))
  try {
    let tokenRejected = false
    const captured: Array<{ symbol: InstrumentSymbol; chain: { spot: number; legs: RawOptionLeg[]; expiry: string } }> = []
    for (let offset = 0; offset < symbolsToCapture.length; offset += 3) {
      const batch = symbolsToCapture.slice(offset, offset + 3)
      await Promise.all(batch.map(async (symbol) => {
        try {
          if (INDEX_SYMBOLS.includes(symbol as IndexSymbol)) {
            const index = symbol as IndexSymbol
            const expiries = await getExpiries(index)
            const chains = await Promise.allSettled(expiries.map((expiry) => fetchChain(index, expiry)))
            chains.forEach((result, indexInExpiries) => {
              if (result.status === 'fulfilled') captured.push({ symbol, chain: result.value })
              else console.error(`${symbol} ${expiries[indexInExpiries]} expiry capture failed:`, result.reason instanceof Error ? result.reason.message : 'unknown error')
            })
            if (chains.every((result) => result.status === 'rejected')) throw new Error(`No ${symbol} expiry chain could be captured.`)
          } else {
            const chain = await fetchStockChain(symbol as StockSymbol)
            captured.push({ symbol, chain })
          }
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
    if (commoditiesToCapture.length) {
      await Promise.all(commoditiesToCapture.map(async (symbol) => {
        try {
          const chain = await fetchCommoditySnapshot(symbol)
          captured.push({ symbol, chain })
        } catch (error) {
          const message = error instanceof Error ? error.message : 'unknown error'
          if (/access_token|token.*(?:incorrect|expired|revoked)|re-authenticate/i.test(message)) {
            tokenRejected = true
            setIndstocksAuthState('invalid')
          }
          console.error(`${symbol} MCX snapshot capture failed:`, message)
        }
      }))
    }
    let futuresPrices = new Map<InstrumentSymbol, number>()
    const listedDerivativeSymbols = [...new Set(captured.map(({ symbol }) => symbol).filter((symbol) => !COMMODITY_SYMBOLS.includes(symbol as CommoditySymbol)))]
    if (listedDerivativeSymbols.length && !tokenRejected) {
      try {
        futuresPrices = await fetchFuturesPrices(listedDerivativeSymbols)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'unknown error'
        if (/access_token|token.*(?:incorrect|expired|revoked)|re-authenticate/i.test(message)) {
          tokenRejected = true
          setIndstocksAuthState('invalid')
        }
        console.warn('Front-month futures prices unavailable for this capture:', message)
      }
    }
    const capturedAt = new Date().toISOString()
    for (const { symbol, chain } of captured) {
      const dedupeIntervalMs = FAST_INDEX_SYMBOLS.includes(symbol as IndexSymbol) ? 10_000 : 30_000
      saveQuoteSnapshot({ at: capturedAt, ...chain, futuresPrice: futuresPrices.get(symbol) ?? null, symbol }, symbol, dedupeIntervalMs)
      console.log(`Recorded ${symbol} option-chain${futuresPrices.has(symbol) ? ' and futures-price' : ''} snapshot at ${indiaParts().time} IST`)
    }
    if (scanSetups) recordLiveOneWaySetups(indiaParts().day)
    if (!tokenRejected) setIndstocksAuthState('valid')
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error'
    if (/access_token|token.*(?:incorrect|expired|revoked)|re-authenticate/i.test(message)) {
      setIndstocksAuthState('invalid')
    }
    console.error('Option-chain snapshot capture failed:', message)
  } finally {
    lockedSymbols.forEach((symbol) => activeCaptureSymbols.delete(symbol))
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
  void capture(SLOW_FLOW_SYMBOLS, true, true)
  void capture(FAST_INDEX_SYMBOLS, false, false)
  const scheduleAligned = (intervalMs: number, callback: () => void) => {
    const delay = intervalMs - (Date.now() % intervalMs)
    setTimeout(() => {
      callback()
      setInterval(callback, intervalMs)
    }, delay).unref()
  }
  scheduleAligned(10_000, () => void capture(FAST_INDEX_SYMBOLS, false, false))
  scheduleAligned(30_000, () => void capture(SLOW_FLOW_SYMBOLS, true, true))
  console.log(`Positioning recorder enabled: NIFTY and BANKNIFTY every 10 seconds; other NSE indices/stocks every 30 seconds during their market sessions. MCX capture ${config.mcxCaptureEnabled ? 'enabled' : 'disabled'}${config.mcxCaptureEnabled ? '' : ' (set MCX_CAPTURE_ENABLED=true to enable)'}.`)
}
