import { useCallback, useEffect, useMemo, useState } from 'react'
import type { OneWayFlowCandidate } from '../../engine/oneWayFlow'
import { INDEX_SYMBOLS, INSTRUMENT_LABELS, STOCK_SYMBOLS, type InstrumentSymbol } from '../../types/market'
import { formatCr } from '../../utils/format'

interface SetupObservation extends OneWayFlowCandidate {
  firstSeenAt: string
  lastSeenAt: string
  observedCount: number
  alertAt: string | null
  alertAtEstimated: boolean
}

interface SetupEpisode extends SetupObservation {
  eventKey: string
  sessionDate: string
}

function time(at: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(at))
}

function duration(start: string, end: string): string {
  const seconds = Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`
}

function dateLabel(day: string): string {
  return new Date(`${day}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', weekday: 'short', timeZone: 'Asia/Kolkata' })
}

export function OneWaySetupsTab({ active, onOpenInstrument }: { active: boolean; onOpenInstrument: (symbol: InstrumentSymbol) => void }) {
  const [candidates, setCandidates] = useState<SetupObservation[]>([])
  const [history, setHistory] = useState<SetupEpisode[]>([])
  const [historySession, setHistorySession] = useState('latest')
  const [minimumObservations, setMinimumObservations] = useState(5)
  const [historySymbol, setHistorySymbol] = useState('all')
  const [historyDirection, setHistoryDirection] = useState<'all' | 'bullish' | 'bearish'>('all')
  const [updatedAt, setUpdatedAt] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const historySessions = useMemo(() => [...new Set(history.map((event) => event.sessionDate))].sort().reverse(), [history])
  const visibleHistory = useMemo(() => {
    const session = historySession === 'all' ? undefined : historySession === 'latest' ? historySessions[0] : historySession
    return history.filter((event) => (!session || event.sessionDate === session)
      && event.observedCount >= minimumObservations
      && (historySymbol === 'all' || event.symbol === historySymbol)
      && (historyDirection === 'all' || event.direction === historyDirection))
  }, [history, historySession, historySessions, minimumObservations, historySymbol, historyDirection])

  const refresh = useCallback(async () => {
    if (document.visibilityState !== 'visible') return
    setLoading(true)
    try {
      const [liveResponse, historyResponse] = await Promise.all([
        fetch('/api/one-way-setups', { cache: 'no-store' }),
        fetch('/api/one-way-setups/history', { cache: 'no-store' }),
      ])
      if (!liveResponse.ok || !historyResponse.ok) throw new Error('Could not load one-way delta setups.')
      const live = await liveResponse.json() as { candidates?: SetupObservation[]; generatedAt?: string }
      const past = await historyResponse.json() as { events?: SetupEpisode[] }
      setCandidates(live.candidates ?? [])
      setHistory(past.events ?? [])
      setUpdatedAt(live.generatedAt ?? null)
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load setups.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void refresh()
    const timer = window.setInterval(() => void refresh(), 30_000)
    document.addEventListener('visibilitychange', refresh)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [active, refresh])

  return <main className="one-way-page">
    <header className="pinbreak-header"><div><div className="eyebrow">LIVE OPTION-CHAIN FLOW · ALL INSTRUMENTS</div><h1>One-way delta setups</h1><p>Shows confirmed flow trends and delta rollovers across strikes. The scan runs once per live capture; replay reads the saved signal episodes.</p></div><div className="pinbreak-refresh"><span>{loading ? 'Updating…' : updatedAt ? `Updated ${time(updatedAt)} IST` : 'Waiting for captures'}</span><button type="button" className="secondary" onClick={() => void refresh()} disabled={loading}>Refresh</button></div></header>

    <section className="card one-way-section" aria-label="Current one-way setups">
      <div className="one-way-section-heading"><div><h2>Current setups</h2><p>A ticker and direction must qualify continuously for two minutes before appearing here.</p></div><span>All strikes · net initiated Δ</span></div>
      {error ? <p className="one-way-scanner-empty" role="status">{error}</p>
        : candidates.length ? <div className="one-way-scanner-list">{candidates.map((candidate) => <article key={`${candidate.symbol}:${candidate.direction}`} className={`one-way-scanner-row ${candidate.direction}`}>
          <div className="one-way-scanner-instrument"><strong>{INSTRUMENT_LABELS[candidate.symbol]}</strong><span>{candidate.direction === 'bullish' ? 'Bullish' : 'Bearish'} · {candidate.setupType === 'rollover' ? 'delta rollover' : 'flow trend'}</span></div>
          <div><small>Since open · net Δ</small><strong>{candidate.netDeltaSinceOpenCr > 0 ? '+' : ''}{formatCr(candidate.netDeltaSinceOpenCr)} Cr</strong></div>
          <div><small>Last 15 min</small><strong>{candidate.netDelta15mCr > 0 ? '+' : ''}{formatCr(candidate.netDelta15mCr)} Cr</strong></div>
          <div><small>One-sided across strikes</small><strong>{candidate.oneWayPct}%</strong></div>
          <div><small>Recent captures aligned</small><strong>{candidate.alignedIntervals}/{candidate.measuredIntervals}</strong></div>
          <div><small>Observed · alerted {candidate.alertAt ? `${time(candidate.alertAt)} IST` : '—'}</small><strong>{candidate.observedCount} times · {duration(candidate.firstSeenAt, candidate.lastSeenAt)}</strong></div>
          <button type="button" className="secondary" onClick={() => onOpenInstrument(candidate.symbol)}>View OI walls</button>
        </article>)}</div>
        : <p className="one-way-scanner-empty">{error || 'No active candidate. The backend checks after each successful 30-second live capture.'}</p>}
      <small className="one-way-scanner-footnote">Signal direction follows the 15-minute move, confirmed by the 5-minute move and recent captures. If it opposes since-open net Δ, it is labeled a rollover; otherwise it is a flow trend. Both require at least 65% one-sided flow and two minutes of live confirmation. This is experimental research, not a trade instruction.</small>
    </section>

    <section className="card one-way-section" aria-label="One-way setup history">
      <div className="one-way-section-heading"><div><h2>Signal history</h2><p>Continuous repeats are grouped into one episode. A gap over two minutes starts a new episode.</p></div>
        <div className="one-way-history-filters">
          <label>Session<select value={historySession} onChange={(event) => setHistorySession(event.target.value)}><option value="latest">Latest session</option><option value="all">All sessions</option>{historySessions.map((session) => <option key={session} value={session}>{dateLabel(session)}</option>)}</select></label>
          <label>Ticker<select value={historySymbol} onChange={(event) => setHistorySymbol(event.target.value)}><option value="all">All tickers</option><optgroup label="Indices">{INDEX_SYMBOLS.map((symbol) => <option key={symbol} value={symbol}>{INSTRUMENT_LABELS[symbol]}</option>)}</optgroup><optgroup label="Stocks">{STOCK_SYMBOLS.map((symbol) => <option key={symbol} value={symbol}>{INSTRUMENT_LABELS[symbol]}</option>)}</optgroup></select></label>
          <label>Direction<select value={historyDirection} onChange={(event) => setHistoryDirection(event.target.value as 'all' | 'bullish' | 'bearish')}><option value="all">Bullish & bearish</option><option value="bullish">Bullish</option><option value="bearish">Bearish</option></select></label>
          <label>Minimum observations<select value={minimumObservations} onChange={(event) => setMinimumObservations(Number(event.target.value))}><option value={1}>1 · show all</option><option value={5}>5 · repeated</option><option value={10}>10 · persistent</option></select></label>
          <span>{visibleHistory.length} of {history.length} episodes</span>
        </div>
      </div>
      {history.length ? visibleHistory.length ? <div className="one-way-history-table-wrap"><table className="one-way-history-table"><thead><tr><th>Session · first seen</th><th>Instrument</th><th>Signal</th><th>Observed</th><th>Alert time</th><th>Last reading</th></tr></thead><tbody>{visibleHistory.map((event) => <tr key={event.eventKey}>
        <td>{dateLabel(event.sessionDate)} · {time(event.firstSeenAt)}–{time(event.lastSeenAt)}</td>
        <td><button type="button" className="one-way-history-instrument" onClick={() => onOpenInstrument(event.symbol)}>{INSTRUMENT_LABELS[event.symbol]}</button></td>
        <td className={event.direction}>{event.direction === 'bullish' ? 'Bullish' : 'Bearish'} · {event.setupType === 'rollover' ? 'rollover' : 'trend'}</td>
        <td>{event.observedCount} times · {duration(event.firstSeenAt, event.lastSeenAt)}</td>
        <td>{event.alertAt ? `${event.alertAtEstimated ? 'Est. ' : ''}${time(event.alertAt)} IST` : 'No 2-minute confirmation'}</td>
        <td>{event.netDeltaSinceOpenCr > 0 ? '+' : ''}{formatCr(event.netDeltaSinceOpenCr)} Cr since open · {event.oneWayPct}% one-sided</td>
      </tr>)}</tbody></table></div> : <p className="one-way-scanner-empty">No episodes match these filters. Lower the minimum observation count or choose another session.</p>
        : <p className="one-way-scanner-empty">No saved signal episodes yet. Past retained sessions are backfilled once by the API; new ones are recorded during live capture.</p>}
    </section>
  </main>
}
