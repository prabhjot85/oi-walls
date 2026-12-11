import { useMemo, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'
import { formatCr } from '../../utils/format'
import { selectGammaWallStrikes } from '../../utils/gammaWalls'

type ViewPeriod = '1h' | '2h' | 'day'
type StrikeDex = { strike: number; callCr: number; putCr: number; callOi: number; putOi: number; netCr: number; hasGamma: boolean }
type PriceDeltaPoint = { at: string; spot: number; callWall: number | null; putWall: number | null; zeroDelta: number | null; netDexCr: number; byStrike: StrikeDex[] }

const CR = 1e7
const istTime = (at: string) => new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const istMinute = (at: string) => {
  const [hour, minute] = new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).split(':').map(Number)
  return hour! * 60 + minute!
}
const timeLabel = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(Math.round(minute % 60)).padStart(2, '0')}`

function buildPoint(snapshot: RecordedQuoteSnapshot): PriceDeltaPoint {
  const strikeMap = new Map<number, StrikeDex>()
  for (const leg of snapshot.legs) {
    if (!Number.isFinite(leg.oi) || leg.oi < 0) continue
    const row = strikeMap.get(leg.strike) ?? { strike: leg.strike, callCr: 0, putCr: 0, callOi: 0, putOi: 0, netCr: 0, hasGamma: false }
    if (leg.optionType === 'CE') row.callOi += leg.oi
    else row.putOi += leg.oi
    // Hedgewall's published standing exposure uses gamma × OI × spot² × 1%.
    // Keep raw OI even if provider gamma is missing so both wall modes remain usable.
    if (Number.isFinite(leg.gamma) && leg.gamma! >= 0) {
      const exposure = leg.gamma! * leg.oi * snapshot.spot * snapshot.spot * 0.01 / CR
      if (leg.optionType === 'CE') row.callCr += exposure
      else row.putCr -= exposure
      row.hasGamma = true
    }
    strikeMap.set(leg.strike, row)
  }
  const byStrike = [...strikeMap.values()].sort((a, b) => a.strike - b.strike)
  for (const row of byStrike) row.netCr = row.callCr + row.putCr
  const gammaRows = byStrike.filter((row) => row.hasGamma)
  const { callWall, putWall } = selectGammaWallStrikes(gammaRows)
  const crossings: number[] = []
  for (let index = 1; index < gammaRows.length; index += 1) {
    const left = gammaRows[index - 1]!
    const right = gammaRows[index]!
    if (left.netCr === 0) crossings.push(left.strike)
    else if (right.netCr === 0) crossings.push(right.strike)
    else if ((left.netCr < 0) !== (right.netCr < 0)) {
      const fraction = Math.abs(left.netCr) / (Math.abs(left.netCr) + Math.abs(right.netCr))
      crossings.push(left.strike + fraction * (right.strike - left.strike))
    }
  }
  // Do not manufacture a zero level by selecting the strike with the smallest
  // absolute exposure: a zero level exists only where the signed profile crosses 0.
  const zeroDelta = crossings.length
    ? crossings.sort((a, b) => Math.abs(a - snapshot.spot) - Math.abs(b - snapshot.spot))[0]!
    : null
  return {
    at: snapshot.at,
    spot: snapshot.spot,
    callWall,
    putWall,
    zeroDelta,
    netDexCr: gammaRows.reduce((sum, row) => sum + row.netCr, 0),
    byStrike,
  }
}

function stepPath(points: PriceDeltaPoint[], value: (point: PriceDeltaPoint) => number | null, x: (point: PriceDeltaPoint) => number, y: (value: number) => number): string {
  let path = ''
  let previous: number | null = null
  for (const point of points) {
    const next = value(point)
    if (next === null) { previous = null; continue }
    const nextX = x(point)
    const nextY = y(next)
    path += previous === null ? `M ${nextX.toFixed(1)} ${nextY.toFixed(1)}` : ` H ${nextX.toFixed(1)} V ${nextY.toFixed(1)}`
    previous = next
  }
  return path
}

export function PriceDeltaDashboard({ history, activeIndex, symbol, onSelectIndex }: { history: RecordedQuoteSnapshot[]; activeIndex: number; symbol: string; onSelectIndex: (index: number) => void }) {
  const [period, setPeriod] = useState<ViewPeriod>('day')
  const [wallMetric, setWallMetric] = useState<'oi' | 'gamma'>('oi')
  const [showWalls, setShowWalls] = useState(true)
  const [showZero, setShowZero] = useState(true)
  const [showRail, setShowRail] = useState(true)
  const [showHeat, setShowHeat] = useState(false)
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const points = useMemo(() => {
    const result: PriceDeltaPoint[] = []
    for (const snapshot of history.slice(0, Math.max(0, activeIndex) + 1)) {
      const point = buildPoint(snapshot)
      result.push(point)
    }
    return result
  }, [history, activeIndex])
  const current = points.at(-1)
  if (!current || points.length < 2) return <div className="price-delta-empty">Price × delta needs at least two saved option-chain captures in this session.</div>
  if (!current.byStrike.length) return <div className="price-delta-empty">This capture has no usable open-interest values.</div>
  if (wallMetric === 'gamma' && !current.byStrike.some((row) => row.hasGamma)) return <div className="price-delta-empty">This capture has no usable gamma values. Switch Wall metric to Raw OI or use a capture with provider gamma.</div>

  const width = 1100
  const height = 390
  const left = 70
  const right = 180
  const top = 28
  const bottom = 34
  const plotRight = width - right
  const plotWidth = plotRight - left
  const sessionStart = 9 * 60 + 15
  const sessionEnd = 15 * 60 + 40
  const currentMinute = istMinute(current.at)
  const duration = period === '1h' ? 60 : period === '2h' ? 120 : Math.max(30, currentMinute - sessionStart)
  const viewStart = period === 'day' ? sessionStart : Math.max(sessionStart, currentMinute - duration)
  const viewEnd = period === 'day' ? sessionEnd : Math.max(viewStart + 1, currentMinute)
  const plotPoints = points.filter((point) => istMinute(point.at) >= viewStart && istMinute(point.at) <= viewEnd)
  const wallFor = (point: PriceDeltaPoint, side: 'call' | 'put') => {
    if (wallMetric === 'gamma') return side === 'call' ? point.callWall : point.putWall
    const oiKey = side === 'call' ? 'callOi' : 'putOi'
    return point.byStrike.reduce<StrikeDex | null>((best, row) => {
      const value = row[oiKey]
      const bestValue = best?.[oiKey] ?? 0
      if (value > bestValue || (value === bestValue && value > 0 && Math.abs(row.strike - point.spot) < Math.abs(best!.strike - point.spot))) return row
      return best
    }, null)?.strike ?? null
  }
  const wallPoints = plotPoints.map((point) => ({ ...point, callWall: wallFor(point, 'call'), putWall: wallFor(point, 'put') }))
  const displayedCurrent = wallPoints.at(-1) ?? { ...current, callWall: wallFor(current, 'call'), putWall: wallFor(current, 'put') }
  const nearStepValues = current.byStrike.slice(1).map((row, index) => row.strike - current.byStrike[index]!.strike).filter((gap) => gap > 0)
  const strikeStep = nearStepValues.length ? Math.min(...nearStepValues) : 50
  const relevantRows = current.byStrike.filter((row) => Math.abs(row.strike - current.spot) <= strikeStep * 5)
  const chartValues = points.flatMap((point) => [point.spot,
    ...(showWalls ? [wallFor(point, 'call'), wallFor(point, 'put')].filter((value): value is number => value !== null) : []),
    ...(showZero && point.zeroDelta !== null ? [point.zeroDelta] : []),
  ])
  const minValue = Math.min(...chartValues)
  const maxValue = Math.max(...chartValues)
  const yPad = Math.max(strikeStep * 1.3, (maxValue - minValue) * .12)
  const low = minValue - yPad
  const high = maxValue + yPad
  const y = (value: number) => top + (high - value) / Math.max(1, high - low) * (height - top - bottom)
  const x = (point: PriceDeltaPoint) => left + (istMinute(point.at) - viewStart) / Math.max(1, viewEnd - viewStart) * plotWidth
  const spotPath = plotPoints.map((point, index) => `${index ? 'L' : 'M'} ${x(point).toFixed(1)} ${y(point.spot).toFixed(1)}`).join(' ')
  const callWallPath = stepPath(wallPoints, (point) => point.callWall, x, y)
  const putWallPath = stepPath(wallPoints, (point) => point.putWall, x, y)
  const zeroPath = stepPath(plotPoints, (point) => point.zeroDelta, x, y)
  const profileValue = (row: StrikeDex) => wallMetric === 'gamma' ? row.netCr : row.callOi - row.putOi
  const profileMax = Math.max(1, ...relevantRows.flatMap((row) => wallMetric === 'gamma' ? [Math.abs(row.netCr)] : [row.callOi, row.putOi]))
  const maxGammaExposure = Math.max(1, ...points.map((point) => Math.abs(point.netDexCr)))
  const barLeft = plotRight + 28
  const barRight = width - 72
  const barCenter = (barLeft + barRight) / 2
  const barMaxWidth = (barRight - barLeft) / 2
  const selectedHoverPoint = hoverIndex === null ? null : plotPoints[hoverIndex] ?? null
  const selectedHover = selectedHoverPoint ? { ...selectedHoverPoint, callWall: wallFor(selectedHoverPoint, 'call'), putWall: wallFor(selectedHoverPoint, 'put') } : null
  const zeroDistance = current.zeroDelta === null ? null : current.zeroDelta - current.spot
  const touchThreshold = Math.max(2, strikeStep * .1)
  const touch = zeroDistance !== null && Math.abs(zeroDistance) <= touchThreshold
  const tickMinutes = Array.from({ length: 5 }, (_, index) => viewStart + (viewEnd - viewStart) * index / 4)
  const selectedIndexFor = (minute: number) => {
    let bestIndex = 0
    for (let index = 1; index < plotPoints.length; index += 1) {
      if (Math.abs(istMinute(plotPoints[index]!.at) - minute) < Math.abs(istMinute(plotPoints[bestIndex]!.at) - minute)) bestIndex = index
    }
    return bestIndex
  }
  const onPointer = (event: ReactPointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const localX = (event.clientX - bounds.left) / bounds.width * width
    if (localX < left || localX > plotRight) { setHoverIndex(null); return }
    const minute = viewStart + (localX - left) / plotWidth * (viewEnd - viewStart)
    if (minute > currentMinute) {
      setHoverIndex(null)
      if (event.type === 'pointerdown') {
        let sourceIndex = 0
        for (let index = 1; index < history.length; index += 1) {
          if (Math.abs(istMinute(history[index]!.at) - minute) < Math.abs(istMinute(history[sourceIndex]!.at) - minute)) sourceIndex = index
        }
        onSelectIndex(sourceIndex)
      }
      return
    }
    const index = selectedIndexFor(minute)
    setHoverIndex(index)
    if (event.type === 'pointerdown') {
      const sourceIndex = history.findIndex((row) => row.at === plotPoints[index]!.at)
      if (sourceIndex >= 0) onSelectIndex(sourceIndex)
    }
  }
  const fmt = (value: number | null) => value === null ? '—' : value.toLocaleString('en-IN', { maximumFractionDigits: 0 })

  return <section className="price-delta-dashboard">
    <div className="price-delta-topline"><div><strong>{symbol} · Price × delta</strong><span>{wallMetric === 'oi' ? 'Raw OI walls · gamma exposure context' : 'Gamma-weighted walls and exposure'} · replay {istTime(current.at)} IST</span></div><div className="price-delta-controls" role="group" aria-label="Chart controls">
      {(['1h', '2h', 'day'] as ViewPeriod[]).map((item) => <button type="button" key={item} className={period === item ? 'active' : ''} aria-pressed={period === item} onClick={() => setPeriod(item)}>{item === 'day' ? 'Day' : item}</button>)}
      <button type="button" className={showWalls ? 'active' : ''} aria-pressed={showWalls} onClick={() => setShowWalls((value) => !value)}>Walls</button>
      <span className="price-delta-control-label">Wall metric</span>
      <button type="button" className={wallMetric === 'oi' ? 'active' : ''} aria-pressed={wallMetric === 'oi'} onClick={() => setWallMetric('oi')}>Raw OI</button>
      <button type="button" className={wallMetric === 'gamma' ? 'active' : ''} aria-pressed={wallMetric === 'gamma'} onClick={() => setWallMetric('gamma')}>Gamma</button>
      <button type="button" className={showZero ? 'active' : ''} aria-pressed={showZero} onClick={() => setShowZero((value) => !value)}>Zero Δ · gamma</button>
      <button type="button" className={showRail ? 'active' : ''} aria-pressed={showRail} onClick={() => setShowRail((value) => !value)}>Rail</button>
      <button type="button" className={showHeat ? 'active' : ''} aria-pressed={showHeat} onClick={() => setShowHeat((value) => !value)}>Heat</button>
    </div></div>
    <div className="price-delta-readouts">
      <article><small>{symbol}</small><strong>{fmt(current.spot)}</strong><span>spot at {istTime(current.at)}</span></article>
      <article><small>Call wall · {wallMetric === 'oi' ? 'raw OI' : 'gamma'}</small><strong className="call-wall-text">{fmt(displayedCurrent.callWall)}</strong><span>{displayedCurrent.callWall === null ? `No ${wallMetric === 'oi' ? 'call OI' : 'positive net exposure'} in captured chain` : `${displayedCurrent.callWall - current.spot > 0 ? '+' : ''}${fmt(displayedCurrent.callWall - current.spot)} pts from spot`}</span></article>
      <article><small>Zero γ exposure</small><strong>{fmt(current.zeroDelta)}</strong><span className={touch ? 'price-delta-touch' : ''}>{zeroDistance === null ? 'No zero crossing in chain' : `${zeroDistance > 0 ? '+' : ''}${fmt(zeroDistance)} pts · ${touch ? 'spot at level' : 'from spot'}`}</span></article>
      <article><small>Put wall · {wallMetric === 'oi' ? 'raw OI' : 'gamma'}</small><strong className="put-wall-text">{fmt(displayedCurrent.putWall)}</strong><span>{displayedCurrent.putWall === null ? `No ${wallMetric === 'oi' ? 'put OI' : 'negative net exposure'} in captured chain` : `${displayedCurrent.putWall - current.spot > 0 ? '+' : ''}${fmt(displayedCurrent.putWall - current.spot)} pts from spot`}</span></article>
      <article><small>Net exposure · all strikes</small><strong className={current.netDexCr >= 0 ? 'positive' : 'negative'}>{current.netDexCr > 0 ? '+' : ''}{formatCr(current.netDexCr)} Cr</strong><span>Gamma × OI × spot² × 1% · before time scaling</span></article>
    </div>
    <div className="price-delta-chart-wrap"><svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={`${symbol} spot, call wall, put wall, zero delta level and per-strike net DEX chart`} onPointerMove={onPointer} onPointerDown={onPointer} onPointerLeave={() => setHoverIndex(null)}>
      {[0, 1, 2, 3, 4].map((tick) => { const value = high - (high - low) * tick / 4; return <g key={tick}><line x1={left} x2={plotRight} y1={y(value)} y2={y(value)} className="price-delta-grid"/><text x={left - 8} y={y(value) + 4} textAnchor="end" className="price-delta-axis">{fmt(value)}</text></g> })}
      {showHeat && plotPoints.map((point) => <rect key={`heat-${point.at}`} x={x(point)} y={top} width={Math.max(1, plotWidth / Math.max(1, plotPoints.length))} height={height - top - bottom} className={point.netDexCr >= 0 ? 'price-delta-heat positive' : 'price-delta-heat negative'} opacity={Math.min(.14, Math.abs(point.netDexCr) / (maxGammaExposure * 8))}/>)}
      {showRail && <>{relevantRows.map((row) => <line key={row.strike} x1={left} x2={plotRight} y1={y(row.strike)} y2={y(row.strike)} className="price-delta-rail"/>)}<path d={spotPath} className="price-delta-spot"/></>}
      {showWalls && <><path d={callWallPath} className="price-delta-call-wall"/><path d={putWallPath} className="price-delta-put-wall"/></>}
      {showZero && <path d={zeroPath} className="price-delta-zero"/>}
      <text x={barCenter} y={top - 8} textAnchor="middle" className="price-delta-profile-title">{wallMetric === 'oi' ? 'CE − PE OI BY STRIKE · shares' : 'NET EXPOSURE BY STRIKE · Cr / 1%'}</text>
      <line x1={barCenter} x2={barCenter} y1={top} y2={height - bottom} className="price-delta-profile-zero"/>
      {relevantRows.map((row) => { const value = profileValue(row); const bar = Math.abs(value) / profileMax * barMaxWidth; const isCurrent = Math.abs(row.strike - current.spot) < strikeStep / 2; return <g key={`profile-${row.strike}`}><line x1={value >= 0 ? barCenter : barCenter - bar} x2={value >= 0 ? barCenter + bar : barCenter} y1={y(row.strike)} y2={y(row.strike)} className={`price-delta-profile-bar ${value >= 0 ? 'positive' : 'negative'}`}><title>{wallMetric === 'oi' ? `Strike ${fmt(row.strike)} · CE OI ${(row.callOi / 1e6).toFixed(2)}m · PE OI ${(row.putOi / 1e6).toFixed(2)}m${isCurrent ? ' · near spot' : ''}` : `Strike ${fmt(row.strike)} · net exposure ${row.netCr > 0 ? '+' : ''}${formatCr(row.netCr)} Cr${isCurrent ? ' · near spot' : ''}`}</title></line><text x={width - 12} y={y(row.strike) + 4} textAnchor="end" className={isCurrent ? 'price-delta-axis near-spot' : 'price-delta-axis'}>{fmt(row.strike)}</text></g> })}
      {selectedHover && <g className="price-delta-hover"><line x1={x(selectedHover)} x2={x(selectedHover)} y1={top} y2={height - bottom}/><circle cx={x(selectedHover)} cy={y(selectedHover.spot)} r="4"/></g>}
      {tickMinutes.map((minute) => <text key={minute} x={left + (minute - viewStart) / Math.max(1, viewEnd - viewStart) * plotWidth} y={height - 7} textAnchor="middle" className="price-delta-axis">{timeLabel(minute)}</text>)}
    </svg>{selectedHover && <div className="price-delta-tooltip"><strong>{istTime(selectedHover.at)} IST</strong><span>Spot {fmt(selectedHover.spot)} · net gamma exposure {selectedHover.netDexCr > 0 ? '+' : ''}{formatCr(selectedHover.netDexCr)} Cr / 1%</span><span>Call wall {fmt(selectedHover.callWall)} · Zero γ {fmt(selectedHover.zeroDelta)} · Put wall {fmt(selectedHover.putWall)}</span></div>}</div>
    <div className="price-delta-legend"><span><i className="spot"/>Spot</span><span><i className="call-wall"/>Call wall · {wallMetric === 'oi' ? 'highest CE OI' : 'highest net gamma exposure'}</span><span><i className="zero"/>Zero γ exposure</span><span><i className="put-wall"/>Put wall · {wallMetric === 'oi' ? 'highest PE OI' : 'lowest net gamma exposure'}</span></div>
    <p className="price-delta-note">{wallMetric === 'oi' ? 'Raw OI mode: call and put walls are selected independently from the largest CE OI and PE OI strikes. The profile bars show CE OI minus PE OI by strike; they do not identify who holds either side.' : 'Gamma mode: walls use the strongest positive or negative per-strike exposure, calculated as provider gamma × OI × spot² × 1%, quoted in ₹ crore per 1% move. This follows the published standing-exposure sign convention (calls positive, puts negative), before time scaling; it does not identify who holds the contracts.'} Zero Δ remains the nearest genuine sign crossing in the gamma exposure profile, when one exists. These are descriptive positioning estimates, not directional trade signals.</p>
  </section>
}
