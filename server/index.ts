import express from 'express'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { config, getIndstocksAuthState, setIndstocksAuthState } from './config.js'
import { addAppNotification, buildAndSaveOIWallHistory, clearFlowSurgeEventsForSession, closePaperTrade, createPaperTrade, deletePaperTrade, dismissAppNotification, getActiveOneWaySetupEvents, getAppNotifications, getCachedOIWallHistory, getFlowSurgeEvents, getIronFlyState, getOneWaySetupBackfilledSessions, getOneWaySetupHistory, getPaperTrades, getQuoteSnapshotExpiries, getQuoteSnapshotRevision, getQuoteSnapshotSessionDates, getQuoteSnapshots, getQuoteSnapshotsForSession, getQuoteSnapshotsSince, importIronFlyState, importQuoteSnapshots, isValidSnapshot, recordFlowSurgeEvent, saveIronFlyState, seedSampleDataIfEmpty } from './positioningDb.js'
import { capturePositioningNow, startPositioningRecorder } from './positioningRecorder.js'
import { saveIndstocksToken, saveIndstocksTotp } from './tokenFile.js'
import { makeTotp } from './indstocksTotp.js'
import { FLOW_INSTRUMENT_SYMBOLS, isInstrumentSymbol } from '../src/types/market.js'
import type { IronFlyState, IronFlyTrade } from '../src/types/ironfly.js'
import { buildInstrumentFlowSurge, findFlowSurgeEpisodes } from './flowSurge.js'
import { backfillMissingOneWaySetupSessions, backfillOneWaySetupSession } from './oneWayFlowScanner.js'

const app = express()
app.use(express.json({ limit: '20mb' }))

app.get('/api/health', (_req, res) => res.json({ ok: true }))

app.get('/api/notifications', (req, res) => res.json({ notifications: getAppNotifications(req.query.includeDismissed === 'true') }))
app.post('/api/notifications', (req, res) => {
  const value = req.body ?? {}
  if (typeof value.key !== 'string' || !value.key || value.key.length > 500
    || !['positioning', 'ironfly', 'flowsurge'].includes(value.tab)
    || typeof value.title !== 'string' || !value.title || value.title.length > 180
    || typeof value.body !== 'string' || value.body.length > 800
    || (value.instrument !== undefined && !isInstrumentSymbol(value.instrument))) {
    res.status(400).json({ message: 'Invalid notification.' })
    return
  }
  if (!value.key.startsWith('golden-strike:') || !value.key.includes(':oi-change:')
    || value.tab !== 'positioning' || (value.instrument !== 'NIFTY' && value.instrument !== 'SENSEX')) {
    res.status(403).json({ message: 'Only OI-change golden-strike notifications for NIFTY and SENSEX are enabled.' })
    return
  }
  const created = addAppNotification({ key: value.key, tab: value.tab, title: value.title, body: value.body, ...(value.instrument ? { instrument: value.instrument } : {}) })
  res.status(created ? 201 : 200).json({ created, notifications: getAppNotifications() })
})
app.delete('/api/notifications/:key', (req, res) => {
  const key = decodeURIComponent(req.params.key)
  if (!dismissAppNotification(key)) { res.status(404).json({ message: 'Notification was already dismissed or not found.' }); return }
  res.json({ notifications: getAppNotifications() })
})

