import { useEffect, useState, type FormEvent } from 'react'
import type { PaperSide, PaperThesis, PaperTrade } from '../../types/paperTrade'

const inr = (value: number) => `₹${value.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`

export function PaperJournal({ spot, initiatedDeltaCr, readCoverage, hasBaseline }: { spot: number; initiatedDeltaCr: number; readCoverage: number; hasBaseline: boolean }) {
  const [trades, setTrades] = useState<PaperTrade[]>([])
  const [message, setMessage] = useState('')
  const [thesis, setThesis] = useState<PaperThesis>('range_bound')
  const [side, setSide] = useState<PaperSide>('SELL_PUT')
  const [strike, setStrike] = useState('')
  const [expiry, setExpiry] = useState('')
  const [entryPremium, setEntryPremium] = useState('')
  const [quantity, setQuantity] = useState('')
  const [notes, setNotes] = useState('')

  async function refresh() {
    try {
      const response = await fetch('/api/paper-trades')
      if (!response.ok) throw new Error('Journal service is unavailable.')
      const body = await response.json() as { trades: PaperTrade[] }
      setTrades(body.trades)
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not load paper journal.') }
  }
  useEffect(() => { void refresh() }, [])

  async function create(event: FormEvent) {
    event.preventDefault(); setMessage('')
    const response = await fetch('/api/paper-trades', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ thesis, side, strike: Number(strike), expiry, entryPremium: Number(entryPremium), quantity: Number(quantity), notes, spotAtEntry: spot, initiatedDeltaCr, readCoverage }) })
    const body = await response.json() as { message?: string }
    if (!response.ok) { setMessage(body.message ?? 'Could not save paper trade.'); return }
    setStrike(''); setEntryPremium(''); setNotes(''); await refresh()
  }

  async function closeTrade(trade: PaperTrade) {
    const raw = window.prompt(`Paper exit premium for ${trade.strike} ${trade.side === 'SELL_CALL' ? 'call' : 'put'}:`)
    if (raw === null) return
    const exitPremium = Number(raw)
    if (!Number.isFinite(exitPremium) || exitPremium < 0) { setMessage('Enter a valid non-negative exit premium.'); return }
    const response = await fetch(`/api/paper-trades/${trade.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ exitPremium }) })
    if (!response.ok) { setMessage('Could not close this paper trade.'); return }
    await refresh()
  }

  async function remove(id: number) {
    if (!window.confirm('Delete this paper-trade journal entry?')) return
    await fetch(`/api/paper-trades/${id}`, { method: 'DELETE' }); await refresh()
  }

  const closed = trades.filter((trade) => trade.exitPremium !== null)
  const wins = closed.filter((trade) => (trade.entryPremium - (trade.exitPremium ?? 0)) * trade.quantity > 0).length
  const realized = closed.reduce((sum, trade) => sum + (trade.entryPremium - (trade.exitPremium ?? 0)) * trade.quantity, 0)
  return <section className="paper-journal">
    <div className="volatility-heading"><div><strong>Paper-trade journal</strong><span>Log the hypothesis before acting; record exit premium after review</span></div><span className="context-pill">No orders sent</span></div>
    <form className="paper-form" onSubmit={(event) => void create(event)}>
      <label>Market thesis<select value={thesis} onChange={(e) => setThesis(e.target.value as PaperThesis)}><option value="bullish">Bullish</option><option value="bearish">Bearish</option><option value="range_bound">Range-bound</option></select></label>
      <label>Paper leg<select value={side} onChange={(e) => setSide(e.target.value as PaperSide)}><option value="SELL_PUT">Sell put</option><option value="SELL_CALL">Sell call</option></select></label>
      <label>Strike<input required type="number" step="any" value={strike} placeholder={String(Math.round(spot / 50) * 50)} onChange={(e) => setStrike(e.target.value)} /></label>
      <label>Expiry<input required type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} /></label>
      <label>Entry premium<input required type="number" min="0" step="any" value={entryPremium} onChange={(e) => setEntryPremium(e.target.value)} /></label>
      <label>Quantity<input required type="number" min="1" step="1" value={quantity} onChange={(e) => setQuantity(e.target.value)} /></label>
      <label className="paper-notes">Why this setup? What would invalidate it?<input value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} /></label>
      <button type="submit" disabled={!hasBaseline}>Log paper trade</button>
    </form>
    {!hasBaseline && <p className="context-caveat">A valid comparison baseline is needed before a paper entry can capture the positioning read.</p>}
    {message && <p className="context-caveat">{message}</p>}
    <div className="journal-summary"><span>{trades.length} logged</span><span>{closed.length} closed</span><span>{closed.length ? `${Math.round(wins / closed.length * 100)}% profitable` : 'Win rate —'}</span><strong className={realized >= 0 ? 'positive' : 'negative'}>Realized {inr(realized)}*</strong></div>
    {trades.length === 0 ? <p className="context-empty">No paper trades logged yet. Record the thesis and intended leg before reviewing the outcome.</p> : <div className="journal-list">{trades.map((trade) => {
      const pnl = trade.exitPremium === null ? null : (trade.entryPremium - trade.exitPremium) * trade.quantity
      return <article className="journal-row" key={trade.id}>
        <div><strong>{trade.thesis.replace('_', ' ')} · {trade.side === 'SELL_CALL' ? 'Short call' : 'Short put'} {trade.strike.toLocaleString('en-IN')}</strong><span>{trade.expiry} · {new Date(trade.createdAt).toLocaleString('en-IN')} · {trade.quantity} units</span><small>Spot {trade.spotAtEntry.toLocaleString('en-IN')} · initiated {trade.initiatedDeltaCr > 0 ? '+' : ''}{trade.initiatedDeltaCr.toFixed(1)} Cr · {trade.readCoverage}% classified</small>{trade.notes && <small>{trade.notes}</small>}</div>
        <div className="journal-prices"><span>Entry {inr(trade.entryPremium)}</span>{trade.exitPremium !== null && <span>Exit {inr(trade.exitPremium)}</span>}{pnl !== null && <strong className={pnl >= 0 ? 'positive' : 'negative'}>{inr(pnl)}</strong>}</div>
        <div className="journal-actions">{trade.exitPremium === null && <button onClick={() => void closeTrade(trade)}>Record exit</button>}<button className="quiet-action" onClick={() => void remove(trade.id)} aria-label="Delete journal entry">Delete</button></div>
      </article>
    })}</div>}
    <p className="context-caveat">*Gross option premium P&amp;L only; excludes brokerage, taxes, slippage, hedge legs, margin, and capital usage. Quantity is units, not lots.</p>
  </section>
}
