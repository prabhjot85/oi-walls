import dotenv from 'dotenv'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { buildOiWallHistory, type OIWallFrame } from '../src/engine/oiWalls.js'
import { isInstrumentSymbol, type InstrumentSymbol } from '../src/types/market.js'
import type { RawOptionLeg } from '../src/types/options.js'

type Snapshot = OIWallFrame & { source: string; symbol: InstrumentSymbol; futuresPrice: number | null }

dotenv.config({ path: '.env.local', quiet: true })
dotenv.config({ quiet: true })
const dbPath = resolve(process.env.POSITIONING_DB_PATH ?? 'data/positioning.sqlite')
const db = new DatabaseSync(dbPath, { readOnly: true })

function textResult(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] }
}

function assertSession(value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T12:00:00Z`))) {
    throw new Error('session must be a date in YYYY-MM-DD format')
  }
}

function readSnapshots(symbol: InstrumentSymbol, session: string, expiry?: string): Snapshot[] {
  assertSession(session)
  if (!expiry) {
    const expiries = db.prepare(`SELECT DISTINCT expiry FROM quote_snapshots WHERE symbol = ? AND session_date = ? AND expiry <> '' ORDER BY expiry`)
      .all(symbol, session) as Array<{ expiry: string }>
    if (expiries.length > 1) throw new Error(`This session has multiple expiries (${expiries.map(({ expiry: value }) => value).join(', ')}); supply expiry to keep comparisons within one chain.`)
  }
  const rows = db.prepare(`SELECT at, spot, legs_json, source, symbol, expiry, futures_price
    FROM quote_snapshots WHERE symbol = ? AND session_date = ? AND (? IS NULL OR expiry = ?)
    ORDER BY at ASC`).all(symbol, session, expiry ?? null, expiry ?? null) as Array<{
      at: string; spot: number; legs_json: string; source: string; symbol: string; expiry: string; futures_price: number | null
    }>
  return rows.map((row) => ({
    at: row.at, spot: row.spot, legs: JSON.parse(row.legs_json) as RawOptionLeg[],
    source: row.source, symbol: row.symbol as InstrumentSymbol, expiry: row.expiry,
    futuresPrice: row.futures_price,
  }))
}

function nearestCapture(frames: readonly Snapshot[], at?: string): { snapshot: Snapshot; index: number } {
  if (!frames.length) throw new Error('No snapshots are stored for that instrument, session, and expiry.')
  if (at === undefined) return { snapshot: frames.at(-1)!, index: frames.length - 1 }
  const target = Date.parse(at)
  if (!Number.isFinite(target)) throw new Error('at must be an ISO timestamp.')
  let index = -1
  for (let i = 0; i < frames.length; i += 1) {
    if (Date.parse(frames[i]!.at) <= target) index = i
    else break
  }
  if (index < 0) throw new Error('No capture exists at or before the requested time.')
  return { snapshot: frames[index]!, index }
}

function atOrAfterClock(frames: readonly Snapshot[], hour: number, minute: number): number {
  const target = hour * 60 + minute
  const index = frames.findIndex((frame) => {
    const local = new Date(Date.parse(frame.at) + 330 * 60_000)
    return local.getUTCHours() * 60 + local.getUTCMinutes() >= target
  })
  return index < 0 ? frames.length : index
}

function makeContext(symbol: InstrumentSymbol, frames: Snapshot[], at?: string) {
  const { snapshot, index } = nearestCapture(frames, at)
  const initBaselineIndex = atOrAfterClock(frames, 9, 20)
  const points = buildOiWallHistory(frames, initBaselineIndex, 0, ['GOLD', 'SILVER', 'CRUDEOIL'].includes(symbol))
  const point = points[index]!
  const initiatedTotal = [...point.initiatedDeltaSinceOpenByStrike.values()].reduce((sum, value) => sum + value, 0)
  const openingLegs = new Map(frames[0]!.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
  const currentLegs = new Map(snapshot.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
  const strikeSet = new Set([...snapshot.legs.map((leg) => leg.strike), ...point.initiatedDeltaSinceOpenByStrike.keys()])
  const rows = [...strikeSet].sort((a, b) => a - b).map((strike) => {
    const call = currentLegs.get(`${strike}:CE`)
    const put = currentLegs.get(`${strike}:PE`)
    const callOi = call?.oi ?? null
    const putOi = put?.oi ?? null
    const callOiChangeSinceOpen = call && openingLegs.has(`${strike}:CE`) ? call.oi - openingLegs.get(`${strike}:CE`)!.oi : null
    const putOiChangeSinceOpen = put && openingLegs.has(`${strike}:PE`) ? put.oi - openingLegs.get(`${strike}:PE`)!.oi : null
    const profileRow = point.displayProfile.find((row) => row.strike === strike)
    return {
      strike, callOi, putOi,
      netOi: callOi === null || putOi === null ? null : putOi - callOi,
      callOiChangeSinceOpen, putOiChangeSinceOpen,
      sellerSideNetOiChange: callOiChangeSinceOpen === null || putOiChangeSinceOpen === null ? null : putOiChangeSinceOpen - callOiChangeSinceOpen,
      initiatedDeltaSinceOpenCr: point.initiatedDeltaSinceOpenByStrike.get(strike) ?? 0,
      initiatedDelta5mCr: profileRow?.initiatedDelta5mCr ?? null,
      initiatedDelta15mCr: profileRow?.initiatedDelta15mCr ?? null,
      initiatedDelta30mCr: profileRow?.initiatedDelta30mCr ?? null,
    }
  })
  const within = rows.filter((row) => Math.abs(row.strike - snapshot.spot) <= (symbol === 'BANKNIFTY' ? 2500 : symbol === 'SENSEX' ? 1200 : 500))
  const maxBy = (key: 'callOi' | 'putOi' | 'callOiChangeSinceOpen' | 'putOiChangeSinceOpen') =>
    within.filter((row) => row[key] !== null).sort((a, b) => Number(b[key]) - Number(a[key]))[0] ?? null
  return {
    instrument: symbol,
    session: snapshot.at.slice(0, 10),
    requestedTime: at ?? null,
    captureTime: snapshot.at,
    source: snapshot.source,
    expiry: snapshot.expiry || null,
    spot: snapshot.spot,
    futuresPrice: snapshot.futuresPrice,
    initiatedDeltaSince0920Cr: Math.round(initiatedTotal * 10) / 10,
    baselineTimes: { initiatedDelta: frames[initBaselineIndex]?.at ?? null, oiChange: frames[0]?.at ?? null },
    nearbyWalls: {
      strongestCallByOi: maxBy('callOi'),
      strongestPutByOi: maxBy('putOi'),
      strongestCallOiIncrease: maxBy('callOiChangeSinceOpen'),
      strongestPutOiIncrease: maxBy('putOiChangeSinceOpen'),
    },
    strikes: rows,
    interpretation: 'OI is open contract inventory and does not identify which side owns it. OI changes are seller-side heuristics only when interpreted with price/premium; initiated delta is a separate estimate. These readings are evidence, not a validated trade signal.',
  }
}

type BacktestMetric = 'initiated_delta' | 'seller_oi_change' | 'premium_weighted_oi'
type BacktestSignal = { direction: 'bullish' | 'bearish'; strike: number; value: number; side: 'CE' | 'PE' } | null

function runGoldenBacktest(symbol: InstrumentSymbol, session: string, expiry: string, metric: BacktestMetric) {
  const frames = readSnapshots(symbol, session, expiry)
  if (frames.length < 2) return { session, expiry, metric, captures: frames.length, skipped: 'Not enough captures.' }
  const initStart = atOrAfterClock(frames, 9, 20)
  if (initStart >= frames.length) return { session, expiry, metric, captures: frames.length, skipped: 'No capture at or after the 09:20 baseline.' }
  const points = buildOiWallHistory(frames, initStart, 0, ['GOLD', 'SILVER', 'CRUDEOIL'].includes(symbol))
  const signalAt = (index: number): BacktestSignal => {
    const point = points[index]!
    // Match the golden-strike lane: rank only strikes that are actually
    // displayed (opening range plus current ATM range), never hidden wings.
    const strikes = new Set(point.displayProfile.map((row) => row.strike))
    let best: BacktestSignal = null
    for (const strike of strikes) {
      const row = point.displayProfile.find((candidate) => candidate.strike === strike)
      let value: number | null = null
      if (metric === 'initiated_delta') value = point.initiatedDeltaSinceOpenByStrike.get(strike) ?? null
      else {
        const callChange = row?.callOiChange ?? null
        const putChange = row?.putOiChange ?? null
        if (callChange !== null || putChange !== null) {
          value = (putChange ?? 0) - (callChange ?? 0)
          if (metric === 'premium_weighted_oi') value = (putChange ?? 0) * (row?.putLtp ?? 0) - (callChange ?? 0) * (row?.callLtp ?? 0)
        }
      }
      if (value === null || !Number.isFinite(value) || value === 0 || (best && Math.abs(value) <= Math.abs(best.value))) continue
      const direction = value > 0 ? 'bullish' : 'bearish'
      best = { direction, strike, value, side: direction === 'bullish' ? 'PE' : 'CE' }
    }
    return best
  }
  const premiumAt = (index: number, strike: number, side: 'CE' | 'PE') =>
    frames[index]!.legs.find((leg) => leg.strike === strike && leg.optionType === side)?.ltp ?? null
  const isOtm = (index: number, signal: BacktestSignal) => Boolean(signal && (signal.side === 'PE'
    ? signal.strike < frames[index]!.spot
    : signal.strike > frames[index]!.spot))
  const confirmStart = (index: number, key: string, pending: { key: string; start: number; last: number } | null) => {
    const elapsed = index > 0 ? Date.parse(frames[index]!.at) - Date.parse(frames[index - 1]!.at) : 0
    if (elapsed > 90_000) pending = null
    return !pending || pending.key !== key
      ? { key, start: index, last: index }
      : { ...pending, last: index }
  }
  const isConfirmed = (pending: { key: string; start: number; last: number } | null) => Boolean(pending
    && Date.parse(frames[pending.last]!.at) - Date.parse(frames[pending.start]!.at) >= 5 * 60_000)

  const trades: Array<Record<string, unknown>> = []
  let position: { strike: number; side: 'CE' | 'PE'; direction: 'bullish' | 'bearish'; entryIndex: number; entryPremium: number } | null = null
  let pending: { key: string; start: number; last: number } | null = null
  const closePosition = (index: number, reason: string) => {
    if (!position) return
    const exitPremium = premiumAt(index, position.strike, position.side)
    if (exitPremium === null) { position = null; return }
    const pnl = position.entryPremium - exitPremium
    let mfe = 0
    let mae = 0
    for (let i = position.entryIndex; i <= index; i += 1) {
      const ltp = premiumAt(i, position.strike, position.side)
      if (ltp === null) continue
      const unrealized = position.entryPremium - ltp
      mfe = Math.max(mfe, unrealized)
      mae = Math.min(mae, unrealized)
    }
    trades.push({
      symbol, session, expiry, metric, direction: position.direction,
      optionType: position.side, strike: position.strike,
      entryAt: frames[position.entryIndex]!.at, entryPremium: position.entryPremium,
      exitAt: frames[index]!.at, exitPremium, exitReason: reason,
      pnlPointsPerUnit: Math.round(pnl * 100) / 100,
      maxFavorableExcursionPoints: Math.round(mfe * 100) / 100,
      maxAdverseExcursionPoints: Math.round(mae * 100) / 100,
    })
    position = null
  }

  for (let i = initStart; i < frames.length; i += 1) {
    const signal = signalAt(i)
    if (!signal) { pending = null; continue }
    if (!position) {
      if (!isOtm(i, signal)) { pending = null; continue }
      pending = confirmStart(i, signal.direction, pending)
      if (isConfirmed(pending)) {
        const original = signalAt(pending.start)
        if (original && original.direction === signal.direction && isOtm(i, original)) {
          const entryPremium = premiumAt(i, original.strike, original.side)
          if (entryPremium !== null && entryPremium > 0) position = { strike: original.strike, side: original.side, direction: original.direction, entryIndex: i, entryPremium }
        }
        pending = null
      }
      continue
    }
    if (signal.direction === position.direction && signal.strike === position.strike) { pending = null; continue }
    const key = `${signal.direction}:${signal.strike}`
    pending = confirmStart(i, key, pending)
    if (!isConfirmed(pending)) continue
    const confirmedSignal = signalAt(pending.last)
    if (!confirmedSignal) { pending = null; continue }
    if (confirmedSignal.direction !== position.direction) {
      closePosition(i, 'opposite direction confirmed for 5 minutes')
    } else if (confirmedSignal.strike !== position.strike) {
      closePosition(i, `golden strike shifted to ${confirmedSignal.strike} and held 5 minutes`)
      if (isOtm(i, confirmedSignal)) {
        const entryPremium = premiumAt(i, confirmedSignal.strike, confirmedSignal.side)
        if (entryPremium !== null && entryPremium > 0) position = { strike: confirmedSignal.strike, side: confirmedSignal.side, direction: confirmedSignal.direction, entryIndex: i, entryPremium }
      }
    }
    pending = null
  }
  if (position) closePosition(frames.length - 1, 'last available capture')
  const positive = trades.filter((trade) => Number(trade.pnlPointsPerUnit) > 0).length
  const total = trades.reduce((sum, trade) => sum + Number(trade.pnlPointsPerUnit), 0)
  return {
    session, expiry, metric, captures: frames.length,
    firstCapture: frames[0]!.at, lastCapture: frames.at(-1)!.at,
    trades, summary: {
      count: trades.length, winners: positive, losers: trades.length - positive,
      winRatePct: trades.length ? Math.round(positive / trades.length * 100) : null,
      netOptionPointsPerUnit: Math.round(total * 100) / 100,
      note: 'Premium points per underlying unit; no lot-size multiplier, fees, slippage, margin, or initial hard stop. Rolls close one segment and open another.',
    },
  }
}

const server = new McpServer({ name: 'hedgewall-local', version: '1.0.0' })
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }

server.registerTool('list_market_data', {
  title: 'List stored Hedgewall market data',
  description: 'List instruments, retained sessions, expiries, and capture counts available in the local Hedgewall SQLite database.',
  inputSchema: { symbol: z.string().optional().describe('Optional instrument symbol, e.g. NIFTY, INFY, GOLD.') },
  annotations: readOnly,
}, async ({ symbol }) => {
  if (symbol && !isInstrumentSymbol(symbol)) throw new Error('Unsupported instrument symbol.')
  const rows = (symbol
    ? db.prepare(`SELECT symbol, session_date, expiry, COUNT(*) AS captures, MIN(at) AS first_at, MAX(at) AS last_at
        FROM quote_snapshots WHERE symbol = ? GROUP BY symbol, session_date, expiry ORDER BY session_date DESC`).all(symbol)
    : db.prepare(`SELECT symbol, session_date, expiry, COUNT(*) AS captures, MIN(at) AS first_at, MAX(at) AS last_at
        FROM quote_snapshots GROUP BY symbol, session_date, expiry ORDER BY session_date DESC, symbol`).all()) as Array<Record<string, string | number>>
  return textResult(rows)
})

server.registerTool('get_market_context', {
  title: 'Get replay market context',
  description: 'Read a compact local replay snapshot: spot/futures, OI walls and change, seller-side OI change, and initiated delta context. Uses the latest capture at or before the requested ISO time.',
  inputSchema: {
    symbol: z.string().describe('Instrument symbol, e.g. NIFTY, BANKNIFTY, RELIANCE, GOLD.'),
    session: z.string().describe('Session date YYYY-MM-DD.'),
    at: z.string().optional().describe('Optional ISO timestamp; returns the nearest stored capture at or before it.'),
    expiry: z.string().optional().describe('Optional expiry YYYY-MM-DD; omit to combine all expiries only when the session has one captured expiry.'),
  },
  annotations: readOnly,
}, async ({ symbol, session, at, expiry }) => {
  if (!isInstrumentSymbol(symbol)) throw new Error('Unsupported instrument symbol.')
  return textResult(makeContext(symbol, readSnapshots(symbol, session, expiry), at))
})

server.registerTool('review_short_option_position', {
  title: 'Review a manually entered short option',
  description: 'Compare a user-supplied short call or put with the nearest stored capture, spot distance, nearby OI change, and initiated-delta readings. Provides monitoring evidence only; it cannot place, roll, or adjust orders.',
  inputSchema: {
    symbol: z.string().describe('Instrument symbol.'),
    session: z.string().describe('Session date YYYY-MM-DD.'),
    expiry: z.string().optional().describe('Option expiry YYYY-MM-DD.'),
    at: z.string().optional().describe('Optional ISO timestamp; defaults to latest stored capture.'),
    optionType: z.enum(['CE', 'PE']),
    strike: z.number().positive(),
    entryPremium: z.number().nonnegative().optional(),
    quantity: z.number().positive().optional().describe('Quantity in underlying units, if known.'),
  },
  annotations: readOnly,
}, async ({ symbol, session, expiry, at, optionType, strike, entryPremium, quantity }) => {
  if (!isInstrumentSymbol(symbol)) throw new Error('Unsupported instrument symbol.')
  const frames = readSnapshots(symbol, session, expiry)
  const context = makeContext(symbol, frames, at)
  const matching = context.strikes.find((row) => row.strike === strike)
  const relevantWall = optionType === 'CE' ? context.nearbyWalls.strongestCallByOi : context.nearbyWalls.strongestPutByOi
  const latestLeg = frames.find((frame) => frame.at === context.captureTime)?.legs.find((leg) => leg.strike === strike && leg.optionType === optionType)
  const ltp = latestLeg?.ltp ?? null
  const premiumPnl = entryPremium !== undefined && ltp !== null && quantity !== undefined
    ? Math.round((entryPremium - ltp) * quantity * 100) / 100
    : null
  return textResult({
    instrument: symbol, session, expiry: context.expiry, captureTime: context.captureTime,
    position: { side: 'short', optionType, strike, entryPremium: entryPremium ?? null, currentPremium: ltp, quantity: quantity ?? null, indicativeUnrealizedPnl: premiumPnl },
    spot: context.spot,
    strikeDistancePoints: Math.round((context.spot - strike) * 10) / 10,
    optionIntrinsicStatus: optionType === 'CE' ? (context.spot >= strike ? 'ITM' : 'OTM') : (context.spot <= strike ? 'ITM' : 'OTM'),
    strikeMetrics: matching ?? null,
    strongestSameSideOiWall: relevantWall,
    initiatedDeltaSince0920Cr: context.initiatedDeltaSince0920Cr,
    limitations: [
      'This is an on-demand snapshot review, not an always-running monitor or push alert.',
      'OI does not identify who owns contracts; premium P&L excludes fees, slippage, and lot-size assumptions.',
      'No adjustment or exit is prescribed; use your defined risk limits and verify the live broker position.',
    ],
  })
})

server.registerTool('screen_option_selling_candidates', {
  title: 'Compare OTM option selling candidates',
  description: 'Compare nearby OTM calls and/or puts using spot distance, current OI, OI change since the captured session baseline, and initiated delta windows. Results are ordered by distance from spot, not by a predictive score.',
  inputSchema: {
    symbol: z.string().describe('Instrument symbol.'),
    session: z.string().describe('Session date YYYY-MM-DD.'),
    expiry: z.string().optional().describe('Expiry YYYY-MM-DD; required if multiple expiries exist that session.'),
    at: z.string().optional().describe('Optional ISO timestamp; defaults to latest stored capture.'),
    directionalView: z.enum(['bullish', 'bearish', 'both']).describe('Bullish compares OTM puts; bearish compares OTM calls; both returns both sides without forcing a view.'),
    count: z.number().int().min(1).max(20).optional().describe('Maximum candidates per side, default 8.'),
  },
  annotations: readOnly,
}, async ({ symbol, session, expiry, at, directionalView, count }) => {
  if (!isInstrumentSymbol(symbol)) throw new Error('Unsupported instrument symbol.')
  const context = makeContext(symbol, readSnapshots(symbol, session, expiry), at)
  const maxCount = count ?? 8
  const sides = directionalView === 'both' ? ['PE', 'CE'] as const : directionalView === 'bullish' ? ['PE'] as const : ['CE'] as const
  const candidates = Object.fromEntries(sides.map((optionType) => {
    const rows = context.strikes.filter((row) => optionType === 'PE' ? row.strike < context.spot : row.strike > context.spot)
      .sort((a, b) => Math.abs(a.strike - context.spot) - Math.abs(b.strike - context.spot))
      .slice(0, maxCount)
      .map((row) => ({
        optionType,
        strike: row.strike,
        distanceFromSpotPoints: Math.round(Math.abs(row.strike - context.spot) * 10) / 10,
        currentOi: optionType === 'CE' ? row.callOi : row.putOi,
        optionOiChangeSinceOpen: optionType === 'CE' ? row.callOiChangeSinceOpen : row.putOiChangeSinceOpen,
        sellerSideNetOiChangeAtStrike: row.sellerSideNetOiChange,
        initiatedDeltaSinceOpenCr: row.initiatedDeltaSinceOpenCr,
        initiatedDelta5mCr: row.initiatedDelta5mCr,
        initiatedDelta15mCr: row.initiatedDelta15mCr,
        initiatedDelta30mCr: row.initiatedDelta30mCr,
      }))
    return [optionType, rows]
  }))
  return textResult({
    instrument: symbol, session, expiry: context.expiry, captureTime: context.captureTime,
    spot: context.spot, directionalView, candidates,
    rankingNote: 'Candidates are listed nearest to spot first. No probability or edge score is calculated; compare the metrics and price reaction, and apply a predefined risk limit.',
  })
})

server.registerTool('backtest_golden_strike_selling', {
  title: 'Backtest confirmed golden-strike selling',
  description: 'Run a causal replay of the local golden-strike option-selling hypothesis across retained sessions for one instrument. Compares initiated delta since 09:20, seller-side OI change since the first capture, and premium-weighted OI change. Uses 5-minute confirmation, OTM-only entries, closes on a 5-minute confirmed opposite direction or a 5-minute confirmed golden-strike shift, then marks to the last capture.',
  inputSchema: {
    symbol: z.string().describe('Instrument symbol.'),
    sessionDates: z.array(z.string()).max(5).optional().describe('Optional specific sessions YYYY-MM-DD; by default uses up to the five newest sessions with captures.'),
    expiry: z.string().optional().describe('Optional fixed expiry YYYY-MM-DD. Otherwise uses the nearest listed expiry on or after each session.'),
    metrics: z.array(z.enum(['initiated_delta', 'seller_oi_change', 'premium_weighted_oi'])).min(1).max(3).optional(),
  },
  annotations: readOnly,
}, async ({ symbol, sessionDates, expiry, metrics }) => {
  if (!isInstrumentSymbol(symbol)) throw new Error('Unsupported instrument symbol.')
  const dates = sessionDates ?? (db.prepare(`SELECT DISTINCT session_date FROM quote_snapshots WHERE symbol = ? ORDER BY session_date DESC LIMIT 5`)
    .all(symbol) as Array<{ session_date: string }>).map(({ session_date }) => session_date)
  const metricList = metrics ?? ['initiated_delta', 'seller_oi_change', 'premium_weighted_oi']
  const output: Array<ReturnType<typeof runGoldenBacktest> | { session: string; expiry: null; captures: number; metric: BacktestMetric; skipped: string }> = []
  for (const session of dates) {
    assertSession(session)
    let selectedExpiry = expiry
    if (!selectedExpiry) {
      const expiries = db.prepare(`SELECT DISTINCT expiry FROM quote_snapshots WHERE symbol = ? AND session_date = ? AND expiry <> '' ORDER BY expiry`)
        .all(symbol, session) as Array<{ expiry: string }>
      selectedExpiry = expiries.find(({ expiry: value }) => value >= session)?.expiry ?? expiries.at(-1)?.expiry
    }
    if (!selectedExpiry) {
      for (const metric of metricList) output.push({ session, expiry: null, captures: 0, metric, skipped: 'No expiry data.' })
      continue
    }
    for (const metric of metricList) output.push(runGoldenBacktest(symbol, session, selectedExpiry, metric))
  }
  return textResult({
    symbol,
    strategyAssumptions: [
      'At each capture, select the strike with the largest absolute value for the selected metric; signal direction follows its sign.',
      'Bullish signals sell that strike’s PE only when OTM; bearish signals sell that strike’s CE only when OTM. ITM candidates are skipped.',
      'Enter after the same directional signal persists 5 minutes; the entry strike is the initial golden strike from that confirmation window.',
      'Close/roll after an opposite direction or a new golden strike persists 5 minutes. Remaining positions close at the last captured quote.',
      'All calculations use only the current and earlier snapshots. P&L is option points per underlying unit, before costs and without a hard stop.',
    ],
    sessions: output,
    interpretation: 'This is a small-sample rule replay for research, not evidence of a tradable edge. Different metric units and candidate-selection behavior make cross-metric P&L comparison exploratory.',
  })
})

const transport = new StdioServerTransport()
await server.connect(transport)
console.error(`Hedgewall MCP connected; SQLite opened read-only at ${dbPath}`)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void server.close().finally(() => db.close())
  })
}
