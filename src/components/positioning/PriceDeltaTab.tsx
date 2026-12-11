import { useEffect, useMemo, useState } from 'react'
import { PriceDeltaDashboard } from './PriceDeltaDashboard'
import { usePositioningStore } from '../../store/positioningStore'
import { INDEX_SYMBOLS, INSTRUMENT_LABELS, STOCK_SYMBOLS, type InstrumentSymbol } from '../../types/market'

function indiaDate(at: string): string {
  return new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

function sessionLabel(day: string): string {
  return new Date(`${day}T00:00:00+05:30`).toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short',
  })
}

function clockLabel(at: string): string {
  return new Date(at).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
}

export function PriceDeltaTab({ active }: { active: boolean }) {
  const { activeSymbol, setActiveSymbol, liveSnapshots, availableSessions, availableExpiries, activeExpiry, setActiveExpiry, loading, error, load, useMock, lastRefreshed } = usePositioningStore()
  const [requestedSession, setRequestedSession] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(-1)
  const today = indiaDate(new Date().toISOString())
  const sessions = availableSessions.slice().sort()
  const defaultSession = sessions.includes(today) ? today : sessions.at(-1) ?? ''
  const session = sessions.includes(requestedSession) ? requestedSession : defaultSession
  const history = useMemo(
    () => liveSnapshots.filter((snapshot) => indiaDate(snapshot.at) === session && (!activeExpiry || snapshot.expiry === activeExpiry)),
    [liveSnapshots, session, activeExpiry],
  )
  const activeIndex = history.length ? (selectedIndex < 0 ? history.length - 1 : Math.min(selectedIndex, history.length - 1)) : -1
  const current = activeIndex >= 0 ? history[activeIndex] : null

  useEffect(() => {
    if (active && !useMock) void load(activeSymbol, session || undefined, activeExpiry)
  }, [active, activeSymbol, activeExpiry, load, session, useMock])

  useEffect(() => {
    setSelectedIndex(-1)
  }, [activeSymbol, activeExpiry, session])

  const moveReplay = (direction: -1 | 1) => {
    if (!history.length) return
    setSelectedIndex(Math.max(0, Math.min(history.length - 1, activeIndex + direction)))
  }

  return <main className="positioning-tab price-delta-page" style={{ display: active ? 'block' : 'none' }}>
    <header className="tab-header price-delta-page-header">
      <div><div className="eyebrow">PRICE STRUCTURE · OPTION EXPOSURE</div><h1 className="tab-title">Price × Delta</h1><p>Track spot against call/put walls, zero gamma exposure, and the per-strike exposure profile.</p></div>
      <div className="price-delta-page-refresh"><span>{loading ? 'Refreshing…' : lastRefreshed ? `Updated ${lastRefreshed.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : 'Saved session data'}</span><button type="button" className="secondary" onClick={() => void load(activeSymbol, session || undefined)} disabled={loading}>Refresh</button></div>
    </header>

    <section className="card price-delta-page-controls" aria-label="Price and delta controls">
      <label>Instrument<select aria-label="Price delta instrument" value={activeSymbol} onChange={(event) => {
        const symbol = event.target.value as InstrumentSymbol
        setRequestedSession('')
        setSelectedIndex(-1)
        setActiveSymbol(symbol)
      }}>{([['Indices', INDEX_SYMBOLS], ['Stocks', STOCK_SYMBOLS]] as const).map(([group, symbols]) => <optgroup key={group} label={group}>{symbols.map((symbol) => <option key={symbol} value={symbol}>{INSTRUMENT_LABELS[symbol]}</option>)}</optgroup>)}</select></label>
      <label>Session<select aria-label="Price delta session" value={session} disabled={!sessions.length} onChange={(event) => {
        setRequestedSession(event.target.value)
        setSelectedIndex(-1)
      }}>{sessions.map((day) => <option key={day} value={day}>{sessionLabel(day)}</option>)}</select></label>
      {availableExpiries.length > 1 && ['NIFTY', 'SENSEX'].includes(activeSymbol) && <label>Expiry<select aria-label="Price delta expiry" value={activeExpiry || availableExpiries[0]} onChange={(event) => { setRequestedSession(''); setSelectedIndex(-1); setActiveExpiry(event.target.value) }}>{availableExpiries.map((expiry) => <option key={expiry} value={expiry}>{expiry}</option>)}</select></label>}
      {history.length > 0 && <>
        <div className="price-delta-page-replay" role="group" aria-label="Price delta replay controls">
          <span>Replay · {current ? `${clockLabel(current.at)} IST` : '—'}</span>
          <button type="button" className="secondary" onClick={() => moveReplay(-1)} disabled={activeIndex <= 0}>− 30 sec</button>
          <button type="button" className="secondary" onClick={() => moveReplay(1)} disabled={activeIndex >= history.length - 1}>+ 30 sec</button>
        </div>
        <label className="price-delta-page-slider">Replay time<input aria-label="Price delta replay time" type="range" min="0" max={history.length - 1} value={activeIndex} onChange={(event) => setSelectedIndex(Number(event.target.value))} /><span>{history.length.toLocaleString('en-IN')} captures</span></label>
      </>}
    </section>

    {error && <div className="error-banner">⚠ {error}</div>}
    {useMock ? <div className="context-empty">Price × Delta uses saved broker captures. Switch off mock mode in Positioning to load recorded sessions.</div>
      : history.length > 1 && current ? <PriceDeltaDashboard history={history} activeIndex={activeIndex} symbol={INSTRUMENT_LABELS[activeSymbol]} onSelectIndex={setSelectedIndex} />
        : <div className="context-empty">{loading ? 'Loading saved captures…' : session ? `No Price × Delta history is available for ${INSTRUMENT_LABELS[activeSymbol]} on ${sessionLabel(session)} yet.` : `No saved sessions are available for ${INSTRUMENT_LABELS[activeSymbol]}.`}</div>}
  </main>
}
