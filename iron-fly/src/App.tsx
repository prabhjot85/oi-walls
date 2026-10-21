import { useCallback, useEffect, useMemo, useState } from 'react'

type Side = 'CE' | 'PE'
type OptionLeg = { strike: number; optionType: Side; ltp: number; delta: number; iv?: number; securityId?: string; lotSize?: number }
type PositionLeg = { id: string; role: 'short' | 'wing'; optionType: Side; strike: number; entry: number; entryDelta: number; active: boolean; openedAt: string; exit?: number }
type RollEvent = { at: string; side: Side; fromStrike: number; toStrike: number; closePrice: number; openPrice: number }
type Trade = { expiry: string; startedAt: string; spotAtEntry: number; legs: PositionLeg[]; rolls: RollEvent[] }
type Settings = { triggerDelta: number; targetDelta: number; wingDelta: number; exitDaysBefore: number; lots: number; profitTarget: number; adjustmentMode: 'manual' | 'automatic' }
type Chain = { spot: number; expiry: string; legs: OptionLeg[]; lotSize: number }

const STORAGE = 'iron-fly-paper-lab-v1'
const defaults: Settings = { triggerDelta: 0.2, targetDelta: 0.4, wingDelta: 0.2, exitDaysBefore: 1, lots: 2, profitTarget: 0, adjustmentMode: 'manual' }
const num = (v: unknown) => Number(v)
const money = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`
const fmt = (n: number, d = 2) => Number.isFinite(n) ? n.toLocaleString('en-IN', { maximumFractionDigits: d }) : '—'
const absDelta = (leg: OptionLeg) => Math.abs(leg.delta)

async function api<T>(url: string): Promise<T> {
  const response = await fetch(url)
  const body = await response.json()
  if (!response.ok) throw new Error(body.message ?? body.debug_info ?? `Request failed (${response.status})`)
  return body as T
}

async function fetchChain(expiry: string): Promise<Chain> {
  const [body, firstPage] = await Promise.all([
    api<{ data: { underlying_ltp: number; expiry: string; strikes: Record<string, { ce?: Record<string, unknown>; pe?: Record<string, unknown> }> } }>(
      `/api/indstocks/market/option-chain?exchange=NSE&segment=INDEX&underlying-scrip=40000001&expiry=${encodeURIComponent(expiry)}&strike_count=30`,
    ),
    api<{ data: { count: number; instruments: Array<{ security_id: string; strike_price: number; option_type: Side; lot_size: number }> } }>(
      `/api/indstocks/market/instruments/search?underlying=NIFTY&segment=DERIVATIVE&instrument_type=OPTIDX&expiry=${encodeURIComponent(expiry)}&page=1&page_size=100`,
    ),
  ])
  const contracts = [...(firstPage.data.instruments ?? [])]
  const pages = Math.ceil((firstPage.data.count ?? contracts.length) / 100)
  for (let page = 2; page <= pages; page++) {
    const result = await api<{ data: { instruments: typeof contracts } }>(`/api/indstocks/market/instruments/search?underlying=NIFTY&segment=DERIVATIVE&instrument_type=OPTIDX&expiry=${encodeURIComponent(expiry)}&page=${page}&page_size=100`)
    contracts.push(...(result.data.instruments ?? []))
  }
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

function readSaved(): { settings: Settings; trade: Trade | null } {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE) ?? '{}') as { settings?: Settings; trade?: Trade | null }
    return { settings: { ...defaults, ...value.settings }, trade: value.trade ?? null }
  } catch { return { settings: defaults, trade: null } }
}

function nearestByDelta(legs: OptionLeg[], side: Side, target: number, predicate: (leg: OptionLeg) => boolean) {
  return legs.filter((leg) => leg.optionType === side && predicate(leg)).sort((a, b) => Math.abs(absDelta(a) - target) - Math.abs(absDelta(b) - target))[0]
}

function App() {
  const saved = useMemo(readSaved, [])
  const [settings, setSettings] = useState<Settings>(saved.settings)
  const [trade, setTrade] = useState<Trade | null>(saved.trade)
  const [expiries, setExpiries] = useState<string[]>([])
  const [expiry, setExpiry] = useState(saved.trade?.expiry ?? '')
  const [chain, setChain] = useState<Chain | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [lastUpdated, setLastUpdated] = useState('')
  const [connected, setConnected] = useState(false)
  const [notice, setNotice] = useState('')

  useEffect(() => { localStorage.setItem(STORAGE, JSON.stringify({ settings, trade })) }, [settings, trade])

  const loadExpiries = useCallback(async () => {
    setError('')
    try {
      const result = await api<{ data: string[] }>('/api/indstocks/market/instruments/expiries?underlying=NIFTY&segment=DERIVATIVE')
      const dates = result.data ?? []
      setExpiries(dates)
      if (!expiry && dates.length) {
        const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
        const monthlyLike = dates.find((d) => (Date.parse(`${d}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000 >= 20)
        setExpiry(monthlyLike ?? dates[0])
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
    } catch (e) { setConnected(false); setError(e instanceof Error ? e.message : 'Could not fetch the option chain') }
    finally { if (!quiet) setBusy(false) }
  }, [expiry])

  useEffect(() => { void loadExpiries() }, [loadExpiries])
  useEffect(() => { if (expiry) void refresh() }, [expiry, refresh])
  useEffect(() => {
    if (!trade || !expiry) return
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void refresh(true) }, 30_000)
    return () => window.clearInterval(timer)
  }, [trade, expiry, refresh])

  const currentLeg = (leg: PositionLeg) => chain?.legs.find((item) => item.strike === leg.strike && item.optionType === leg.optionType)
  const pnl = useMemo(() => {
    if (!trade) return 0
    return trade.legs.reduce((sum, leg) => {
      const mark = leg.active ? (currentLeg(leg)?.ltp ?? leg.entry) : (leg.exit ?? leg.entry)
      return sum + (leg.role === 'short' ? leg.entry - mark : mark - leg.entry) * settings.lots * (chain?.lotSize ?? 0)
    }, 0)
  }, [trade, chain, settings.lots])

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

  useEffect(() => {
    if (settings.adjustmentMode !== 'automatic' || !suggestedRolls.length) return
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
  }, [settings.adjustmentMode, suggestedRolls])

  function startPaperTrade() {
    if (!chain || !chain.legs.length || !chain.lotSize) return
    const atmStrike = [...new Set(chain.legs.map((leg) => leg.strike))].sort((a, b) => Math.abs(a - chain.spot) - Math.abs(b - chain.spot))[0]
    const shortCall = chain.legs.find((leg) => leg.strike === atmStrike && leg.optionType === 'CE')
    const shortPut = chain.legs.find((leg) => leg.strike === atmStrike && leg.optionType === 'PE')
    const callWing = nearestByDelta(chain.legs, 'CE', settings.wingDelta, (leg) => leg.strike > atmStrike)
    const putWing = nearestByDelta(chain.legs, 'PE', settings.wingDelta, (leg) => leg.strike < atmStrike)
    if (!shortCall || !shortPut || !callWing || !putWing) { setError('Could not find all four legs in this chain. Refresh or choose another expiry.'); return }
    const now = new Date().toISOString()
    setTrade({ expiry: chain.expiry, startedAt: now, spotAtEntry: chain.spot, rolls: [], legs: [
      { id: crypto.randomUUID(), role: 'short', optionType: 'CE', strike: shortCall.strike, entry: shortCall.ltp, entryDelta: shortCall.delta, active: true, openedAt: now },
      { id: crypto.randomUUID(), role: 'short', optionType: 'PE', strike: shortPut.strike, entry: shortPut.ltp, entryDelta: shortPut.delta, active: true, openedAt: now },
      { id: crypto.randomUUID(), role: 'wing', optionType: 'CE', strike: callWing.strike, entry: callWing.ltp, entryDelta: callWing.delta, active: true, openedAt: now },
      { id: crypto.randomUUID(), role: 'wing', optionType: 'PE', strike: putWing.strike, entry: putWing.ltp, entryDelta: putWing.delta, active: true, openedAt: now },
    ] })
    setNotice('Paper Iron Fly opened from the latest option chain. No broker order was sent.')
  }

  function rollPaperLeg(side: Side, from: PositionLeg, closePrice: number, to: OptionLeg) {
    if (!trade) return
    const at = new Date().toISOString()
    setTrade({ ...trade, legs: [...trade.legs.map((leg) => leg.id === from.id ? { ...leg, active: false, exit: closePrice } : leg), {
      id: crypto.randomUUID(), role: 'short', optionType: side, strike: to.strike, entry: to.ltp, entryDelta: to.delta, active: true, openedAt: at,
    }], rolls: [...trade.rolls, { at, side, fromStrike: from.strike, toStrike: to.strike, closePrice, openPrice: to.ltp }] })
    setNotice(`${side} paper roll recorded: ${from.strike} → ${to.strike}.`)
  }

  function closePaperTrade() {
    if (!trade) return
    setTrade(null)
    setNotice(`Paper position closed. Final displayed P&L: ${money(pnl)} per configured unit.`)
  }

  const expiryDays = expiry ? Math.ceil((Date.parse(`${expiry}T00:00:00+05:30`) - Date.now()) / 86400000) : null
  const autoExit = expiryDays !== null && expiryDays <= settings.exitDaysBefore
  const profitReady = settings.profitTarget > 0 && pnl >= settings.profitTarget

  return <main className="shell">
    <header className="topbar"><div><div className="eyebrow">SEPARATE PAPER STRATEGY LAB</div><h1>Iron Fly</h1><p>Monthly expiry volatility strategy · simulated entries and rolls only</p></div><div className={`connection ${connected ? 'online' : 'offline'}`}><i />{connected ? 'INDstocks connected' : 'Data unavailable'}</div></header>
    <section className="notice"><strong>Paper mode only.</strong> This page reads live quotes and Greeks, records hypothetical fills in this browser, and never places orders. Delta signals depend on the provider’s current chain snapshot.</section>
    <section className="controls card">
      <div className="section-head"><div><h2>Strategy rules</h2><p>Editable interpretation of the video walkthrough.</p></div><button className="secondary" onClick={() => void refresh()} disabled={busy || !expiry}>{busy ? 'Refreshing…' : 'Refresh chain'}</button></div>
      <div className="settings-grid">
        <label>Expiry<select value={expiry} onChange={(e) => setExpiry(e.target.value)}>{expiries.map((date) => <option key={date} value={date}>{date}</option>)}</select><small>Default chooses the first listed expiry at least 20 days away; verify it is the intended monthly contract.</small></label>
        <label>Roll trigger |Δ|<input type="number" min="0.05" max="0.49" step="0.01" value={settings.triggerDelta} onChange={(e) => setSettings({ ...settings, triggerDelta: Number(e.target.value) })} /></label>
        <label>Re-entry target |Δ|<input type="number" min="0.1" max="0.8" step="0.01" value={settings.targetDelta} onChange={(e) => setSettings({ ...settings, targetDelta: Number(e.target.value) })} /></label>
        <label>Protective wing |Δ|<input type="number" min="0.05" max="0.49" step="0.01" value={settings.wingDelta} onChange={(e) => setSettings({ ...settings, wingDelta: Number(e.target.value) })} /></label>
        <label>Adjustment behavior<select value={settings.adjustmentMode} onChange={(e) => setSettings({ ...settings, adjustmentMode: e.target.value as Settings['adjustmentMode'] })}><option value="manual">Manual · confirm each roll</option><option value="automatic">Automatic · paper rolls</option></select><small>Automatic mode only records simulated fills in this paper workspace.</small></label>
        <label>Exit alert (days to expiry)<input type="number" min="0" max="10" step="1" value={settings.exitDaysBefore} onChange={(e) => setSettings({ ...settings, exitDaysBefore: Number(e.target.value) })} /></label>
          <label>Lots<input type="number" min="1" step="1" value={settings.lots} onChange={(e) => setSettings({ ...settings, lots: Math.max(1, Number(e.target.value)) })} /><small>{chain?.lotSize ? `${settings.lots * chain.lotSize} units per leg · lot size from the contract master.` : 'Waiting for contract lot size.'}</small></label>
        <label>Optional profit alert (₹)<input type="number" min="0" step="500" value={settings.profitTarget} onChange={(e) => setSettings({ ...settings, profitTarget: Math.max(0, Number(e.target.value)) })} /><small>Zero disables this alert. Video’s profit-taking was discretionary.</small></label>
      </div>
    </section>
    {error && <section className="error">{error} <button onClick={() => { setError(''); void loadExpiries() }}>Retry</button></section>}
    {notice && <div className="toast" role="status">{notice}<button aria-label="Dismiss" onClick={() => setNotice('')}>×</button></div>}
    {chain && <section className="market-strip"><div><span>NIFTY spot</span><strong>{fmt(chain.spot)}</strong></div><div><span>Chain expiry</span><strong>{chain.expiry}</strong></div><div><span>Expiry in</span><strong>{expiryDays ?? '—'} days</strong></div><div><span>Contract size</span><strong>{chain.lotSize ? `${chain.lotSize} / lot` : 'Unavailable'}</strong></div><div><span>Last quote</span><strong>{lastUpdated ? new Date(lastUpdated).toLocaleTimeString('en-IN') : '—'}</strong></div></section>}

    {!trade ? <section className="start-card card"><div className="start-icon">＋</div><div><h2>Start a paper Iron Fly</h2><p>Opens {settings.lots} lots ({(chain?.lotSize ?? 0) * settings.lots} units per leg) using the closest listed strike to spot and fixed wings near the configured absolute delta. Check the four legs before relying on the simulation.</p></div><button className="primary" disabled={!chain || !chain.lotSize || busy} onClick={startPaperTrade}>Open paper position</button></section> : <>
      <section className="verdict-row">
        <article className="card pnl-card"><span>Open position · paper P&amp;L</span><strong className={pnl >= 0 ? 'positive' : 'negative'}>{money(pnl)}</strong><small>{settings.lots} lots × {chain?.lotSize ?? 0} units per leg · mark-to-market from latest chain</small></article>
        <article className={`card alert-card ${autoExit || profitReady ? 'alert-on' : ''}`}><span>Rule status</span><strong>{autoExit ? 'Expiry exit window' : profitReady ? 'Profit alert reached' : suggestedRolls.length ? `${suggestedRolls.length} roll signal${suggestedRolls.length > 1 ? 's' : ''}` : 'No roll trigger'}</strong><small>{autoExit ? `Configured exit threshold: ${settings.exitDaysBefore} day(s) before expiry.` : profitReady ? 'Configured profit threshold reached.' : 'Polls the live chain every 30 seconds while this page is visible.'}</small></article>
      </section>
      <section className="card"><div className="section-head"><div><h2>Position legs</h2><p>Wings stay fixed when a short leg is rolled, matching the video’s baseline rule.</p></div><button className="danger" onClick={closePaperTrade}>Close paper position</button></div>
        <div className="table-wrap"><table><thead><tr><th>Leg</th><th>Option</th><th>Entry</th><th>Entry |Δ|</th><th>Now</th><th>Current |Δ|</th><th>Leg P&amp;L</th><th>Status</th></tr></thead><tbody>{trade.legs.map((leg) => {
          const live = currentLeg(leg), mark = live?.ltp ?? leg.entry, legPnl = (leg.role === 'short' ? leg.entry - mark : mark - leg.entry) * settings.lots * (chain?.lotSize ?? 0)
          return <tr key={leg.id} className={!leg.active ? 'muted-row' : ''}><td><span className={`pill ${leg.role}`}>{leg.role === 'short' ? 'SHORT' : 'WING'}</span></td><td>{leg.strike} {leg.optionType}</td><td>{fmt(leg.entry)}</td><td>{fmt(Math.abs(leg.entryDelta))}</td><td>{leg.active ? fmt(mark) : '—'}</td><td>{leg.active && live ? fmt(absDelta(live)) : '—'}</td><td className={leg.active ? (legPnl >= 0 ? 'positive' : 'negative') : ''}>{leg.active ? money(legPnl) : 'closed'}</td><td>{leg.active ? 'Open' : 'Rolled'}</td></tr>
        })}</tbody></table></div>
      </section>
      {suggestedRolls.map(({ short, quote, candidate }) => <section className="roll-card" key={short.id}><div><span className="eyebrow">ROLL SIGNAL · {short.optionType}</span><h3>{short.strike} {short.optionType} is now |Δ| {fmt(absDelta(quote))}</h3><p>Below the configured {fmt(settings.triggerDelta)} trigger. Suggested same-side re-entry: {candidate.strike} {candidate.optionType} at |Δ| {fmt(absDelta(candidate))}.</p></div><button className="primary" onClick={() => rollPaperLeg(short.optionType, short, quote.ltp, candidate)}>Record paper roll</button></section>)}
      <section className="card history"><div className="section-head"><div><h2>Roll history</h2><p>Simulated fills use the latest observed LTP, not guaranteed execution prices.</p></div><span className="count">{trade.rolls.length} rolls</span></div>{trade.rolls.length ? <ol>{trade.rolls.map((event, i) => <li key={`${event.at}-${i}`}><b>{event.side}</b> {event.fromStrike} → {event.toStrike}<span>closed {fmt(event.closePrice)} · opened {fmt(event.openPrice)} · {new Date(event.at).toLocaleString('en-IN')}</span></li>)}</ol> : <div className="empty">No paper rolls recorded yet.</div>}</section>
    </>}
    <footer>Strategy is independent of Hedgewall signals. Educational simulation only. Historical backtesting is not included: the available historical candles do not contain historical option-chain Greeks needed to replay these delta triggers faithfully.</footer>
  </main>
}

export default App
