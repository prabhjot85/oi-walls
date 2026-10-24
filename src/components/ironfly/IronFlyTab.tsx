import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isNseTradingDay } from '../../utils/nseCalendar'
import type { IronFlyLeg, IronFlyRoll, IronFlySettings, IronFlyState, IronFlyTrade } from '../../types/ironfly'
import type { NewAppNotification } from '../../types/notification'
import './ironfly.css'

type Side = 'CE' | 'PE'
type OptionLeg = { strike: number; optionType: Side; ltp: number; delta: number; iv?: number; securityId?: string; lotSize?: number }
type PositionLeg = IronFlyLeg
type RollEvent = IronFlyRoll
type Trade = IronFlyTrade
type Settings = IronFlySettings
type Chain = { spot: number; expiry: string; legs: OptionLeg[]; lotSize: number }
type Contract = { security_id: string; strike_price: number; option_type: Side; lot_size: number }
type FutureContract = { expiry: string }

const STORAGE = 'iron-fly-paper-lab-v1'
const defaults: Settings = { triggerDelta: 0.2, targetDelta: 0.4, wingDelta: 0.2, exitDaysBefore: 1, lots: 2, profitTarget: 0, adjustmentMode: 'manual' }
const num = (v: unknown) => Number(v)
const money = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
const fmt = (n: number, d = 2) => Number.isFinite(n) ? n.toLocaleString('en-IN', { maximumFractionDigits: d }) : '—'
const absDelta = (leg: OptionLeg) => Math.abs(leg.delta)
const contractCache = new Map<string, Contract[]>()

function isMarketOpenNow() {
  const time = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
  return isNseTradingDay(new Date()) && time >= '09:15' && time <= '15:30'
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const body = await response.json()
  if (!response.ok) throw new Error(body.message ?? body.debug_info ?? `Request failed (${response.status})`)
  return body as T
}

async function fetchChain(expiry: string): Promise<Chain> {
  const contractsPromise = (async () => {
    const cached = contractCache.get(expiry)
    if (cached) return cached
    const firstPage = await api<{ data: { count: number; instruments: Contract[] } }>(
      `/api/indstocks/market/instruments/search?underlying=NIFTY&segment=DERIVATIVE&instrument_type=OPTIDX&expiry=${encodeURIComponent(expiry)}&page=1&page_size=100`,
    )
    const contracts = [...(firstPage.data.instruments ?? [])]
    const pages = Math.ceil((firstPage.data.count ?? contracts.length) / 100)
    for (let page = 2; page <= pages; page++) {
      const result = await api<{ data: { instruments: Contract[] } }>(`/api/indstocks/market/instruments/search?underlying=NIFTY&segment=DERIVATIVE&instrument_type=OPTIDX&expiry=${encodeURIComponent(expiry)}&page=${page}&page_size=100`)
      contracts.push(...(result.data.instruments ?? []))
    }
    contractCache.set(expiry, contracts)
    return contracts
  })()
  const [body, contracts] = await Promise.all([
    api<{ data: { underlying_ltp: number; expiry: string; strikes: Record<string, { ce?: Record<string, unknown>; pe?: Record<string, unknown> }> } }>(
      `/api/indstocks/market/option-chain?exchange=NSE&segment=INDEX&underlying-scrip=40000001&expiry=${encodeURIComponent(expiry)}&strike_count=30`,
    ),
    contractsPromise,
  ])
  const contractMap = new Map(contracts.map((item) => [`${Number(item.strike_price)}:${item.option_type}`, item]))
  const legs: OptionLeg[] = []
  for (const [strikeText, pair] of Object.entries(body.data.strikes ?? {})) {
    for (const side of ['CE', 'PE'] as const) {
      const item = pair[side.toLowerCase() as 'ce' | 'pe']
      if (!item) continue
      const delta = num((item.greeks as { delta?: unknown } | undefined)?.delta)
      const ltp = num(item.last_price)
      if (!Number.isFinite(delta) || !Number.isFinite(ltp)) continue
      const contract = contractMap.get(`${num(strikeText)}:${side}`)
      legs.push({ strike: num(strikeText), optionType: side, ltp, delta, iv: Number.isFinite(num(item.iv)) ? num(item.iv) : undefined, securityId: contract?.security_id, lotSize: Number(contract?.lot_size) || undefined })
    }
  }
  const lotSize = Number(contracts.find((item) => Number(item.lot_size) > 0)?.lot_size) || 0
  return { spot: num(body.data.underlying_ltp), expiry: body.data.expiry ?? expiry, legs, lotSize }
}

function readLegacySaved(): IronFlyState | null {
  try {
    const raw = localStorage.getItem(STORAGE)
    if (!raw) return null
    const value = JSON.parse(raw) as { settings?: Partial<Settings>; trade?: Trade | null }
    return {
      settings: { ...defaults, ...value.settings },
      trade: value.trade ? { ...value.trade, mode: value.trade.mode ?? 'paper', lots: value.trade.lots ?? value.settings?.lots ?? 2 } : null,
      history: [],
    }
  } catch { return null }
}

