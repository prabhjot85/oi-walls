import { useEffect, useRef, useState } from 'react'
import { formatCr } from '../../utils/format'
import { INDEX_SYMBOLS, INSTRUMENT_LABELS, type InstrumentSymbol } from '../../types/market'
import type { NewAppNotification } from '../../types/notification'

interface FlowReading {
  initiatedCr: number
  readPct: number
  matchedLegs: number
  totalLegs: number
}

interface InstrumentFlow {
  symbol: InstrumentSymbol
  label: string
  status: 'waiting' | 'warming' | 'ready' | 'stale'
  at: string | null
  expiry: string | null
  spot: number | null
  oneMinute: FlowReading | null
  fiveMinute: FlowReading | null
  fifteenMinute: FlowReading | null
  priorFiveMinute: FlowReading | null
  impulseCr?: number | null
  surge: 'bullish' | 'bearish' | null
}

interface FlowEvent {
  eventKey: string
  symbol: InstrumentSymbol
  sessionDate: string
  at: string
  direction: 'bullish' | 'bearish'
  expiry: string
  spot: number
  fiveMinuteCr: number
  priorFiveMinuteCr: number
  fifteenMinuteCr: number
  readPct: number
}

function signedCr(value: number): string {
  return `${value > 0 ? '+' : ''}${formatCr(value)} Cr`
}

function timeLabel(at: string | null): string {
  return at ? new Date(at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) : '—'
}

function dateLabel(day: string): string {
  return new Date(`${day}T00:00:00+05:30`).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' })
}

function readingClass(reading: FlowReading | null): string {
  if (!reading || reading.readPct < 50) return 'flow-neutral'
  return reading.initiatedCr > 0 ? 'flow-bullish' : reading.initiatedCr < 0 ? 'flow-bearish' : 'flow-neutral'
}