app.get('/api/positioning/snapshots', (req, res) => {
  const symbol = req.query.symbol === undefined ? 'NIFTY' : req.query.symbol
  if (!isInstrumentSymbol(symbol)) { res.status(400).json({ message: 'Unsupported instrument.' }); return }
  const since = typeof req.query.since === 'string' && Number.isFinite(Date.parse(req.query.since)) ? req.query.since : null
  const session = typeof req.query.session === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.session) ? req.query.session : null
  const expiry = typeof req.query.expiry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.expiry) ? req.query.expiry : undefined
  const sessionExists = session && getQuoteSnapshotSessionDates(symbol).includes(session)
  const rows = session
    ? sessionExists ? getQuoteSnapshotsForSession(symbol, session, since ?? undefined, expiry) : []
    : since ? getQuoteSnapshotsSince(symbol, since, expiry) : getQuoteSnapshots(symbol, expiry)
  const closeOnly = req.query.close === 'true'
  const snapshots = closeOnly
    ? rows.filter((row) => row.source !== 'nse_eod').filter((row) => {
      const time = new Date(row.at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
      return time >= '15:15' && time <= '15:30'
    }).slice(-1)
    : rows
  const body: { snapshots: typeof snapshots; oiWallHistory?: unknown } = { snapshots }
  if (req.query.includeOiWallHistory === 'true' && session && sessionExists && expiry) {
    const ignoreOpeningFive = req.query.ignoreOpeningFive !== 'false'
    const revision = getQuoteSnapshotRevision(symbol, session, expiry)
    const clientRevision = Number(req.query.oiWallHistoryRevision)
    if (Number.isFinite(clientRevision) && clientRevision === revision) body.oiWallHistory = { revision, ignoreOpeningFive, unchanged: true }
    else {
      // A corrected capture can replace an earlier timestamp. Refresh the full
      // session alongside its derived cache so the browser's raw rows stay in sync.
      body.snapshots = getQuoteSnapshotsForSession(symbol, session, undefined, expiry)
      const cached = getCachedOIWallHistory(symbol, expiry, session, ignoreOpeningFive, revision)
        ?? buildAndSaveOIWallHistory(symbol, expiry, session, ignoreOpeningFive, revision)
      body.oiWallHistory = {
        revision, ignoreOpeningFive,
        history: cached.history.map((point) => ({ ...point, initiatedDeltaSinceOpenByStrike: [...point.initiatedDeltaSinceOpenByStrike] })),
        flow: cached.flow,
      }
    }
  }
  const json = Buffer.from(JSON.stringify(body))
  res.vary('Accept-Encoding')
  if (json.byteLength > 1024 && req.get('accept-encoding')?.includes('gzip')) {
    res.status(200).set('Content-Type', 'application/json; charset=utf-8').set('Content-Encoding', 'gzip').send(gzipSync(json))
    return
  }
  res.json(body)
})

app.get('/api/positioning/sessions', (req, res) => {
  const symbol = req.query.symbol === undefined ? 'NIFTY' : req.query.symbol
  if (!isInstrumentSymbol(symbol)) { res.status(400).json({ message: 'Unsupported instrument.' }); return }
  const expiry = typeof req.query.expiry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.expiry) ? req.query.expiry : undefined
  const sessions = getQuoteSnapshotSessionDates(symbol)
  res.json({ sessions: expiry ? sessions.filter((day) => getQuoteSnapshotsForSession(symbol, day, undefined, expiry).length > 0) : sessions })
})

app.get('/api/positioning/expiries', (req, res) => {
  const symbol = req.query.symbol === undefined ? 'NIFTY' : req.query.symbol
  if (!isInstrumentSymbol(symbol)) { res.status(400).json({ message: 'Unsupported instrument.' }); return }
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const expiries = getQuoteSnapshotExpiries(symbol).sort((a, b) => {
    const aUpcoming = a >= today
    const bUpcoming = b >= today
    if (aUpcoming !== bUpcoming) return aUpcoming ? -1 : 1
    return aUpcoming ? a.localeCompare(b) : b.localeCompare(a)
  })
  res.json({ expiries })
})

app.get('/api/flow-surge', (_req, res) => {
  const sessionDates = getQuoteSnapshotSessionDates()
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const requestedSession = typeof _req.query.session === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(_req.query.session) ? _req.query.session : null
  const sessionDate = requestedSession && sessionDates.includes(requestedSession) ? requestedSession : sessionDates[0] ?? today
  const historical = sessionDate !== today
  const results = FLOW_INSTRUMENT_SYMBOLS.map((symbol) => {
    const expiry = getQuoteSnapshotExpiries(symbol, sessionDate)[0]
    const snapshots = getQuoteSnapshotsForSession(symbol, sessionDate, undefined, expiry)
    const latest = snapshots.at(-1)
    const recent = latest ? snapshots.filter((snapshot) => Date.parse(latest.at) - Date.parse(snapshot.at) <= 20 * 60_000) : []
    return buildInstrumentFlowSurge(symbol, recent, latest ? Date.parse(latest.at) : Date.now())
  })
  res.json({ generatedAt: new Date().toISOString(), sessionDate, sessionDates, historical, instruments: results, events: getFlowSurgeEvents(sessionDate) })
})