function nearestByDelta(legs: OptionLeg[], side: Side, target: number, predicate: (leg: OptionLeg) => boolean) {
  return legs.filter((leg) => leg.optionType === side && predicate(leg)).sort((a, b) => Math.abs(absDelta(a) - target) - Math.abs(absDelta(b) - target))[0]
}

type EntrySetup = { spot: number; expiry: string; lotSize: number; positions: Array<{ role: 'short' | 'wing'; leg: OptionLeg }>; netCredit: number; estimatedMaxLoss: number }
type PendingAction = { key: string; title: string; detail: string }

function buildEntrySetup(chain: Chain | null, wingDelta: number): EntrySetup | null {
  if (!chain || !chain.lotSize || !Number.isFinite(chain.spot) || chain.spot <= 0) return null
  const atmStrike = [...new Set(chain.legs.map((leg) => leg.strike))].sort((a, b) => Math.abs(a - chain.spot) - Math.abs(b - chain.spot))[0]
  const shortCall = chain.legs.find((leg) => leg.strike === atmStrike && leg.optionType === 'CE')
  const shortPut = chain.legs.find((leg) => leg.strike === atmStrike && leg.optionType === 'PE')
  const callWing = nearestByDelta(chain.legs, 'CE', wingDelta, (leg) => leg.strike > atmStrike)
  const putWing = nearestByDelta(chain.legs, 'PE', wingDelta, (leg) => leg.strike < atmStrike)
  if (!shortCall || !shortPut || !callWing || !putWing) return null
  const positions = [{ role: 'short' as const, leg: shortCall }, { role: 'short' as const, leg: shortPut }, { role: 'wing' as const, leg: callWing }, { role: 'wing' as const, leg: putWing }]
  const netCredit = shortCall.ltp + shortPut.ltp - callWing.ltp - putWing.ltp
  const widestWing = Math.max(callWing.strike - atmStrike, atmStrike - putWing.strike)
  return { spot: chain.spot, expiry: chain.expiry, lotSize: chain.lotSize, positions, netCredit, estimatedMaxLoss: Math.max(0, widestWing - netCredit) * chain.lotSize }
}

function EntrySuggestion({ setup, lots, onPaper, onTrack }: { setup: EntrySetup; lots: number; onPaper: () => void; onTrack: (fills: number[]) => void }) {
  const [track, setTrack] = useState(false)
  const [fills, setFills] = useState(['', '', '', ''])
  const allFillsEntered = fills.every((fill) => Number.isFinite(Number(fill)) && Number(fill) > 0)
  return <section className="entry-suggestion card">
    <div className="entry-heading"><div><span className="eyebrow">ENTRY CANDIDATE · REVIEW BEFORE TRADING</span><h2>Iron Fly setup is available</h2><p>The video does not specify an entry-time trigger. This alert means a valid ATM straddle and fixed wings near 20Δ are available; it is a setup prompt, not a directional signal.</p></div><span className="candidate-badge">READY TO REVIEW</span></div>
    <div className="entry-stats"><div><span>Spot</span><b>{fmt(setup.spot)}</b></div><div><span>Expiry</span><b>{setup.expiry}</b></div><div><span>Net credit / unit*</span><b>{fmt(setup.netCredit)}</b></div><div><span>Estimated max loss · {lots} lots*</span><b>{money(setup.estimatedMaxLoss * lots)}</b></div></div>
    <div className="table-wrap"><table><thead><tr><th>Action</th><th>Leg</th><th>Live LTP*</th><th>|Δ|</th>{track && <th>Your fill</th>}</tr></thead><tbody>{setup.positions.map(({ role, leg }, index) => <tr key={`${role}-${leg.optionType}`}><td><span className={`pill ${role}`}>{role === 'short' ? 'SELL' : 'BUY'}</span></td><td>{leg.strike} {leg.optionType}</td><td>{fmt(leg.ltp)}</td><td>{fmt(absDelta(leg))}</td>{track && <td><input aria-label={`${leg.strike} ${leg.optionType} fill price`} className="fill-input" type="number" min="0.05" step="0.05" value={fills[index]} onChange={(event) => setFills(fills.map((value, i) => i === index ? event.target.value : value))} placeholder="Actual fill" /></td>}</tr>)}</tbody></table></div>
    <div className="entry-actions"><button className="primary" onClick={onPaper}>Open paper position</button><button className="secondary" onClick={() => setTrack(!track)}>{track ? 'Cancel real tracking' : 'Track my real fills'}</button>{track && <button className="primary" disabled={!allFillsEntered} onClick={() => onTrack(fills.map(Number))}>Start tracking fills</button>}</div>
    <small className="entry-footnote">*Indicative chain LTPs; actual fills can differ. Estimated max loss excludes charges and slippage. Real mode tracks your reported positions and sends no orders.</small>
  </section>
}