export function FlowSurgePanel({ onNotification, onSelectInstrument }: {
  onNotification?: (notification: NewAppNotification) => void
  onSelectInstrument?: (instrument: InstrumentSymbol) => void
}) {
  const [instruments, setInstruments] = useState<InstrumentFlow[]>([])
  const [events, setEvents] = useState<FlowEvent[]>([])
  const [sessionDates, setSessionDates] = useState<string[]>([])
  const [sessionDate, setSessionDate] = useState('')
  const [updatedAt, setUpdatedAt] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [backfilling, setBackfilling] = useState(false)
  const [backfillMessage, setBackfillMessage] = useState('')
  const [universe, setUniverse] = useState<'indices' | 'stocks'>('indices')
  const notifiedEvents = useRef(new Set<string>())

  useEffect(() => {
    let active = true
    const refresh = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const query = sessionDate ? `?session=${encodeURIComponent(sessionDate)}` : ''
        const response = await fetch(`/api/flow-surge${query}`)
        if (!response.ok) throw new Error('Flow monitor is unavailable.')
        const data = await response.json() as { generatedAt: string; sessionDate: string; sessionDates: string[]; historical: boolean; instruments: InstrumentFlow[]; events: FlowEvent[] }
        if (!active) return
        setInstruments(data.instruments)
        setEvents(data.events)
        setSessionDates(data.sessionDates)
        if (!sessionDate && data.sessionDate) setSessionDate(data.sessionDate)
        setUpdatedAt(data.generatedAt)
        setError('')
        for (const event of data.events) {
          if (Date.now() - Date.parse(event.at) > 120_000 || notifiedEvents.current.has(event.eventKey)) continue
          notifiedEvents.current.add(event.eventKey)
          onNotification?.({
            key: `flow-surge:${event.eventKey}`,
            tab: 'flowsurge',
            title: `${event.direction === 'bullish' ? 'Bullish' : 'Bearish'} flow surge · ${INSTRUMENT_LABELS[event.symbol]}`,
            body: `5-minute initiated Δ ${signedCr(event.fiveMinuteCr)} vs prior ${signedCr(event.priorFiveMinuteCr)}; 15-minute ${signedCr(event.fifteenMinuteCr)}. Confirmed at ${timeLabel(event.at)} IST.`,
            instrument: event.symbol,
          })
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : 'Could not refresh flow monitor.')
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 30_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      active = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [onNotification, sessionDate])

  async function rebuildSessionEvents() {
    if (!sessionDate) return
    setBackfilling(true)
    setBackfillMessage('Replaying captured snapshots…')
    try {
      const response = await fetch('/api/flow-surge/backfill', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionDate }),
      })
      const data = await response.json() as { message?: string; imported?: number; events?: FlowEvent[] }
      if (!response.ok) throw new Error(data.message ?? 'Could not rebuild this session.')
      setEvents(data.events ?? [])
      setBackfillMessage(`Rebuilt ${data.imported ?? 0} surge episode${data.imported === 1 ? '' : 's'} from ${dateLabel(sessionDate)}.`)
    } catch (cause) {
      setBackfillMessage(cause instanceof Error ? cause.message : 'Could not rebuild this session.')
    } finally {
      setBackfilling(false)
    }
  }

  const visibleInstruments = instruments.filter(({ symbol }) => universe === 'indices'
    ? (INDEX_SYMBOLS as readonly string[]).includes(symbol)
    : !(INDEX_SYMBOLS as readonly string[]).includes(symbol))
  const visibleEvents = events.filter(({ symbol }) => universe === 'indices'
    ? (INDEX_SYMBOLS as readonly string[]).includes(symbol)
    : !(INDEX_SYMBOLS as readonly string[]).includes(symbol))

  return <section className="flow-surge-panel" aria-label="Flow surge monitor">
    <div className="flow-surge-heading">
      <div><h2>Flow-surge monitor</h2><p>Initiated delta change by instrument · same-expiry snapshots only</p></div>
      <div className="flow-surge-session-controls"><label>Session<select aria-label="Flow surge session" value={sessionDate} onChange={(event) => { setSessionDate(event.target.value); setBackfillMessage('') }}>
        {sessionDates.map((day) => <option key={day} value={day}>{dateLabel(day)}</option>)}
      </select></label><span>{sessionDate && sessionDate !== new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) ? 'Historical replay' : 'Live session'}</span><small>Updated {timeLabel(updatedAt)}</small></div>
    </div>
    <div className="flow-surge-universe" role="radiogroup" aria-label="Flow monitor instruments">
      <button type="button" role="radio" aria-checked={universe === 'indices'} className={universe === 'indices' ? 'active' : ''} onClick={() => setUniverse('indices')}>Indices</button>
      <button type="button" role="radio" aria-checked={universe === 'stocks'} className={universe === 'stocks' ? 'active' : ''} onClick={() => setUniverse('stocks')}>Stocks</button>
    </div>
    {error && <div className="flow-surge-error" role="status">{error}</div>}
    <div className="flow-surge-table-wrap">
      <table className="flow-surge-table">
        <thead><tr><th>Instrument</th><th>1 min</th><th>5 min</th><th>15 min</th><th>5 min impulse</th><th>State</th><th>Capture</th></tr></thead>
        <tbody>{visibleInstruments.map((item) => {
          const state = item.surge ? `${item.surge} surge candidate` : item.status === 'ready' ? 'No surge' : item.status === 'stale' ? 'Stale capture' : item.status === 'warming' ? 'Building history' : 'Waiting for capture'
          return <tr key={item.symbol} className={item.surge ? `flow-surge-row ${item.surge}` : ''}>
            <th scope="row"><button type="button" className="flow-instrument-link" onClick={() => onSelectInstrument?.(item.symbol)}>{item.label}<small>{item.expiry ? `Expiry ${item.expiry}` : item.symbol}</small></button></th>
            <td className={readingClass(item.oneMinute)}>{item.oneMinute ? signedCr(item.oneMinute.initiatedCr) : '—'}<small>{item.oneMinute ? `${item.oneMinute.readPct}% read` : 'waiting'}</small></td>
            <td className={readingClass(item.fiveMinute)}>{item.fiveMinute ? signedCr(item.fiveMinute.initiatedCr) : '—'}<small>{item.fiveMinute ? `${item.fiveMinute.readPct}% read` : 'needs 5 min'}</small></td>
            <td className={readingClass(item.fifteenMinute)}>{item.fifteenMinute ? signedCr(item.fifteenMinute.initiatedCr) : '—'}<small>{item.fifteenMinute ? `${item.fifteenMinute.readPct}% read` : 'needs 15 min'}</small></td>
            <td className={item.impulseCr == null ? 'flow-neutral' : item.impulseCr > 0 ? 'flow-bullish' : item.impulseCr < 0 ? 'flow-bearish' : 'flow-neutral'}>{item.impulseCr == null ? '—' : signedCr(item.impulseCr)}<small>{item.priorFiveMinute ? 'vs prior 5 min' : 'needs 10 min'}</small></td>
            <td><span className={item.surge ? `flow-surge-badge ${item.surge}` : 'flow-surge-badge'}>{state}</span></td>
            <td>{timeLabel(item.at)}<small>{item.spot?.toLocaleString('en-IN', { maximumFractionDigits: 2 }) ?? '—'}</small></td>
          </tr>
        })}</tbody>
      </table>
    </div>
    <div className="flow-surge-events">
      <div className="flow-surge-events-heading"><h3>Surge episodes · {sessionDate ? dateLabel(sessionDate) : 'selected session'}</h3><div><span>{visibleEvents.length} event{visibleEvents.length === 1 ? '' : 's'}</span><button type="button" className="flow-surge-rebuild" onClick={() => void rebuildSessionEvents()} disabled={!sessionDate || backfilling}>{backfilling ? 'Rebuilding…' : 'Rebuild events'}</button></div></div>
      {backfillMessage && <p className="flow-surge-backfill-message" role="status">{backfillMessage}</p>}
      {visibleEvents.length ? <div className="flow-surge-table-wrap"><table className="flow-surge-table flow-surge-event-table">
        <thead><tr><th>Detected</th><th>Instrument</th><th>Direction</th><th>5 min vs prior 5 min</th><th>15 min flow</th><th>Read</th><th>Spot</th></tr></thead>
        <tbody>{visibleEvents.map((event) => <tr key={event.eventKey}>
          <td>{timeLabel(event.at)} IST</td>
          <th scope="row"><button type="button" className="flow-instrument-link" onClick={() => onSelectInstrument?.(event.symbol)}>{INSTRUMENT_LABELS[event.symbol]}</button><small>Expiry {event.expiry}</small></th>
          <td className={event.direction === 'bullish' ? 'flow-bullish' : 'flow-bearish'}>{event.direction}</td>
          <td>{signedCr(event.fiveMinuteCr)}<small>prior {signedCr(event.priorFiveMinuteCr)}</small></td>
          <td>{signedCr(event.fifteenMinuteCr)}</td>
          <td>{event.readPct}%</td>
          <td>{event.spot.toLocaleString('en-IN', { maximumFractionDigits: 2 })}</td>
        </tr>)}</tbody>
      </table></div> : <p className="flow-surge-empty">No confirmed surge episodes recorded for this group in the selected session. Detection requires 15 minutes of history and three consecutive surge readings.</p>}
    </div>
    <p className="flow-surge-note">The monitor scans all nine instruments every 30 seconds, regardless of the selected view. Surge means the last 5-minute initiated delta is aligned with the 15-minute direction, exceeds 100 Cr, and is at least 1.5× the preceding 5-minute flow. Low coverage is shown in muted colors; this is a flow alert, not a trade instruction.</p>
  </section>
}
