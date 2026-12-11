import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { classifyLeg } from '../../engine/classify'
import { INDEX_SYMBOLS, STOCK_SYMBOLS, INSTRUMENT_LABELS, type InstrumentSymbol } from '../../types/market'
import type { OptionType, RawOptionLeg, OIClass } from '../../types/options'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'

type Period = 'open' | 'prev-close' | 5 | 10 | 15 | 30
type LegFilter = 'both' | OptionType
type NearFilter = 'all' | 5 | 10
type LegMove = {
  strike: number
  optionType: OptionType
  deltaOi: number
  startOi: number | null
  currentOi: number
  percent: number | null
  last15m: number | null
  type: OIClass | null
  distance: number
  turning: boolean
}

const MAX_GAP_MS = 2 * 60_000
const IST_OFFSET_MS = 330 * 60_000
const dateLabel = (day: string) => new Date(`${day}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', weekday: 'short', timeZone: 'Asia/Kolkata' })
const fmtTimeMs = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(11, 19)
const fmtTime = (at: string) => fmtTimeMs(Date.parse(at))
const istDay = (at: string) => new Date(Date.parse(at) + IST_OFFSET_MS).toISOString().slice(0, 10)
const fmtShares = (value: number | null) => {
  if (value === null || !Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  const unit = abs >= 1_000_000 ? `${(abs / 1_000_000).toFixed(2)}M` : abs >= 10_000 ? `${(abs / 1_000).toFixed(1)}K` : Math.round(abs).toLocaleString('en-IN')
  return `${value > 0 ? '+' : value < 0 ? '−' : ''}${unit}`
}
const fmtOi = (value: number | null) => value === null || !Number.isFinite(value) ? '—' : value >= 1_000_000 ? `${(value / 1_000_000).toFixed(2)}M` : value >= 10_000 ? `${(value / 1_000).toFixed(1)}K` : Math.round(value).toLocaleString('en-IN')
const clockMins = (at: string) => {
  const local = new Date(Date.parse(at) + IST_OFFSET_MS)
  return local.getUTCHours() * 60 + local.getUTCMinutes()
}
const fmtDistance = (value: number) => `${value > 0 ? '+' : ''}${Math.round(value).toLocaleString('en-IN')}`
const typeLabels: Record<OIClass, string> = {
  long_buildup: 'Long buildup', short_buildup: 'Short buildup', short_cover: 'Short cover', long_unwind: 'Long unwind',
  unclassified: 'n/a', no_change: 'No change',
}

function sameContract(left: RecordedQuoteSnapshot, right: RecordedQuoteSnapshot) {
  return left.expiry === right.expiry && istDay(left.at) === istDay(right.at)
}

function periodBaseline(snapshots: RecordedQuoteSnapshot[], endIndex: number, period: Period): { index: number; label: string } | null {
  if (period === 'prev-close') return { index: endIndex, label: 'previous close' }
  if (period === 'open') {
    const opening = snapshots.findIndex((snapshot) => clockMins(snapshot.at) >= 9 * 60 + 15 && clockMins(snapshot.at) <= 9 * 60 + 20)
    const index = opening >= 0 && opening <= endIndex ? opening : endIndex > 0 ? 0 : -1
    if (index < 0 || !sameContract(snapshots[index]!, snapshots[endIndex]!)) return null
    return { index, label: opening >= 0 ? 'open' : 'first capture' }
  }
  const end = snapshots[endIndex]!
  const target = Date.parse(end.at) - period * 60_000
  let index = endIndex - 1
  while (index >= 0 && Date.parse(snapshots[index]!.at) > target) index -= 1
  if (index < 0 || !sameContract(snapshots[index]!, end) || target - Date.parse(snapshots[index]!.at) > MAX_GAP_MS) return null
  for (let cursor = index + 1; cursor <= endIndex; cursor += 1) {
    if (!sameContract(snapshots[cursor - 1]!, end) || Date.parse(snapshots[cursor]!.at) - Date.parse(snapshots[cursor - 1]!.at) > MAX_GAP_MS) return null
  }
  return { index, label: `${fmtTime(snapshots[index]!.at)} IST` }
}

function buildLegMoves(snapshots: RecordedQuoteSnapshot[], endIndex: number, period: Period, customStartIndex: number | null = null): { rows: LegMove[]; startLabel: string; recentLabel: string; recentAvailable: boolean } {
  const current = snapshots[endIndex]
  if (!current) return { rows: [], startLabel: 'Unavailable', recentLabel: 'Unavailable', recentAvailable: false }
  const baseline = customStartIndex !== null && customStartIndex <= endIndex
    ? { index: customStartIndex, label: `${fmtTime(snapshots[customStartIndex]!.at)} IST` }
    : periodBaseline(snapshots, endIndex, period)
  const recentBaseline = periodBaseline(snapshots, endIndex, 15)
  if (!baseline) return { rows: [], startLabel: 'Unavailable · insufficient history', recentLabel: recentBaseline?.label ?? 'Unavailable · insufficient history', recentAvailable: false }
  const start = snapshots[baseline.index]!
  const byKey = (legs: RawOptionLeg[]) => new Map(legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
  const startLegs = byKey(start.legs)
  const recentLegs = recentBaseline ? byKey(snapshots[recentBaseline.index]!.legs) : new Map<string, RawOptionLeg>()
  const rows: LegMove[] = []
  for (const leg of current.legs) {
    if (!Number.isFinite(leg.oi) || !Number.isFinite(leg.strike)) continue
    let startOi: number | null = null
    let startLtp: number | null = null
    if (period === 'prev-close' && customStartIndex === null) {
      if (Number.isFinite(leg.prevOi) && leg.prevOi > 0) startOi = leg.prevOi
      if (Number.isFinite(leg.prevLtp) && leg.prevLtp >= 0) startLtp = leg.prevLtp
    } else {
      const baseLeg = startLegs.get(`${leg.strike}:${leg.optionType}`)
      if (baseLeg && Number.isFinite(baseLeg.oi)) startOi = baseLeg.oi
      if (baseLeg && Number.isFinite(baseLeg.ltp)) startLtp = baseLeg.ltp
    }
    if (startOi === null) continue
    const deltaOi = leg.oi - startOi
    if (deltaOi === 0) continue
    const last15Baseline = period === 'prev-close' ? recentLegs.get(`${leg.strike}:${leg.optionType}`)?.oi : recentLegs.get(`${leg.strike}:${leg.optionType}`)?.oi
    const last15m = last15Baseline != null && Number.isFinite(last15Baseline) ? leg.oi - last15Baseline : null
    const comparablePremium = startLtp !== null && Number.isFinite(leg.ltp)
    const classified = classifyLeg({ ...leg, prevOi: startOi, prevLtp: startLtp ?? leg.ltp, comparisonAvailable: comparablePremium })
    rows.push({
      strike: leg.strike, optionType: leg.optionType, deltaOi, startOi, currentOi: leg.oi,
      percent: startOi ? deltaOi / startOi * 100 : null,
      last15m, type: classified.oiClass === 'no_change' ? null : classified.oiClass,
      distance: leg.strike - current.spot,
      turning: last15m !== null && (deltaOi > 0 ? last15m < 0 : last15m > 0),
    })
  }
  return { rows, startLabel: baseline.label, recentLabel: recentBaseline ? `${fmtTime(snapshots[recentBaseline.index]!.at)}–${fmtTime(current.at)}` : 'Unavailable · insufficient history', recentAvailable: recentBaseline !== null }
}

export interface OIBuildsTabProps {
  active: boolean
  embedded?: boolean
  linkedSymbol?: InstrumentSymbol
  linkedSession?: string
  linkedSnapshots?: RecordedQuoteSnapshot[]
  linkedStartAt?: string | null
  linkedEndAt?: string | null
  linkedPeriod?: Period
}

export const OIBuildsTab = memo(function OIBuildsTab({ active, embedded = false, linkedSymbol, linkedSession, linkedSnapshots, linkedStartAt, linkedEndAt, linkedPeriod }: OIBuildsTabProps) {
  const [localSymbol, setLocalSymbol] = useState<InstrumentSymbol>('NIFTY')
  const [availableExpiries, setAvailableExpiries] = useState<string[]>([])
  const [localExpiry, setLocalExpiry] = useState('')
  const [sessions, setSessions] = useState<string[]>([])
  const [localSession, setLocalSession] = useState('')
  const [localSnapshots, setLocalSnapshots] = useState<RecordedQuoteSnapshot[]>([])
  const [localSelectedAt, setLocalSelectedAt] = useState<string | null>(null)
  const [localCustomStartAt, setLocalCustomStartAt] = useState<string | null>(null)
  const [period, setPeriod] = useState<Period>('open')
  const [legFilter, setLegFilter] = useState<LegFilter>('both')
  const [nearFilter, setNearFilter] = useState<NearFilter>('all')
  const [rowCount, setRowCount] = useState<3 | 5 | 10>(3)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [updatedAt, setUpdatedAt] = useState<string | null>(null)
  const symbol = linkedSymbol ?? localSymbol
  const session = linkedSession ?? localSession
  const derivedLinkedSnapshots = useMemo(() => {
    if (!linkedSnapshots) return null
    return linkedSnapshots
      .filter((row) => (row.symbol === symbol || (!row.symbol && symbol === 'NIFTY'))
        && (!session || istDay(row.at) === session)
        && Number.isFinite(Date.parse(row.at)) && Array.isArray(row.legs))
      .sort((a, b) => a.at.localeCompare(b.at))
  }, [linkedSnapshots, symbol, session])
  const snapshots = derivedLinkedSnapshots ?? localSnapshots
  const selectedAt = linkedSnapshots ? linkedEndAt ?? null : localSelectedAt
  const customStartAt = linkedSnapshots ? linkedStartAt ?? null : localCustomStartAt
  const selectedPeriod = linkedSnapshots ? linkedPeriod ?? period : period
  const selectedAtRef = useRef(localSelectedAt)
  selectedAtRef.current = localSelectedAt

  const refresh = useCallback(async () => {
    if (!active || linkedSnapshots || document.visibilityState !== 'visible') return
    setLoading(true)
    try {
      const expiryResponse = await fetch(`/api/positioning/expiries?symbol=${encodeURIComponent(symbol)}`, { cache: 'no-store' })
      if (!expiryResponse.ok) throw new Error('Could not load available expiries.')
      const expiryBody = await expiryResponse.json() as { expiries?: string[] }
      const expiries = expiryBody.expiries ?? []
      setAvailableExpiries(expiries)
      const preferredExpiry = localExpiry || localStorage.getItem(`hedgewall:expiry:${symbol}`) || ''
      const expiry = expiries.includes(preferredExpiry) ? preferredExpiry : expiries[0] ?? ''
      if (expiry !== localExpiry) setLocalExpiry(expiry)
      const sessionsQuery = new URLSearchParams({ symbol })
      if (expiry) sessionsQuery.set('expiry', expiry)
      const sessionsResponse = await fetch(`/api/positioning/sessions?${sessionsQuery}`, { cache: 'no-store' })
      if (!sessionsResponse.ok) throw new Error('Could not load available sessions.')
      const sessionsBody = await sessionsResponse.json() as { sessions?: string[] }
      const available = [...(sessionsBody.sessions ?? [])].sort()
      setSessions(available)
      const nextSession = session && available.includes(session) ? session : available.at(-1) ?? ''
      if (nextSession !== session) { setLocalSession(nextSession); setLocalSelectedAt(null) }
      if (!nextSession) { setLocalSnapshots([]); setError('No saved option-chain sessions for this instrument.'); return }
      const query = new URLSearchParams({ symbol, session: nextSession })
      if (expiry) query.set('expiry', expiry)
      const response = await fetch(`/api/positioning/snapshots?${query}`, { cache: 'no-store' })
      if (!response.ok) throw new Error('Could not load option-chain captures.')
      const body = await response.json() as { snapshots?: RecordedQuoteSnapshot[] }
      const rows = (body.snapshots ?? []).filter((row) => (row.symbol === symbol || (!row.symbol && symbol === 'NIFTY'))
        && Number.isFinite(Date.parse(row.at)) && Array.isArray(row.legs))
        .sort((a, b) => a.at.localeCompare(b.at))
      setLocalSnapshots(rows)
      setError(rows.length ? '' : `No ${INSTRUMENT_LABELS[symbol]} captures stored for this session.`)
      setUpdatedAt(new Date().toISOString())
      if (selectedAtRef.current && !rows.some((row) => row.at === selectedAtRef.current)) setLocalSelectedAt(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load OI build data.')
    } finally { setLoading(false) }
  }, [active, symbol, session, linkedSnapshots, localExpiry])

  useEffect(() => {
    if (!active || linkedSnapshots) return
    void refresh()
    const timer = window.setInterval(() => void refresh(), 30_000)
    document.addEventListener('visibilitychange', refresh)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [active, refresh, linkedSnapshots])

  const snapshotTimesMs = useMemo(() => snapshots.map((snapshot) => Date.parse(snapshot.at)), [snapshots])
  const linkedEndIndex = useMemo(() => {
    if (!linkedSnapshots || !linkedEndAt || !snapshotTimesMs.length) return -1
    const targetMs = Date.parse(linkedEndAt)
    let low = 0
    let high = snapshotTimesMs.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (snapshotTimesMs[mid]! <= targetMs) low = mid + 1
      else high = mid
    }
    return low - 1
  }, [linkedSnapshots, linkedEndAt, snapshotTimesMs])
  const selectedIndex = linkedSnapshots
    ? linkedEndAt ? linkedEndIndex : Math.max(0, snapshots.length - 1)
    : selectedAt ? Math.max(0, snapshots.findIndex((snapshot) => snapshot.at === selectedAt)) : Math.max(0, snapshots.length - 1)
  const selected = snapshots[selectedIndex]
  const customStartIndex = customStartAt ? snapshots.findIndex((snapshot) => snapshot.at === customStartAt) : null
  const moves = useMemo(() => buildLegMoves(snapshots, selectedIndex, selectedPeriod, customStartIndex !== null && customStartIndex >= 0 ? customStartIndex : null), [snapshots, selectedIndex, selectedPeriod, customStartIndex])
  const spot = selected?.spot ?? null
  const strikeStep = useMemo(() => {
    const strikes = [...new Set(selected?.legs.map((leg) => leg.strike) ?? [])].sort((a, b) => a - b)
    const gaps = strikes.slice(1).map((strike, index) => strike - strikes[index]!)
    return gaps.length ? Math.min(...gaps) : 1
  }, [selected])
  const visibleRows = useMemo(() => moves.rows.filter((row) => {
    if (legFilter !== 'both' && row.optionType !== legFilter) return false
    if (nearFilter !== 'all' && spot !== null && Math.abs(row.distance) > strikeStep * nearFilter) return false
    return true
  }), [moves.rows, legFilter, nearFilter, spot, strikeStep])
  const { builds, unwinds, turningCount } = useMemo(() => {
    const nextBuilds = visibleRows.filter((row) => row.deltaOi > 0).sort((a, b) => b.deltaOi - a.deltaOi).slice(0, rowCount)
    const nextUnwinds = visibleRows.filter((row) => row.deltaOi < 0).sort((a, b) => a.deltaOi - b.deltaOi).slice(0, rowCount)
    const nextTurning = [...nextBuilds, ...nextUnwinds].filter((row) => row.turning).length
    return { builds: nextBuilds, unwinds: nextUnwinds, turningCount: nextTurning }
  }, [visibleRows, rowCount])
  const biggestBuild = builds[0]
  const biggestUnwind = unwinds[0]
  const activeError = linkedSnapshots
    ? (snapshots.length ? '' : `No ${INSTRUMENT_LABELS[symbol]} captures stored for this session.`)
    : error
  const hasCustomStart = customStartIndex !== null && customStartIndex >= 0
  const periodLabel = hasCustomStart ? 'since selected start' : selectedPeriod === 'open' ? 'since the open' : selectedPeriod === 'prev-close' ? 'vs previous close' : `last ${selectedPeriod} min`
  const changeDate = (value: string) => { setLocalSession(value); setLocalSelectedAt(null); setLocalCustomStartAt(null) }
  const changeSymbol = (value: InstrumentSymbol) => { setLocalSymbol(value); setLocalExpiry(''); setAvailableExpiries([]); setLocalSession(''); setLocalSnapshots([]); setLocalSelectedAt(null); setLocalCustomStartAt(null) }
  const choosePeriod = (value: Period) => { setPeriod(value); setLocalCustomStartAt(null) }
  const moveReplay = (direction: -1 | 1) => { const next = Math.max(0, Math.min(snapshots.length - 1, selectedIndex + direction)); setLocalSelectedAt(snapshots[next]?.at ?? null); if (customStartIndex !== null && customStartIndex > next) setLocalCustomStartAt(snapshots[next]?.at ?? null) }
  const rangeStartIndex = selectedIndex < 0 ? 0 : customStartIndex !== null && customStartIndex >= 0 ? Math.min(customStartIndex, selectedIndex) : periodBaseline(snapshots, selectedIndex, period)?.index ?? 0
  const chooseEndIndex = (index: number) => { const next = Math.max(0, Math.min(snapshots.length - 1, index)); setLocalSelectedAt(snapshots[next]?.at ?? null); if (customStartIndex !== null && customStartIndex > next) setLocalCustomStartAt(snapshots[next]?.at ?? null) }

  return <main className={`oi-builds-page${embedded ? ' embedded' : ''}`}>
    {!embedded && <header className="pinbreak-header"><div><div className="eyebrow">OPEN INTEREST · INDIVIDUAL OPTION LEGS</div><h1>OI builds & unwinds</h1><p>Ranked changes in call and put open interest, with recent reversals compared against the selected period.</p></div><div className="pinbreak-refresh"><span>{loading ? 'Updating…' : updatedAt ? `Updated ${fmtTime(updatedAt)} IST` : 'Waiting for captures'}</span><button type="button" className="secondary" onClick={() => void refresh()} disabled={loading}>Refresh</button></div></header>}
    {!embedded && <section className="card oi-builds-controls" aria-label="OI build filters">
      <div className="oi-builds-filter-row">
        <label>Instrument<select value={symbol} onChange={(event) => changeSymbol(event.target.value as InstrumentSymbol)}>{([['Indices', INDEX_SYMBOLS], ['Stocks', STOCK_SYMBOLS]] as const).map(([group, symbols]) => <optgroup key={group} label={group}>{symbols.map((item) => <option key={item} value={item}>{INSTRUMENT_LABELS[item]}</option>)}</optgroup>)}</select></label>
        {!linkedSnapshots && availableExpiries.length > 1 && ['NIFTY', 'SENSEX'].includes(symbol) && <label>Expiry<select aria-label="OI builds expiry" value={localExpiry || availableExpiries[0]} onChange={(event) => { setLocalExpiry(event.target.value); localStorage.setItem(`hedgewall:expiry:${symbol}`, event.target.value); setLocalSession(''); setLocalSelectedAt(null); setLocalCustomStartAt(null) }}>{availableExpiries.map((expiry) => <option key={expiry} value={expiry}>{expiry}</option>)}</select></label>}
        <div className="oi-builds-periods" role="group" aria-label="OI comparison period">{([['open', 'Since open'], ['prev-close', 'Prev close'], [5, '5m'], [10, '10m'], [15, '15m'], [30, '30m']] as const).map(([value, label]) => <button type="button" className={period === value && !hasCustomStart ? 'active' : ''} aria-pressed={period === value && !hasCustomStart} key={value} onClick={() => choosePeriod(value)}>{label}</button>)}</div>
        <label>Session<select value={session} onChange={(event) => changeDate(event.target.value)} disabled={!sessions.length}>{sessions.slice().reverse().map((day) => <option key={day} value={day}>{dateLabel(day)}</option>)}</select></label>
      </div>
      <div className="oi-builds-filter-row compact">
        <div className="oi-builds-filter-set"><span>Leg</span>{([['both', 'Both'], ['CE', 'Calls'], ['PE', 'Puts']] as const).map(([value, label]) => <button type="button" key={value} className={legFilter === value ? 'active' : ''} aria-pressed={legFilter === value} onClick={() => setLegFilter(value)}>{label}</button>)}</div>
        <div className="oi-builds-filter-set"><span>Near spot</span>{([['all', 'All'], [5, '±5'], [10, '±10']] as const).map(([value, label]) => <button type="button" key={value} className={nearFilter === value ? 'active' : ''} aria-pressed={nearFilter === value} onClick={() => setNearFilter(value)}>{label}</button>)}</div>
        <div className="oi-builds-filter-set"><span>Rows</span>{([3, 5, 10] as const).map((value) => <button type="button" key={value} className={rowCount === value ? 'active' : ''} aria-pressed={rowCount === value} onClick={() => setRowCount(value)}>{value}</button>)}</div>
      </div>
    </section>}
    {!embedded && <section className="oi-builds-range card" aria-label="OI builds start and end time">
      <div className="oi-builds-range-heading"><strong>Comparison window</strong><div><button type="button" className="secondary" onClick={() => moveReplay(-1)} disabled={selectedIndex <= 0}>− capture</button><button type="button" className="secondary" onClick={() => moveReplay(1)} disabled={selectedIndex >= snapshots.length - 1}>+ capture</button><button type="button" className="secondary" onClick={() => { setLocalSelectedAt(null); if (customStartIndex !== null && customStartIndex > snapshots.length - 1) setLocalCustomStartAt(snapshots.at(-1)?.at ?? null) }} disabled={!selectedAt}>Latest</button></div></div>
      <div className="oi-builds-range-times"><span><small>Start{period === 'prev-close' && !hasCustomStart ? ' · previous close' : ''}</small><strong>{period === 'prev-close' && !hasCustomStart ? 'Previous close' : snapshots[rangeStartIndex] ? `${fmtTime(snapshots[rangeStartIndex]!.at)} IST` : '—'}</strong></span><span className="oi-builds-range-current"><small>End · replay</small><strong>{selected ? `${fmtTime(selected.at)} IST` : '—'}</strong></span></div>
      <div className="oi-builds-dual-track" style={{ '--start': `${rangeStartIndex / Math.max(1, snapshots.length - 1) * 100}%`, '--end': `${selectedIndex / Math.max(1, snapshots.length - 1) * 100}%` } as CSSProperties}>
        <input className="start" aria-label="OI comparison start time" type="range" min="0" max={Math.max(0, selectedIndex)} value={rangeStartIndex} onChange={(event) => { const index = Number(event.target.value); setLocalCustomStartAt(snapshots[index]?.at ?? null) }} disabled={!snapshots.length || (period === 'prev-close' && !hasCustomStart)} />
        <input className="end" aria-label="OI comparison end time" type="range" min="0" max={Math.max(0, snapshots.length - 1)} value={selectedIndex} onChange={(event) => chooseEndIndex(Number(event.target.value))} disabled={!snapshots.length} />
      </div>
      <div className="oi-builds-replay-readout"><strong>{selected ? `${fmtTime(selected.at)} IST` : 'No replay data'}</strong><span>{selected?.spot != null ? `${INSTRUMENT_LABELS[symbol]} ${selected.spot.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : 'Waiting for captures'} · {hasCustomStart ? `from ${moves.startLabel}` : `baseline ${moves.startLabel}`}</span></div>
    </section>}
    {activeError ? <p className="context-empty" role="status">{activeError}</p> : !selected ? <p className="context-empty">No captures are available for this session.</p> : !moves.rows.length ? <p className="context-empty">{selectedPeriod === 'prev-close' ? 'Previous-close OI is unavailable for these captures.' : 'Not enough same-session captures for this comparison period.'}</p> : <>
      {embedded ? <section className="oi-builds-compact" aria-label="Top OI builds and unwinds">
        <div className="oi-builds-compact-heading"><strong>OI builds & unwinds</strong><span>{INSTRUMENT_LABELS[symbol]} · {periodLabel} · {moves.recentAvailable ? `last 15m ${moves.recentLabel}` : 'last 15m unavailable'} · {turningCount} turning</span></div>
        <div className="oi-builds-compact-grid">
          <OICompactList title="Top builds" rows={builds} recentLabel={moves.recentLabel} />
          <OICompactList title="Top unwinds" rows={unwinds} recentLabel={moves.recentLabel} />
        </div>
        <small>ΔOI is change in open contracts; 15m shows whether that move is continuing or turning.</small>
      </section> : <>
        <section className="card oi-builds-summary" aria-label="OI build and unwind summary"><div><small>Biggest build</small><strong className="build-value">{biggestBuild ? `${biggestBuild.strike.toLocaleString('en-IN')} ${biggestBuild.optionType}` : '—'}</strong><span>{fmtShares(biggestBuild?.deltaOi ?? null)} shares</span></div><div><small>Biggest unwind</small><strong className="unwind-value">{biggestUnwind ? `${biggestUnwind.strike.toLocaleString('en-IN')} ${biggestUnwind.optionType}` : '—'}</strong><span>{fmtShares(biggestUnwind?.deltaOi ?? null)} shares</span></div><div><small>Now vs period</small><strong className={turningCount ? 'turning-value' : ''}>{turningCount} turning</strong><span>of {builds.length + unwinds.length} shown</span></div></section>
        <section className="card oi-builds-table-card" aria-label="Top OI builds and unwinds"><div className="oi-builds-period-note">{INSTRUMENT_LABELS[symbol]} · {periodLabel} · {selected.expiry ? `expiry ${selected.expiry}` : 'expiry unavailable'} · last 15 min baseline {moves.recentLabel}{!moves.recentAvailable && ' · recent window unavailable'}</div>
          <OIChangeTable title="Builds" rows={builds} periodLabel={periodLabel} recentLabel={moves.recentLabel} recentAvailable={moves.recentAvailable} />
          <OIChangeTable title="Unwinds" rows={unwinds} periodLabel={periodLabel} recentLabel={moves.recentLabel} recentAvailable={moves.recentAvailable} />
        </section>
        <small className="oi-builds-note">OI is in underlying shares/contracts as reported by the feed. “Type” is inferred from OI and premium movement over the selected comparison period; it does not reveal who owns the position. A “turning” leg has moved against its selected-period OI change during the latest 15-minute window.</small>
      </>}
    </>}
  </main>
})

