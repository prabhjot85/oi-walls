import express from 'express'
import { config, getIndstocksAuthState, setIndstocksAuthState } from './config.js'
import { closePaperTrade, createPaperTrade, deletePaperTrade, getPaperTrades, getQuoteSnapshots, importQuoteSnapshots, isValidSnapshot } from './positioningDb.js'
import { capturePositioningNow, startPositioningRecorder } from './positioningRecorder.js'
import { saveIndstocksToken } from './tokenFile.js'

const app = express()
app.use(express.json({ limit: '20mb' }))

app.get('/api/health', (_req, res) => res.json({ ok: true }))

app.get('/api/positioning/snapshots', (_req, res) => {
  res.json({ snapshots: getQuoteSnapshots() })
})

// Migrate snapshots collected by older versions of the app from this browser.
app.post('/api/positioning/import', (req, res) => {
  const snapshots = req.body?.snapshots
  if (!Array.isArray(snapshots) || snapshots.length > 800 || !snapshots.every(isValidSnapshot)) {
    res.status(400).json({ message: 'Invalid snapshot archive.' })
    return
  }
  res.json({ imported: importQuoteSnapshots(snapshots) })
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

app.get('/api/auth/status', (_req, res) => {
  const indstocksConfigured = Boolean(config.indstocks.accessToken)
  const authState = indstocksConfigured ? getIndstocksAuthState() : 'missing'
  res.json({
    configured: indstocksConfigured,
    authenticated: authState === 'valid',
    provider: indstocksConfigured ? 'indstocks' : 'none',
    indstocksConfigured,
    authState,
  })
})

app.post('/api/auth/indstocks', async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : ''
  if (!token || token.length > 4096 || /\s/.test(token)) {
    res.status(400).json({ message: 'Enter a valid INDstocks access token.' })
    return
  }

  try {
    const validation = await fetch(`${config.indstocks.baseUrl}/market/instruments/expiries?underlying=NIFTY&segment=DERIVATIVE`, {
      headers: { Authorization: token },
      signal: AbortSignal.timeout(10_000),
    })
    const body = await validation.json() as { data?: unknown; message?: string }
    if (!validation.ok || !Array.isArray(body.data)) {
      if (validation.status === 401 || validation.status === 403) setIndstocksAuthState('invalid')
      res.status(validation.status === 401 || validation.status === 403 ? 401 : 502).json({
        message: body.message ?? 'INDstocks did not accept the token. Check it and try again.',
      })
      return
    }

    saveIndstocksToken(token)
    config.indstocks.accessToken = token
    process.env.INDSTOCKS_TOKEN = token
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
startPositioningRecorder()
app.listen(port, '127.0.0.1', () => {
  console.log(`Hedgewall API server listening on http://127.0.0.1:${port}`)
})