app.get('/api/one-way-setups', (req, res) => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const active = getQuoteSnapshotSessionDates().includes(today)
  const candidates = active ? getActiveOneWaySetupEvents(today).map((event) => ({
    symbol: event.symbol, direction: event.direction, setupType: event.setupType, at: event.at, spot: event.spot,
    netDeltaSinceOpenCr: event.netDeltaSinceOpenCr, netDelta15mCr: event.netDelta15mCr,
    netDelta5mCr: event.netDelta5mCr, oneWayPct: event.oneWayPct,
    alignedIntervals: event.alignedIntervals, measuredIntervals: event.measuredIntervals,
    observedCount: event.observedCount, firstSeenAt: event.firstSeenAt, lastSeenAt: event.lastSeenAt,
    alertAt: event.alertAt, alertAtEstimated: event.alertAtEstimated,
  })) : []
  res.json({ session: today, generatedAt: new Date().toISOString(), candidates })
})

app.get('/api/one-way-setups/history', (_req, res) => {
  res.json({ events: getOneWaySetupHistory(), backfilledSessions: getOneWaySetupBackfilledSessions() })
})

app.post('/api/one-way-setups/backfill', (req, res) => {
  const session = req.body?.session
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  if (typeof session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(session)
    || session >= today || !getQuoteSnapshotSessionDates().includes(session)) {
    res.status(400).json({ message: 'Choose a retained past trading session to backfill.' })
    return
  }
  const result = backfillOneWaySetupSession(session, req.body?.force === true)
  res.json({ ...result, events: getOneWaySetupHistory(session) })
})

app.post('/api/flow-surge/backfill', (req, res) => {
  const sessionDate = req.body?.sessionDate
  if (typeof sessionDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)
    || !getQuoteSnapshotSessionDates().includes(sessionDate)) {
    res.status(400).json({ message: 'Choose a retained trading session with captured option-chain data.' })
    return
  }
  clearFlowSurgeEventsForSession(sessionDate)
  const byInstrument = FLOW_INSTRUMENT_SYMBOLS.map((symbol) => {
    const expiry = getQuoteSnapshotExpiries(symbol, sessionDate)[0]
    const episodes = findFlowSurgeEpisodes(symbol, getQuoteSnapshotsForSession(symbol, sessionDate, undefined, expiry))
      .filter((event) => event.sessionDate === sessionDate)
    for (const event of episodes) recordFlowSurgeEvent(event)
    return { symbol, count: episodes.length }
  })
  res.json({ sessionDate, imported: byInstrument.reduce((sum, item) => sum + item.count, 0), byInstrument, events: getFlowSurgeEvents(sessionDate) })
})

// Migrate snapshots collected by older versions of the app from this browser.
app.post('/api/positioning/import', (req, res) => {
  const snapshots = req.body?.snapshots
  const fallbackSymbol = req.body?.symbol ?? 'NIFTY'
  if (!isInstrumentSymbol(fallbackSymbol)) { res.status(400).json({ message: 'Unsupported instrument.' }); return }
  if (!Array.isArray(snapshots) || snapshots.length > 800 || !snapshots.every(isValidSnapshot)) {
    res.status(400).json({ message: 'Invalid snapshot archive.' })
    return
  }
  res.json({ imported: importQuoteSnapshots(snapshots, fallbackSymbol) })
})

app.get('/api/paper-trades', (_req, res) => res.json({ trades: getPaperTrades() }))
app.post('/api/paper-trades', (req, res) => {
  const value = req.body ?? {}
  const valid = ['bullish', 'bearish', 'range_bound'].includes(value.thesis)
    && ['SELL_CALL', 'SELL_PUT'].includes(value.side)
    && Number.isFinite(value.strike) && value.strike > 0
    && typeof value.expiry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.expiry)
    && Number.isFinite(value.entryPremium) && value.entryPremium >= 0
    && Number.isInteger(value.quantity) && value.quantity > 0
    && Number.isFinite(value.spotAtEntry) && value.spotAtEntry > 0
    && Number.isFinite(value.initiatedDeltaCr) && Number.isFinite(value.readCoverage)
    && (value.notes === undefined || typeof value.notes === 'string')
  if (!valid) { res.status(400).json({ message: 'Enter a valid thesis, option side, strike, expiry, premium, and positive quantity.' }); return }
  const id = createPaperTrade({ thesis: value.thesis, side: value.side, strike: value.strike, expiry: value.expiry, entryPremium: value.entryPremium, quantity: value.quantity, notes: (value.notes ?? '').slice(0, 500), spotAtEntry: value.spotAtEntry, initiatedDeltaCr: value.initiatedDeltaCr, readCoverage: value.readCoverage })
  res.status(201).json({ id })
})
app.patch('/api/paper-trades/:id', (req, res) => {
  const id = Number(req.params.id); const exitPremium = req.body?.exitPremium
  if (!Number.isInteger(id) || !Number.isFinite(exitPremium) || exitPremium < 0) { res.status(400).json({ message: 'Enter a valid trade id and non-negative exit premium.' }); return }
  if (!closePaperTrade(id, exitPremium)) { res.status(404).json({ message: 'Open paper trade not found.' }); return }
  res.json({ ok: true })
})
app.delete('/api/paper-trades/:id', (req, res) => {
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || !deletePaperTrade(id)) { res.status(404).json({ message: 'Paper trade not found.' }); return }
  res.json({ ok: true })
})