function OICompactList({ title, rows, recentLabel }: { title: 'Top builds' | 'Top unwinds'; rows: LegMove[]; recentLabel: string }) {
  const max = Math.max(1, ...rows.map((row) => Math.abs(row.deltaOi)))
  return <section className={`oi-builds-compact-list ${title === 'Top builds' ? 'builds' : 'unwinds'}`}>
    <h2>{title}</h2>
    {rows.length ? rows.map((row, index) => <div className="oi-builds-compact-row" key={`${row.strike}:${row.optionType}`}>
      <span className="oi-builds-compact-rank">{index + 1}</span>
      <strong className={`oi-builds-compact-contract ${row.optionType.toLowerCase()}`}>{row.strike.toLocaleString('en-IN')} {row.optionType}</strong>
      <span className="oi-builds-compact-value">{fmtShares(row.deltaOi)}</span>
      <span className={`oi-builds-compact-recent${row.turning ? ' turning' : ''}`} title={`OI change over ${recentLabel}`}>{row.last15m === null ? '15m —' : `15m ${fmtShares(row.last15m)}${row.turning ? ' ↻' : ''}`}</span>
      <i className="oi-builds-compact-bar" style={{ '--bar': `${Math.max(5, Math.abs(row.deltaOi) / max * 100)}%` } as CSSProperties} />
    </div>) : <p className="oi-builds-empty">No legs</p>}
  </section>
}

