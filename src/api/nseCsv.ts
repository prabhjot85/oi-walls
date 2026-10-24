import type { OptionType, RawOptionLeg } from '../types/options'
import type { RecordedQuoteSnapshot } from '../store/positioningStore'
import type { IndexSymbol } from '../types/market'

function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  const input = text.replace(/^\uFEFF/, '')
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]
    if (char === '"') {
      if (quoted && input[index + 1] === '"') { cell += '"'; index += 1 }
      else quoted = !quoted
    } else if (char === ',' && !quoted) {
      row.push(cell.trim()); cell = ''
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && input[index + 1] === '\n') index += 1
      row.push(cell.trim()); cell = ''
      if (row.some(Boolean)) rows.push(row)
      row = []
    } else cell += char
  }
  row.push(cell.trim())
  if (row.some(Boolean)) rows.push(row)
  return rows
}

function key(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function number(value: string): number {
  const parsed = Number(value.replace(/,/g, '').replace(/,/g, '').trim())
  return Number.isFinite(parsed) ? parsed : NaN
}

function parseDate(value: string): string {
  const normalized = value.trim()
  const iso = normalized.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
  const numeric = normalized.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/)
  if (numeric) return `${numeric[3]}-${numeric[2].padStart(2, '0')}-${numeric[1].padStart(2, '0')}`
  const named = normalized.match(/^(\d{1,2})[- ]([A-Za-z]{3})[- ](\d{4})$/)
  if (named) {
    const month = new Date(`${named[2]} 1, 2000`).getMonth() + 1
    return `${named[3]}-${String(month).padStart(2, '0')}-${named[1].padStart(2, '0')}`
  }
  throw new Error(`Unsupported NSE date format: ${value}`)
}

function estimatedDelta(type: OptionType, strike: number, spot: number): number {
  // Moneyness-based estimate for an EOD research view; NSE's report has no Greeks.
  const call = 1 / (1 + Math.exp(Math.max(-30, Math.min(30, (strike - spot) / spot * 40))))
  return type === 'CE' ? call : call - 1
}

function parseIndexSymbol(value: string): IndexSymbol {
  const normalized = value.toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (normalized === 'NIFTY' || normalized === 'NIFTY50') return 'NIFTY'
  if (normalized === 'BANKNIFTY' || normalized === 'NIFTYBANK') return 'BANKNIFTY'
  if (normalized === 'SENSEX' || normalized === 'BSESENSEX') return 'SENSEX'
  throw new Error(`Unsupported index in NSE CSV: ${value}`)
}

export async function parseNseEodCsvFiles(files: File[]): Promise<RecordedQuoteSnapshot[]> {
  if (!files.length) throw new Error('Choose NSE CSV exports for both CE and PE.')

  const bySession = new Map<string, { symbol: IndexSymbol; date: string; spot: number; contract: string; legs: Map<string, RawOptionLeg>; types: Set<OptionType> }>()
  for (const file of files) {
    const rows = parseCsv(await file.text())
    const headerIndex = rows.findIndex((row) => row.some((column) => key(column) === 'OPTIONTYPE'))
    if (headerIndex < 0) throw new Error(`${file.name}: could not find the NSE option-chain CSV header.`)
    const headers = rows[headerIndex].map(key)
    const indexOf = (...names: string[]) => headers.findIndex((header) => names.includes(header))
    const columns = {
      symbol: indexOf('SYMBOL'), date: indexOf('DATE', 'TRADEDATE'), expiry: indexOf('EXPIRY', 'EXPIRYDATE'),
      type: indexOf('OPTIONTYPE'), strike: indexOf('STRIKEPRICE'), open: indexOf('OPEN'),
      close: indexOf('CLOSE'), oi: indexOf('OPENINT', 'OPENINTEREST'),
      changeOi: indexOf('CHANGEINOI', 'CHANGEOFINOI', 'CHANGEOI'), spot: indexOf('UNDERLYINGVALUE'),
    }
    if (Object.values(columns).some((index) => index < 0)) {
      throw new Error(`${file.name}: expected Date, Expiry, Option Type, Strike Price, Open, Close, Open Int, Change in OI, and Underlying Value columns.`)
    }
    for (const cells of rows.slice(headerIndex + 1)) {
      const typeText = cells[columns.type]?.toUpperCase()
      if (typeText !== 'CE' && typeText !== 'PE') continue
      const optionType = typeText as OptionType
      const date = parseDate(cells[columns.date] ?? '')
      const symbol = parseIndexSymbol(cells[columns.symbol]?.trim() ?? '')
      const contract = `${cells[columns.symbol]?.trim().toUpperCase()}:${cells[columns.expiry]?.trim().toUpperCase()}`
      const strike = number(cells[columns.strike] ?? '')
      const close = number(cells[columns.close] ?? '')
      const open = number(cells[columns.open] ?? '')
      const oiContracts = number(cells[columns.oi] ?? '')
      const changeOiText = (cells[columns.changeOi] ?? '').trim()
      const changeContracts = changeOiText === '-' || changeOiText === '' ? 0 : number(changeOiText)
      const spot = number(cells[columns.spot] ?? '')
      if (![strike, close, open, oiContracts, changeContracts, spot].every(Number.isFinite) || spot <= 0) continue
      const key = `${symbol}:${date}`
      const session = bySession.get(key) ?? { symbol, date, spot, contract, legs: new Map<string, RawOptionLeg>(), types: new Set<OptionType>() }
      if (session.contract !== contract) throw new Error(`${date}: the CE and PE exports must use the same symbol and expiry.`)
      session.spot = spot
      session.types.add(optionType)
      // NSE's report expresses Open Int and Change in OI in underlying units,
      // not lots. Multiplying by the contract lot size would inflate exposure.
      const oi = oiContracts
      const prevOi = oiContracts - changeContracts
      session.legs.set(`${strike}:${optionType}`, {
        strike, optionType, oi, prevOi, ltp: close, prevLtp: open,
        delta: estimatedDelta(optionType, strike, spot), comparisonAvailable: true,
      })
      bySession.set(key, session)
    }
  }

  const snapshots = [...bySession.values()].sort((a, b) => `${a.date}:${a.symbol}`.localeCompare(`${b.date}:${b.symbol}`)).map((session) => {
    const { date } = session
    if (!session.types.has('CE') || !session.types.has('PE')) {
      throw new Error(`${date}: upload both the CE and PE NSE CSV exports for the same underlying, expiry, and date range.`)
    }
    return {
      at: `${date}T15:30:00+05:30`, spot: session.spot, symbol: session.symbol,
      legs: [...session.legs.values()], source: 'nse_eod' as const,
    }
  })
  if (!snapshots.length) throw new Error('No usable NSE option rows were found in those files.')
  return snapshots
}