function isValidIronFlyState(value: unknown): value is IronFlyState {
  if (!value || typeof value !== 'object') return false
  const state = value as Partial<IronFlyState>
  const settings = state.settings
  if (!settings || !Number.isFinite(settings.triggerDelta) || settings.triggerDelta <= 0 || settings.triggerDelta >= 0.5
    || !Number.isFinite(settings.targetDelta) || settings.targetDelta <= 0 || settings.targetDelta > 1
    || !Number.isFinite(settings.wingDelta) || settings.wingDelta <= 0 || settings.wingDelta >= 0.5
    || !Number.isInteger(settings.exitDaysBefore) || settings.exitDaysBefore < 0 || settings.exitDaysBefore > 10
    || !Number.isInteger(settings.lots) || settings.lots < 1 || settings.lots > 1000
    || !Number.isFinite(settings.profitTarget) || settings.profitTarget < 0
    || !['manual', 'automatic'].includes(settings.adjustmentMode)) return false
  if (state.trade !== null && !isValidIronFlyTrade(state.trade)) return false
  return Array.isArray(state.history) && state.history.length <= 1000 && state.history.every(isValidIronFlyTrade)
}

function isValidIronFlyTrade(value: unknown): value is IronFlyTrade {
  if (!value || typeof value !== 'object') return false
  const trade = value as Partial<IronFlyTrade>
  const validDate = (date: unknown) => typeof date === 'string' && Number.isFinite(Date.parse(date))
  return ['paper', 'tracked'].includes(trade.mode ?? '')
    && Number.isInteger(trade.lots) && Number(trade.lots) > 0 && Number(trade.lots) <= 1000
    && typeof trade.expiry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(trade.expiry)
    && validDate(trade.startedAt) && Number.isFinite(trade.spotAtEntry) && Number(trade.spotAtEntry) > 0
    && Array.isArray(trade.legs) && trade.legs.length >= 2 && trade.legs.length <= 100
    && trade.legs.every((leg) => leg && typeof leg === 'object' && typeof leg.id === 'string' && leg.id.length <= 128
      && ['short', 'wing'].includes(leg.role) && ['CE', 'PE'].includes(leg.optionType)
      && Number.isFinite(leg.strike) && Number(leg.strike) > 0
      && Number.isFinite(leg.entry) && Number(leg.entry) >= 0
      && Number.isFinite(leg.entryDelta) && typeof leg.active === 'boolean' && validDate(leg.openedAt)
      && (leg.exit === undefined || Number.isFinite(leg.exit) && leg.exit >= 0))
    && Array.isArray(trade.rolls) && trade.rolls.length <= 1000
    && trade.rolls.every((roll) => roll && validDate(roll.at) && ['CE', 'PE'].includes(roll.side)
      && Number.isFinite(roll.fromStrike) && Number.isFinite(roll.toStrike)
      && Number.isFinite(roll.closePrice) && Number.isFinite(roll.openPrice))
    && (trade.closedAt === undefined || validDate(trade.closedAt))
    && (trade.finalPnl === undefined || Number.isFinite(trade.finalPnl))
}

app.get('/api/ironfly/state', (_req, res) => res.json({ state: getIronFlyState() }))
app.put('/api/ironfly/state', (req, res) => {
  if (!isValidIronFlyState(req.body)) { res.status(400).json({ message: 'Invalid Iron Fly state.' }); return }
  saveIronFlyState(req.body)
  res.json({ state: getIronFlyState() })
})
app.post('/api/ironfly/state/import', (req, res) => {
  if (!isValidIronFlyState(req.body)) { res.status(400).json({ message: 'Invalid Iron Fly state.' }); return }
  const result = importIronFlyState(req.body)
  res.status(result.imported ? 201 : 200).json(result)
})