export function IronFlyTab({ onNotification }: { onNotification?: (notification: NewAppNotification) => void }) {
  const desktopNotificationsAvailable = 'Notification' in window
  const [settings, setSettings] = useState<Settings>(defaults)
  const [trade, setTrade] = useState<Trade | null>(null)
  const [tradeHistory, setTradeHistory] = useState<Trade[]>([])
  const [stateLoaded, setStateLoaded] = useState(false)
  const [persistenceStatus, setPersistenceStatus] = useState<'loading' | 'saving' | 'saved' | 'error'>('loading')
  const [expiries, setExpiries] = useState<string[]>([])
  const [expiry, setExpiry] = useState('')
  const [chain, setChain] = useState<Chain | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [lastUpdated, setLastUpdated] = useState('')
  const [connected, setConnected] = useState(false)
  const [notice, setNotice] = useState('')
  const [alertsEnabled, setAlertsEnabled] = useState(() => localStorage.getItem('iron-fly:entry-alerts') === 'true')
  const lastNotifiedKeys = useRef(new Set<string>())
  const lastRollReminderAt = useRef(new Map<string, number>())
  const [rollPrices, setRollPrices] = useState<Record<string, { close: string; open: string }>>({})

  useEffect(() => {
    let cancelled = false
    async function loadState() {
      try {
        const saved = await api<{ state: IronFlyState | null }>('/api/ironfly/state')
        let state = saved.state
        if (!state) {
          const legacy = readLegacySaved()
          if (legacy) {
            const imported = await api<{ state: IronFlyState }>('/api/ironfly/state/import', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(legacy),
            })
            state = imported.state
          } else state = { settings: defaults, trade: null, history: [] }
          localStorage.removeItem(STORAGE)
        }
        if (cancelled) return
        setSettings({ ...defaults, ...state.settings })
        setTrade(state.trade)
        setTradeHistory(state.history ?? [])
        setExpiry(state.trade?.expiry ?? '')
        setPersistenceStatus('saved')
        setStateLoaded(true)
      } catch (cause) {
        if (cancelled) return
        setPersistenceStatus('error')
        setError(cause instanceof Error ? `Could not load saved Iron Fly data: ${cause.message}` : 'Could not load saved Iron Fly data.')
      }
    }
    void loadState()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (!stateLoaded) return
    setPersistenceStatus('saving')
    const timer = window.setTimeout(() => {
      void api<{ state: IronFlyState }>('/api/ironfly/state', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings, trade, history: tradeHistory } satisfies IronFlyState),
      }).then(() => {
        localStorage.removeItem(STORAGE)
        setPersistenceStatus('saved')
      }).catch(() => {
        setPersistenceStatus('error')
        setError('Could not save Iron Fly data to the backend database. Your latest changes are still on screen; check the API server before refreshing.')
      })
    }, 250)
    return () => window.clearTimeout(timer)
  }, [stateLoaded, settings, trade, tradeHistory])

  const loadExpiries = useCallback(async () => {
    setError('')
    try {
      const [result, futureResult] = await Promise.all([
        api<{ data: string[] }>('/api/indstocks/market/instruments/expiries?underlying=NIFTY&segment=DERIVATIVE'),
        api<{ data: { count: number; instruments: FutureContract[] } }>('/api/indstocks/market/instruments/search?underlying=NIFTY&segment=DERIVATIVE&instrument_type=FUTIDX&page=1&page_size=100'),
      ])
      const futures = [...(futureResult.data.instruments ?? [])]
      const pages = Math.ceil((futureResult.data.count ?? futures.length) / 100)
      for (let page = 2; page <= pages; page++) {
        const pageResult = await api<{ data: { instruments: FutureContract[] } }>(`/api/indstocks/market/instruments/search?underlying=NIFTY&segment=DERIVATIVE&instrument_type=FUTIDX&page=${page}&page_size=100`)
        futures.push(...(pageResult.data.instruments ?? []))
      }
      const monthlyDates = new Set(futures.map((future) => future.expiry).filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)))
      const dates = (result.data ?? []).filter((date) => monthlyDates.has(date))
      if (!dates.length) throw new Error('Could not identify any monthly NIFTY expiries from the INDstocks futures contracts.')
      setExpiries(dates)
      if (!expiry && dates.length) {
        const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
        setExpiry(dates.find((date) => date >= today) ?? dates[0])
      }
      setConnected(true)
    } catch (e) { setConnected(false); setError(e instanceof Error ? e.message : 'Could not load NIFTY expiries') }
  }, [expiry])

  const refresh = useCallback(async (quiet = false) => {
    if (!expiry) return
    if (!quiet) setBusy(true)
    try {
      const next = await fetchChain(expiry)
      setChain(next); setLastUpdated(new Date().toISOString()); setConnected(true); setError('')
    } catch (e) { setConnected(false); setLastUpdated(''); setError(e instanceof Error ? e.message : 'Could not fetch the option chain') }
    finally { if (!quiet) setBusy(false) }
  }, [expiry])

  useEffect(() => { if (stateLoaded) void loadExpiries() }, [loadExpiries, stateLoaded])
  useEffect(() => { if (stateLoaded && expiry) void refresh() }, [expiry, refresh, stateLoaded])
  useEffect(() => {
    if (!stateLoaded || !expiry) return
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible' && isMarketOpenNow()) void refresh(true) }, 30_000)
    return () => window.clearInterval(timer)
  }, [expiry, refresh, stateLoaded])

  const currentLeg = (leg: PositionLeg) => chain?.legs.find((item) => item.strike === leg.strike && item.optionType === leg.optionType)
  const pnl = useMemo(() => {
    if (!trade) return 0
    return trade.legs.reduce((sum, leg) => {
      const mark = leg.active ? (currentLeg(leg)?.ltp ?? leg.entry) : (leg.exit ?? leg.entry)
      return sum + (leg.role === 'short' ? leg.entry - mark : mark - leg.entry) * trade.lots * (chain?.lotSize ?? 0)
    }, 0)
  }, [trade, chain])

  const suggestedRolls = useMemo(() => {
    if (!trade || !chain) return []
    return (['CE', 'PE'] as const).flatMap((side) => {
      const short = trade.legs.filter((leg) => leg.active && leg.role === 'short' && leg.optionType === side).at(-1)
      if (!short) return []
      const quote = currentLeg(short)
      if (!quote || absDelta(quote) >= settings.triggerDelta) return []
      const candidate = nearestByDelta(chain.legs, side, settings.targetDelta, (leg) => side === 'CE' ? leg.strike > chain.spot : leg.strike < chain.spot)
      return candidate ? [{ short, quote, candidate }] : []
    })
  }, [trade, chain, settings.triggerDelta, settings.targetDelta])

  const entrySetup = useMemo(() => !trade ? buildEntrySetup(chain, settings.wingDelta) : null, [trade, chain, settings.wingDelta])
  const marketIsOpen = isMarketOpenNow()
  const istToday = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const entryAlertKey = entrySetup ? `${istToday}:${entrySetup.expiry}` : ''

  const activeExpiryDays = trade ? Math.ceil((Date.parse(`${trade.expiry}T00:00:00+05:30`) - Date.now()) / 86_400_000) : expiry ? Math.ceil((Date.parse(`${expiry}T00:00:00+05:30`) - Date.now()) / 86_400_000) : null
  const autoExit = activeExpiryDays !== null && Boolean(trade) && activeExpiryDays <= settings.exitDaysBefore
  const profitReady = Boolean(trade) && settings.profitTarget > 0 && pnl >= settings.profitTarget
  const freshMarketQuote = marketIsOpen && Boolean(lastUpdated) && Date.now() - Date.parse(lastUpdated) <= 90_000
  const pendingActions = useMemo(() => {
    const items: PendingAction[] = []
    if (freshMarketQuote && !trade && entrySetup) items.push({ key: `entry:${entryAlertKey}`, title: 'Review Iron Fly entry candidate', detail: `Expiry ${entrySetup.expiry} · ATM ${entrySetup.positions[0].leg.strike} straddle and fixed wings near ${fmt(settings.wingDelta)}Δ.` })
    if (freshMarketQuote) for (const signal of suggestedRolls) items.push({ key: `roll:${signal.short.id}`, title: `${signal.short.optionType} short-leg roll`, detail: `${signal.short.strike} ${signal.short.optionType} delta is ${fmt(absDelta(signal.quote))}; review the ${signal.candidate.strike} re-entry.` })
    if (freshMarketQuote && autoExit && trade) items.push({ key: `expiry:${trade.expiry}`, title: 'Expiry exit window', detail: `${activeExpiryDays} day(s) to expiry; configured exit threshold is ${settings.exitDaysBefore} day(s).` })
    if (freshMarketQuote && profitReady) items.push({ key: `profit:${trade?.startedAt}:${settings.profitTarget}`, title: 'Profit threshold reached', detail: `Tracked P&L ${money(pnl)} has reached the configured ${money(settings.profitTarget)} alert.` })
    return items
  }, [trade, entrySetup, entryAlertKey, settings.wingDelta, settings.exitDaysBefore, settings.profitTarget, suggestedRolls, autoExit, activeExpiryDays, profitReady, pnl, freshMarketQuote])

  useEffect(() => {
    const rollActions = pendingActions.filter(({ key }) => key.startsWith('roll:'))
    const activeKeys = new Set(rollActions.map(({ key }) => key))
    for (const key of lastRollReminderAt.current.keys()) {
      if (!activeKeys.has(key)) lastRollReminderAt.current.delete(key)
    }
    if (!freshMarketQuote || !rollActions.length) return
    // Paper auto-rolls are already applied and logged by the adjustment effect below.
    if (settings.adjustmentMode === 'automatic' && trade?.mode === 'paper') return

    const now = Date.now()
    const due = rollActions.filter(({ key }) => now - (lastRollReminderAt.current.get(key) ?? 0) >= 5 * 60_000)
    if (!due.length) return
    for (const { key } of due) lastRollReminderAt.current.set(key, now)
    setNotice(`Adjustment review needed · ${due.map(({ title, detail }) => `${title}: ${detail}`).join(' · ')} No broker order was sent. This reminder repeats every 5 minutes while the signal remains active.`)
  }, [pendingActions, freshMarketQuote, settings.adjustmentMode, trade?.mode])

  async function enableEntryAlerts() {
    if (!desktopNotificationsAvailable) {
      const localTrustedOrigin = ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname)
      setNotice(window.isSecureContext || localTrustedOrigin
        ? 'This in-app browser does not expose desktop notifications. Open Hedgewall in a supported browser to enable them; localhost does not need SSL.'
        : 'Desktop notifications require HTTPS or a trusted localhost origin in a browser that supports them.')
      return
    }
    const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
    const enabled = permission === 'granted'
    setAlertsEnabled(enabled)
    localStorage.setItem('iron-fly:entry-alerts', String(enabled))
    if (!enabled) setNotice('Desktop notification permission was not granted; in-page entry suggestions remain enabled.')
  }

  function sendTestNotification() {
    const notificationApiAvailable = 'Notification' in window
    const desktopReady = notificationApiAvailable && Notification.permission === 'granted'
    const title = 'Test notification'
    const body = 'Test alert for the Iron Fly tab. No trade action was taken.'
    onNotification?.({ key: `ironfly:test:${Date.now()}`, tab: 'ironfly', title, body })
    setNotice(desktopReady
      ? 'Sending desktop test… A dismissible Iron Fly badge was added. No trade action was taken.'
      : !notificationApiAvailable
        ? 'Test alert added to the Iron Fly inbox. This browser does not expose desktop notifications; localhost does not need SSL.'
        : 'Test alert added to the Iron Fly inbox. Desktop alerts are not enabled in this browser.')
    if (desktopReady) {
      try {
        const notification = new Notification(`Hedgewall · ${title}`, { body })
        let confirmed = false
        notification.onshow = () => {
          confirmed = true
          setNotice('Desktop notification appeared. No trade action was taken.')
        }
        notification.onerror = () => {
          confirmed = true
          setNotice('Chrome failed to display the desktop notification. Check macOS Notifications and Focus settings.')
        }
        window.setTimeout(() => {
          if (!confirmed) setNotice('Chrome accepted the notification request but did not confirm it appeared. Check Notification Center, Focus, and Chrome’s macOS notification settings.')
          notification.close()
        }, 4000)
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'unknown browser error'
        setNotice(`Chrome could not create a desktop notification: ${detail}`)
      }
    }
  }

  useEffect(() => {
    const currentKeys = new Set(pendingActions.map(({ key }) => key))
    if (alertsEnabled && freshMarketQuote && ('Notification' in window) && Notification.permission === 'granted') {
      for (const action of pendingActions) {
        if (lastNotifiedKeys.current.has(action.key)) continue
        const body = `${action.detail} No broker order was placed.`
        onNotification?.({ key: `ironfly:${action.key}`, tab: 'ironfly', title: action.title, body })
        new Notification(action.title, { body })
        lastNotifiedKeys.current.add(action.key)
      }
    }
    for (const key of lastNotifiedKeys.current) if (!currentKeys.has(key)) lastNotifiedKeys.current.delete(key)
  }, [pendingActions, alertsEnabled, freshMarketQuote, onNotification])

  useEffect(() => {
    if (settings.adjustmentMode !== 'automatic' || !suggestedRolls.length || trade?.mode !== 'paper') return
    setTrade((previous) => {
      if (!previous) return previous
      const signals = suggestedRolls.filter(({ short }) => previous.legs.some((leg) => leg.id === short.id && leg.active))
      if (!signals.length) return previous
      const closed = new Map(signals.map(({ short, quote }) => [short.id, quote.ltp]))
      const nextLegs = previous.legs.map((leg) => closed.has(leg.id) ? { ...leg, active: false, exit: closed.get(leg.id) } : leg)
      const additions: PositionLeg[] = signals.map(({ short, candidate }) => ({
        id: crypto.randomUUID(), role: 'short', optionType: short.optionType, strike: candidate.strike,
        entry: candidate.ltp, entryDelta: candidate.delta, active: true, openedAt: new Date().toISOString(),
      }))
      const rolls: RollEvent[] = signals.map(({ short, quote, candidate }) => ({
        at: new Date().toISOString(), side: short.optionType, fromStrike: short.strike,
        toStrike: candidate.strike, closePrice: quote.ltp, openPrice: candidate.ltp,
      }))
      setNotice(`Automatic paper adjustment recorded for ${signals.map(({ short }) => short.optionType).join(' and ')}.`)
      return { ...previous, legs: [...nextLegs, ...additions], rolls: [...previous.rolls, ...rolls] }
    })
  }, [settings.adjustmentMode, suggestedRolls, trade?.mode])

  function startPaperTrade() {
    if (!chain || !chain.legs.length || !chain.lotSize) return
    const atmStrike = [...new Set(chain.legs.map((leg) => leg.strike))].sort((a, b) => Math.abs(a - chain.spot) - Math.abs(b - chain.spot))[0]
    const shortCall = chain.legs.find((leg) => leg.strike === atmStrike && leg.optionType === 'CE')
    const shortPut = chain.legs.find((leg) => leg.strike === atmStrike && leg.optionType === 'PE')
    const callWing = nearestByDelta(chain.legs, 'CE', settings.wingDelta, (leg) => leg.strike > atmStrike)
    const putWing = nearestByDelta(chain.legs, 'PE', settings.wingDelta, (leg) => leg.strike < atmStrike)
    if (!shortCall || !shortPut || !callWing || !putWing) { setError('Could not find all four legs in this chain. Refresh or choose another expiry.'); return }
    const now = new Date().toISOString()
    setTrade({ mode: 'paper', lots: settings.lots, expiry: chain.expiry, startedAt: now, spotAtEntry: chain.spot, rolls: [], legs: [
      { id: crypto.randomUUID(), role: 'short', optionType: 'CE', strike: shortCall.strike, entry: shortCall.ltp, entryDelta: shortCall.delta, active: true, openedAt: now },
      { id: crypto.randomUUID(), role: 'short', optionType: 'PE', strike: shortPut.strike, entry: shortPut.ltp, entryDelta: shortPut.delta, active: true, openedAt: now },
      { id: crypto.randomUUID(), role: 'wing', optionType: 'CE', strike: callWing.strike, entry: callWing.ltp, entryDelta: callWing.delta, active: true, openedAt: now },
      { id: crypto.randomUUID(), role: 'wing', optionType: 'PE', strike: putWing.strike, entry: putWing.ltp, entryDelta: putWing.delta, active: true, openedAt: now },
    ] })
    setNotice('Paper Iron Fly opened from the latest option chain. No broker order was sent.')
  }

  function startTracking(setup: EntrySetup, fills: number[]) {
    const now = new Date().toISOString()
    setTrade({ mode: 'tracked', lots: settings.lots, expiry: setup.expiry, startedAt: now, spotAtEntry: setup.spot, rolls: [], legs: setup.positions.map(({ role, leg }, index) => ({
      id: crypto.randomUUID(), role, optionType: leg.optionType, strike: leg.strike, entry: fills[index], entryDelta: leg.delta, active: true, openedAt: now,
    })) })
    setNotice('Started tracking your reported real fills. No orders were sent.')
  }

  function rollPaperLeg(side: Side, from: PositionLeg, closePrice: number, to: OptionLeg, openPrice = to.ltp) {
    if (!trade) return
    const at = new Date().toISOString()
    setTrade({ ...trade, legs: [...trade.legs.map((leg) => leg.id === from.id ? { ...leg, active: false, exit: closePrice } : leg), {
      id: crypto.randomUUID(), role: 'short', optionType: side, strike: to.strike, entry: openPrice, entryDelta: to.delta, active: true, openedAt: at,
    }], rolls: [...trade.rolls, { at, side, fromStrike: from.strike, toStrike: to.strike, closePrice, openPrice }] })
    setNotice(`${side} ${trade.mode === 'paper' ? 'paper roll' : 'real fill'} recorded: ${from.strike} → ${to.strike}.`)
  }

  function closePaperTrade() {
    if (!trade) return
    const closedAt = new Date().toISOString()
    setTradeHistory((history) => [{ ...trade, closedAt, finalPnl: pnl }, ...history])
    setTrade(null)
    setNotice(`${trade.mode === 'paper' ? 'Paper position' : 'Position tracker'} closed. Final displayed P&L: ${money(pnl)}.`)
  }

  const expiryDays = activeExpiryDays

  return <main className="shell ironfly-root">
    <header className="topbar"><div><div className="eyebrow">STRATEGY MONITOR</div><h1>Iron Fly</h1><p>Live setup suggestions, paper positions, and tracking for fills you place yourself.</p></div><div className="topbar-actions"><span className={`persistence-badge ${persistenceStatus}`} role="status">{persistenceStatus === 'loading' ? 'Loading saved state…' : persistenceStatus === 'saving' ? 'Saving to database…' : persistenceStatus === 'error' ? 'Database save issue' : 'Saved to SQLite'}</span><div className={`connection ${connected ? 'online' : 'offline'}`}><i />{connected ? 'INDstocks connected' : 'Data unavailable'}</div><button className="secondary" onClick={sendTestNotification}>Test notification</button><button className="secondary" onClick={() => void enableEntryAlerts()} disabled={!desktopNotificationsAvailable} title={!desktopNotificationsAvailable ? 'This browser does not expose the desktop Notification API; use a supported browser. localhost needs no SSL.' : undefined}>{!desktopNotificationsAvailable ? 'Desktop alerts unavailable here' : alertsEnabled ? 'Desktop alerts on' : 'Enable desktop alerts'}</button></div></header>
    <section className="notice"><strong>No orders are sent from this page.</strong> Entry suggestions are rule-based setup prompts from the video. Real mode tracks the actual fills you enter; automatic adjustments only run in paper mode.</section>
    <section className="controls card">
      <div className="section-head"><div><h2>Strategy rules</h2><p>Editable interpretation of the video walkthrough.</p></div><button className="secondary" onClick={() => void refresh()} disabled={!stateLoaded || busy || !expiry}>{busy ? 'Refreshing…' : 'Refresh chain'}</button></div>
      <div className="settings-grid">
        <label>Monthly expiry<select value={expiry} disabled={!stateLoaded || Boolean(trade)} onChange={(e) => setExpiry(e.target.value)}>{expiries.map((date) => <option key={date} value={date}>{date}</option>)}</select><small>Only dates shared by the NIFTY option expiries and monthly index futures are shown.</small></label>
        <label>Roll trigger |Δ|<input disabled={!stateLoaded} type="number" min="0.05" max="0.49" step="0.01" value={settings.triggerDelta} onChange={(e) => setSettings({ ...settings, triggerDelta: Number(e.target.value) })} /></label>
        <label>Re-entry target |Δ|<input disabled={!stateLoaded} type="number" min="0.1" max="0.8" step="0.01" value={settings.targetDelta} onChange={(e) => setSettings({ ...settings, targetDelta: Number(e.target.value) })} /></label>
        <label>Protective wing |Δ|<input disabled={!stateLoaded} type="number" min="0.05" max="0.49" step="0.01" value={settings.wingDelta} onChange={(e) => setSettings({ ...settings, wingDelta: Number(e.target.value) })} /></label>
        <label>Adjustment behavior<select disabled={!stateLoaded} value={settings.adjustmentMode} onChange={(e) => setSettings({ ...settings, adjustmentMode: e.target.value as Settings['adjustmentMode'] })}><option value="manual">Manual · confirm each roll</option><option value="automatic">Automatic · paper rolls</option></select><small>Automatic mode only records simulated fills in this paper workspace.</small></label>
        <label>Exit alert (days to expiry)<input disabled={!stateLoaded} type="number" min="0" max="10" step="1" value={settings.exitDaysBefore} onChange={(e) => setSettings({ ...settings, exitDaysBefore: Number(e.target.value) })} /></label>
          <label>Lots<input disabled={!stateLoaded} type="number" min="1" step="1" value={settings.lots} onChange={(e) => setSettings({ ...settings, lots: Math.max(1, Number(e.target.value)) })} /><small>{chain?.lotSize ? `${settings.lots * chain.lotSize} units per leg · lot size from the contract master.` : 'Waiting for contract lot size.'}</small></label>
        <label>Optional profit alert (₹)<input disabled={!stateLoaded} type="number" min="0" step="500" value={settings.profitTarget} onChange={(e) => setSettings({ ...settings, profitTarget: Math.max(0, Number(e.target.value)) })} /><small>Zero disables this alert. Video’s profit-taking was discretionary.</small></label>
      </div>
    </section>
    {error && <section className="error">{error} <button onClick={() => { setError(''); void loadExpiries() }}>Retry</button></section>}
    {notice && <div className="toast" role="status">{notice}<button aria-label="Dismiss" onClick={() => setNotice('')}>×</button></div>}
    {chain && <section className="market-strip"><div><span>NIFTY spot</span><strong>{fmt(chain.spot)}</strong></div><div><span>Chain expiry</span><strong>{chain.expiry}</strong></div><div><span>Expiry in</span><strong>{expiryDays ?? '—'} days</strong></div><div><span>Contract size</span><strong>{chain.lotSize ? `${chain.lotSize} / lot` : 'Unavailable'}</strong></div><div><span>Last quote</span><strong>{lastUpdated ? new Date(lastUpdated).toLocaleTimeString('en-IN') : '—'}</strong></div></section>}

    {!stateLoaded ? <section className="start-card card"><div className="start-icon">…</div><div><h2>Loading saved Iron Fly data</h2><p>Opening positions and strategy settings are being restored from the backend database.</p></div></section> : !trade ? entrySetup ? <EntrySuggestion setup={entrySetup} lots={settings.lots} onPaper={startPaperTrade} onTrack={(fills) => startTracking(entrySetup, fills)} /> : <section className="start-card card"><div className="start-icon">…</div><div><h2>Waiting for a valid entry setup</h2><p>Need a live option chain, contract lot size, an ATM call/put, and same-side wings near the configured delta. Refresh the chain or choose another expiry.</p></div><button className="secondary" onClick={() => void refresh()} disabled={busy || !expiry}>{busy ? 'Refreshing…' : 'Refresh chain'}</button></section> : <>
      <section className="verdict-row">
        <article className="card pnl-card"><span>{trade.mode === 'paper' ? 'Open paper position · P&L' : 'Tracked real position · P&L'}</span><strong className={pnl >= 0 ? 'positive' : 'negative'}>{money(pnl)}</strong><small>{trade.lots} lots × {chain?.lotSize ?? 0} units per leg · mark-to-market from latest chain</small></article>
        <article className={`card alert-card ${autoExit || profitReady || suggestedRolls.length ? 'alert-on' : ''}`}><span>Rule status</span><strong>{autoExit ? 'Expiry exit window' : profitReady ? 'Profit alert reached' : suggestedRolls.length ? `${suggestedRolls.length} roll signal${suggestedRolls.length > 1 ? 's' : ''}` : 'No roll trigger'}</strong><small>{autoExit ? `Configured exit threshold: ${settings.exitDaysBefore} day(s) before expiry.` : profitReady ? 'Configured profit threshold reached.' : 'Automatically refreshes every 30 seconds during NSE market hours while this page is visible. Unresolved manual roll signals repeat as a dismissible toast every 5 minutes.'}</small></article>
      </section>
      <section className="card"><div className="section-head"><div><h2>Position legs</h2><p>Wings stay fixed when a short leg is rolled, matching the video’s baseline rule.</p></div><button className="danger" onClick={closePaperTrade}>{trade.mode === 'paper' ? 'Close paper position' : 'Stop tracking'}</button></div>
        <div className="table-wrap"><table><thead><tr><th>Leg</th><th>Option</th><th>Entry</th><th>Entry |Δ|</th><th>Now</th><th>Current |Δ|</th><th>Leg P&amp;L</th><th>Status</th></tr></thead><tbody>{trade.legs.map((leg) => {
          const live = currentLeg(leg), mark = live?.ltp ?? leg.entry, legPnl = (leg.role === 'short' ? leg.entry - mark : mark - leg.entry) * trade.lots * (chain?.lotSize ?? 0)
          return <tr key={leg.id} className={!leg.active ? 'muted-row' : ''}><td><span className={`pill ${leg.role}`}>{leg.role === 'short' ? 'SHORT' : 'WING'}</span></td><td>{leg.strike} {leg.optionType}</td><td>{fmt(leg.entry)}</td><td>{fmt(Math.abs(leg.entryDelta))}</td><td>{leg.active ? fmt(mark) : '—'}</td><td>{leg.active && live ? fmt(absDelta(live)) : '—'}</td><td className={leg.active ? (legPnl >= 0 ? 'positive' : 'negative') : ''}>{leg.active ? money(legPnl) : 'closed'}</td><td>{leg.active ? 'Open' : 'Rolled'}</td></tr>
        })}</tbody></table></div>
      </section>
      {suggestedRolls.map(({ short, quote, candidate }) => {
        const prices = rollPrices[short.id] ?? { close: '', open: '' }
        const validRealFills = Number(prices.close) > 0 && Number(prices.open) > 0
        return <section className="roll-card" key={short.id}><div><span className="eyebrow">ROLL SIGNAL · {short.optionType}</span><h3>{short.strike} {short.optionType} is now |Δ| {fmt(absDelta(quote))}</h3><p>Below the configured {fmt(settings.triggerDelta)} trigger. Suggested same-side re-entry: {candidate.strike} {candidate.optionType} at |Δ| {fmt(absDelta(candidate))}.</p>{trade.mode === 'tracked' && <div className="roll-fill-fields"><label>Actual close fill<input type="number" min="0.05" step="0.05" value={prices.close} onChange={(event) => setRollPrices({ ...rollPrices, [short.id]: { ...prices, close: event.target.value } })} /></label><label>Actual re-entry fill<input type="number" min="0.05" step="0.05" value={prices.open} onChange={(event) => setRollPrices({ ...rollPrices, [short.id]: { ...prices, open: event.target.value } })} /></label></div>}</div><button className="primary" disabled={trade.mode === 'tracked' && !validRealFills} onClick={() => rollPaperLeg(short.optionType, short, trade.mode === 'paper' ? quote.ltp : Number(prices.close), candidate, trade.mode === 'paper' ? candidate.ltp : Number(prices.open))}>{trade.mode === 'paper' ? 'Record paper roll' : 'Record completed real roll'}</button></section>
      })}
      <section className="card history"><div className="section-head"><div><h2>Roll history</h2><p>{trade.mode === 'paper' ? 'Simulated fills use observed LTPs.' : 'Real rolls use the fill prices you entered.'}</p></div><span className="count">{trade.rolls.length} rolls</span></div>{trade.rolls.length ? <ol>{trade.rolls.map((event, i) => <li key={`${event.at}-${i}`}><b>{event.side}</b> {event.fromStrike} → {event.toStrike}<span>closed {fmt(event.closePrice)} · opened {fmt(event.openPrice)} · {new Date(event.at).toLocaleString('en-IN')}</span></li>)}</ol> : <div className="empty">No rolls recorded yet.</div>}</section>
    </>}
    {stateLoaded && tradeHistory.length > 0 && <section className="card history"><div className="section-head"><div><h2>Closed position history</h2><p>Saved in the backend database so closing a position doesn’t erase its record.</p></div><span className="count">{tradeHistory.length} trades</span></div><ol>{tradeHistory.map((item, index) => <li key={`${item.startedAt}-${index}`}><b>{item.mode === 'paper' ? 'Paper' : 'Tracked'} · {item.expiry}</b> {item.lots} lots · {item.legs.length} legs<span>opened {new Date(item.startedAt).toLocaleString('en-IN')} · closed {item.closedAt ? new Date(item.closedAt).toLocaleString('en-IN') : '—'} · final P&amp;L {item.finalPnl === undefined ? '—' : money(item.finalPnl)} · {item.rolls.length} rolls</span></li>)}</ol></section>}
    <footer>Strategy is independent of Hedgewall signals. Entry and roll alerts are not broker orders or trade recommendations. Historical backtesting is not included: available historical candles do not contain historical option-chain Greeks needed to replay delta triggers faithfully.</footer>
  </main>
}