function OIChangeTable({ title, rows, periodLabel, recentLabel, recentAvailable }: { title: 'Builds' | 'Unwinds'; rows: LegMove[]; periodLabel: string; recentLabel: string; recentAvailable: boolean }) {
  return <section className={`oi-builds-table-section ${title.toLowerCase()}`}><h2>{title}</h2>{rows.length ? <div className="oi-builds-table-wrap"><table className="oi-builds-table"><thead><tr><th>#</th><th>Strike · leg</th><th>ΔOI <small>shares · {periodLabel}</small></th><th>ΔOI % <small>of OI at start</small></th><th>OI now <small>shares</small></th><th>Last 15m <small>{recentLabel}{!recentAvailable ? ' · unavailable' : rows.some((row) => row.turning) ? ' · ↻ turning' : ''}</small></th><th>Type <small>{periodLabel}</small></th><th>From spot <small>index pts / ₹</small></th></tr></thead><tbody>{rows.map((row, index) => <tr key={`${row.strike}:${row.optionType}`}><td>#{index + 1}</td><td className={`oi-builds-contract ${row.optionType.toLowerCase()}`}>{row.strike.toLocaleString('en-IN')} {row.optionType}</td><td className="oi-builds-bar-cell"><span className="oi-builds-bar" style={{ '--bar': `${100 - index * 14}%` } as CSSProperties}>{fmtShares(row.deltaOi)}</span></td><td className={row.deltaOi > 0 ? 'positive' : 'negative'}>{row.percent === null ? '—' : `${row.percent > 0 ? '+' : ''}${row.percent.toFixed(1)}%`}</td><td>{fmtOi(row.currentOi)}</td><td className={row.turning ? 'turning' : ''}>{fmtShares(row.last15m)}{row.turning && <span className="turning-icon" aria-label="turning"> ↻</span>}</td><td>{row.type ? typeLabels[row.type] : 'n/a'}</td><td>{fmtDistance(row.distance)}</td></tr>)}</tbody></table></div> : <p className="oi-builds-empty">No {title.toLowerCase()} match the selected filters.</p>}</section>
}