app.get('/api/auth/status', (_req, res) => {
  const indstocksConfigured = Boolean(config.indstocks.accessToken)
  const authState = indstocksConfigured ? getIndstocksAuthState() : 'missing'
  res.json({
    configured: indstocksConfigured,
    authenticated: authState === 'valid',
    provider: indstocksConfigured ? 'indstocks' : 'none',
    indstocksConfigured,
    authState,
    totpConfigured: Boolean(config.indstocks.totp.clientId && config.indstocks.totp.mpin && config.indstocks.totp.secret),
    totpAutoRefreshEnabled: config.indstocks.autoRefreshTotp,
    tokenExpiresAt: config.indstocks.tokenIssuedAt ? config.indstocks.tokenIssuedAt + 24 * 60 * 60 * 1000 : null,
  })
})

async function validateIndstocksToken(token: string): Promise<boolean> {
  const validation = await fetch(`${config.indstocks.baseUrl}/market/instruments/expiries?underlying=NIFTY&segment=DERIVATIVE`, {
    headers: { Authorization: token },
    signal: AbortSignal.timeout(10_000),
  })
  const body = await validation.json() as { data?: unknown }
  return validation.ok && Array.isArray(body.data)
}

async function generateTotpToken(clientId = config.indstocks.totp.clientId, mpin = config.indstocks.totp.mpin, secret = config.indstocks.totp.secret): Promise<{ token: string; issuedAt: number }> {
  const totp = makeTotp(secret)
  const response = await fetch(`${config.indstocks.baseUrl}/generate/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': clientId },
    body: JSON.stringify({ mpin, totp }),
    signal: AbortSignal.timeout(10_000),
  })
  const body = await response.json() as { token?: unknown; data?: { token?: unknown }; message?: string }
  const token = typeof body.token === 'string' ? body.token : typeof body.data?.token === 'string' ? body.data.token : ''
  if (!response.ok || !token) throw new Error(body.message || 'INDstocks could not generate a token. Check the MPIN, TOTP setup, and system clock.')
  if (!await validateIndstocksToken(token)) throw new Error('INDstocks returned a token, but its market-data access could not be verified.')
  return { token, issuedAt: Date.now() }
}

app.post('/api/auth/totp', async (req, res) => {
  const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : ''
  const mpin = typeof req.body?.mpin === 'string' ? req.body.mpin.trim() : ''
  const secret = typeof req.body?.secret === 'string' ? req.body.secret.replace(/\s/g, '').toUpperCase() : ''
  if (!clientId || clientId.length > 256 || !mpin || mpin.length > 64 || !secret || secret.length > 256) {
    res.status(400).json({ message: 'Enter the Client ID, MPIN, and TOTP secret.' })
    return
  }

  try {
    const generated = await generateTotpToken(clientId, mpin, secret)
    saveIndstocksTotp({ clientId, mpin, secret, ...generated })
    config.indstocks.totp = { clientId, mpin, secret }
    config.indstocks.accessToken = generated.token
    config.indstocks.tokenIssuedAt = generated.issuedAt
    process.env.INDSTOCKS_TOTP_CLIENT_ID = clientId
    process.env.INDSTOCKS_TOTP_MPIN = mpin
    process.env.INDSTOCKS_TOTP_SECRET = secret
    process.env.INDSTOCKS_TOKEN = generated.token
    process.env.INDSTOCKS_TOKEN_ISSUED_AT = String(generated.issuedAt)
    setIndstocksAuthState('valid')
    res.json({ ok: true, authenticated: true, tokenExpiresAt: generated.issuedAt + 24 * 60 * 60 * 1000 })
    capturePositioningNow()
  } catch (error) {
    res.status(502).json({ message: error instanceof Error ? error.message : 'Could not set up INDstocks TOTP.' })
  }
})

app.post('/api/auth/indstocks', async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : ''
  if (!token || token.length > 4096 || /\s/.test(token)) {
    res.status(400).json({ message: 'Enter a valid INDstocks access token.' })
    return
  }

  try {
    if (!await validateIndstocksToken(token)) {
      setIndstocksAuthState('invalid')
      res.status(401).json({ message: 'INDstocks did not accept the token. Check it and try again.' })
      return
    }

    saveIndstocksToken(token)
    config.indstocks.accessToken = token
    config.indstocks.tokenIssuedAt = 0
    process.env.INDSTOCKS_TOKEN = token
    process.env.INDSTOCKS_TOKEN_ISSUED_AT = ''
    setIndstocksAuthState('valid')
    res.json({ ok: true, authenticated: true })
    capturePositioningNow()
  } catch (error) {
    res.status(502).json({
      message: error instanceof Error && error.name === 'TimeoutError'
        ? 'INDstocks validation timed out. Check your connection and try again.'
        : 'Could not validate the token with INDstocks. Check your connection and try again.',
    })
  }
})

app.use('/api/indstocks', async (req, res) => {
  if (!config.indstocks.accessToken) {
    res.status(503).json({ message: 'Set INDSTOCKS_TOKEN in .env.local and restart the API server.' })
    return
  }
  if (req.method !== 'GET') {
    res.status(405).json({ message: 'Only read-only INDstocks API calls are enabled.' })
    return
  }

  try {
    const path = req.originalUrl.replace(/^\/api\/indstocks/, '')
    const upstream = await fetch(`${config.indstocks.baseUrl}${path}`, {
      headers: { Authorization: config.indstocks.accessToken },
    })
    if (upstream.ok) setIndstocksAuthState('valid')
    else if (upstream.status === 401 || upstream.status === 403) setIndstocksAuthState('invalid')
    res.status(upstream.status)
    const contentType = upstream.headers.get('content-type')
    if (contentType) res.setHeader('content-type', contentType)
    res.send(Buffer.from(await upstream.arrayBuffer()))
  } catch {
    res.status(502).json({ message: 'Could not reach INDstocks. Check the API server connection.' })
  }
})

const port = config.port
async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(resolve('dist')))
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(resolve('dist/index.html'))
    })
  } else {
    const { createServer: createViteServer } = await import('vite')
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    })
    app.use(vite.middlewares)
  }

  try {
    const seeded = seedSampleDataIfEmpty()
    if (seeded > 0) console.log(`Seeded ${seeded} sample snapshots from data/sample_data.json.`)
  } catch (error) {
    console.error('Could not seed sample snapshots:', error instanceof Error ? error.message : error)
  }
  startPositioningRecorder()
  app.listen(port, '0.0.0.0', () => {
    console.log(`Hedgewall server listening on http://0.0.0.0:${port}`)
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    setTimeout(() => {
      try {
        for (const result of backfillMissingOneWaySetupSessions(today)) {
          if (!result.skipped) console.log(`Backfilled ${result.session} one-way delta history: ${result.episodes} signal episodes.`)
        }
      } catch (error) {
        console.error('Could not backfill retained one-way delta history:', error instanceof Error ? error.message : error)
      }
    }, 0)
  })
}

void startServer()

async function refreshTotpTokenIfNeeded(): Promise<void> {
  if (!config.indstocks.autoRefreshTotp) return
  if (totpRefreshInProgress || Date.now() < totpRetryAfter) return
  const { clientId, mpin, secret } = config.indstocks.totp
  if (!clientId || !mpin || !secret) return
  const refreshBefore = 60 * 60 * 1000
  if (config.indstocks.accessToken && config.indstocks.tokenIssuedAt
    && Date.now() < config.indstocks.tokenIssuedAt + 24 * 60 * 60 * 1000 - refreshBefore
    && getIndstocksAuthState() !== 'invalid') return
  try {
    totpRefreshInProgress = true
    const generated = await generateTotpToken()
    saveIndstocksTotp({ clientId, mpin, secret, ...generated })
    config.indstocks.accessToken = generated.token
    config.indstocks.tokenIssuedAt = generated.issuedAt
    process.env.INDSTOCKS_TOKEN = generated.token
    process.env.INDSTOCKS_TOKEN_ISSUED_AT = String(generated.issuedAt)
    setIndstocksAuthState('valid')
    console.info('INDstocks TOTP token refreshed.')
    capturePositioningNow()
  } catch (error) {
    totpRetryAfter = Date.now() + 15 * 60 * 1000
    console.error('INDstocks TOTP token refresh failed:', error instanceof Error ? error.message : 'unknown error')
  } finally {
    totpRefreshInProgress = false
  }
}

let totpRefreshInProgress = false
let totpRetryAfter = 0
if (config.indstocks.autoRefreshTotp) {
  void refreshTotpTokenIfNeeded()
  setInterval(() => void refreshTotpTokenIfNeeded(), 5 * 60 * 1000)
} else {
  console.info('INDstocks automatic TOTP token refresh is disabled.')
}
