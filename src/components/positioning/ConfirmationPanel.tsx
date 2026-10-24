import { useMemo, useState } from 'react'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'
import { buildPositioningSnapshot } from '../../engine/classify'
import { formatCr } from '../../utils/format'

function indiaTime(at: string): string {
  return new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
}

type Direction = 'bullish' | 'bearish' | 'neutral'
type SampledCandle = { bucket: number; open: number; high: number; low: number; close: number; rowIndex: number }
type Alignment = 'aligned' | 'diverging' | 'mixed'

function compareWindow(current: RecordedQuoteSnapshot, history: RecordedQuoteSnapshot[], minutes: number) {
  const target = Date.parse(current.at) - minutes * 60_000
  const baseline = history.reduce<RecordedQuoteSnapshot | null>((found, frame) => {
    if (Date.parse(frame.at) > target) return found
    if (!found || Date.parse(frame.at) > Date.parse(found.at)) return frame
    return found
  }, null)
  if (!baseline || target - Date.parse(baseline.at) > 2 * 60_000) return null
  const baseLegs = new Map(baseline.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
  const legs = current.legs.map((leg) => {
    const base = baseLegs.get(`${leg.strike}:${leg.optionType}`)
    return { ...leg, prevOi: base?.oi ?? leg.oi, prevLtp: base?.ltp ?? leg.ltp, comparisonAvailable: Boolean(base) }
  })
  const snapshot = buildPositioningSnapshot(legs, current.spot)
  const priceMovePct = baseline.spot ? (current.spot - baseline.spot) / baseline.spot * 100 : 0
  const priceDirection: Direction | 'flat' = priceMovePct > 0.05 ? 'bullish' : priceMovePct < -0.05 ? 'bearish' : 'flat'
  const deltaDirection = snapshot.verdict as Direction
  const alignment: Alignment = priceDirection !== 'flat' && deltaDirection !== 'neutral'
    ? priceDirection === deltaDirection ? 'aligned' : 'diverging'
    : 'mixed'
  return { alignment, direction: deltaDirection, coverage: snapshot.summary.readPct }
}

export function ConfirmationPanel({ history, symbol = 'NIFTY' }: { history: RecordedQuoteSnapshot[]; symbol?: string }) {
  const [showSpot, setShowSpot] = useState(true)
  const [chartStyle, setChartStyle] = useState<'line' | 'candles'>('line')
  const [candleInterval, setCandleInterval] = useState(1)
  const series = useMemo(() => {
    const opening = history.find(({ at }) => indiaTime(at) >= '09:15' && indiaTime(at) <= '09:20')
    if (!opening) return { rows: [], opening: null, current: null }
    const openKeys = new Map(opening.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
    const rows = history.filter(({ at }) => at >= opening.at).map((frame) => {
      const legs = frame.legs.map((leg) => {
        const base = openKeys.get(`${leg.strike}:${leg.optionType}`)
        return { ...leg, prevOi: base?.oi ?? leg.oi, prevLtp: base?.ltp ?? leg.ltp, comparisonAvailable: Boolean(base) }
      })
      const snapshot = buildPositioningSnapshot(legs, frame.spot)
      return {
        at: frame.at,
        time: indiaTime(frame.at),
        spot: frame.spot,
        spotMovePct: opening.spot ? (frame.spot - opening.spot) / opening.spot * 100 : 0,
        initiated: snapshot.summary.initiatedCr,
        direction: snapshot.verdict as Direction,
        coverage: snapshot.summary.readPct,
      }
    })
    const current = rows.at(-1) ?? null
    const spotMovePct = current && opening.spot ? (current.spot - opening.spot) / opening.spot * 100 : 0
    const priceDirection: Direction | 'flat' = spotMovePct > 0.05 ? 'bullish' : spotMovePct < -0.05 ? 'bearish' : 'flat'
    const aligned = current && priceDirection !== 'flat' && current.direction !== 'neutral'
      ? (current.direction === priceDirection ? 'aligned' : 'diverging')
      : 'mixed'
    const recent = rows.slice(-5)
    const persistence = current ? recent.filter((row) => row.direction === current.direction).length : 0
    const alignmentPersistence = current
      ? recent.filter((row) => {
        const price: Direction | 'flat' = row.spotMovePct > 0.05 ? 'bullish' : row.spotMovePct < -0.05 ? 'bearish' : 'flat'
        return price === current.direction && row.direction !== 'neutral'
      }).length
      : 0
    const endpoint = history.at(-1)
    const previousHistory = history.slice(0, -1)
    const oneMinute = current && endpoint ? compareWindow(endpoint, previousHistory, 1) : null
    const windows = current && endpoint ? [5, 15].map((minutes) => compareWindow(endpoint, previousHistory, minutes)) : []
    return { rows, opening, current, spotMovePct, priceDirection, aligned, persistence, alignmentPersistence, oneMinute, windows }
  }, [history])

  if (!series.opening || !series.current) return <section className="confirmation-panel"><strong>Price and positioning confirmation</strong><p className="context-empty">No saved 09:15–09:20 opening capture is available. A since-open timeline needs that baseline.</p></section>

  const current = series.current
  const spotCandles: SampledCandle[] = []
  const deltaCandles: SampledCandle[] = []
  const intervalMs = candleInterval * 60_000
  for (let index = 0; index < series.rows.length; index += 1) {
    const row = series.rows[index]
    const bucket = Math.floor(Date.parse(row.at) / intervalMs)
    const previous = series.rows[index - 1]
    const adjacent = previous && Date.parse(row.at) - Date.parse(previous.at) <= intervalMs
    for (const [candles, value] of [[spotCandles, row.spot], [deltaCandles, row.initiated]] as const) {
      const open = adjacent ? (candles === spotCandles ? previous!.spot : previous!.initiated) : value
      const existing = candles.at(-1)
      if (existing?.bucket === bucket) {
        existing.high = Math.max(existing.high, value)
        existing.low = Math.min(existing.low, value)
        existing.close = value
        existing.rowIndex = index
      } else {
        candles.push({ bucket, open, high: Math.max(open, value), low: Math.min(open, value), close: value, rowIndex: index })
      }
    }
  }
  const alignedLabel = series.aligned === 'aligned' ? 'Price and positioning aligned'
    : series.aligned === 'diverging' ? 'Price and positioning diverging' : 'Mixed / near-flat'
  const directionLabel = current.direction[0].toUpperCase() + current.direction.slice(1)
  const rollingConfirmed = series.windows.length === 2 && series.windows.every((window) =>
    window?.alignment === 'aligned' && window.direction === current.direction && window.coverage >= 50)
  const earlyWindowAgrees = series.oneMinute?.alignment === 'aligned'
    && series.oneMinute.direction === current.direction && series.oneMinute.coverage >= 50
  const fiveMinuteAgreesOrUnavailable = !series.windows[0]
    || (series.windows[0].alignment === 'aligned' && series.windows[0].direction === current.direction && series.windows[0].coverage >= 50)
  const earlyCandidate = current.time >= '09:20' && series.aligned === 'aligned' && earlyWindowAgrees && fiveMinuteAgreesOrUnavailable
    && series.alignmentPersistence === 5 && current.coverage >= 50
  const entryCandidate = series.aligned === 'aligned' && rollingConfirmed && series.alignmentPersistence === 5 && current.coverage >= 50
  const entrySide = current.direction === 'bearish' ? 'Call-side premium selling' : 'Put-side premium selling'
  const opposingWindows = series.windows.length === 2 && series.windows.every((window) =>
    window?.alignment === 'aligned' && window.direction !== current.direction)
  const exitWatch = opposingWindows || series.aligned === 'diverging'
  const actionHeadline = entryCandidate
    ? `${current.direction.toUpperCase()} · stronger confirmation · ${entrySide} candidate`
    : earlyCandidate
      ? `EARLY ${current.direction.toUpperCase()} · ${entrySide} candidate`
      : exitWatch ? 'Alignment weakened · review open exposure' : 'Wait · confirmation is incomplete'
  const chart = { width: 900, height: 260, left: 64, right: 68, top: 12, bottom: 28 }
  const plotWidth = chart.width - chart.left - chart.right
  const plotHeight = chart.height - chart.top - chart.bottom
  const spotValues = series.rows.map((row) => row.spotMovePct)
  const spotMin = Math.min(...spotValues)
  const spotMax = Math.max(...spotValues)
  const spotPad = Math.max((spotMax - spotMin) * 0.08, 0.01)
  const ySpotMin = spotMin - spotPad
  const ySpotMax = spotMax + spotPad
  const deltaValues = series.rows.map((row) => row.initiated)
  const deltaMin = Math.min(0, ...deltaValues)
  const deltaMax = Math.max(0, ...deltaValues)
  const deltaPad = Math.max((deltaMax - deltaMin) * 0.08, 1)
  const yDeltaMin = deltaMin - deltaPad
  const yDeltaMax = deltaMax + deltaPad
  const x = (index: number) => chart.left + (series.rows.length < 2 ? 0 : index / (series.rows.length - 1) * plotWidth)
  const ySpot = (value: number) => chart.top + (ySpotMax - value) / (ySpotMax - ySpotMin) * plotHeight
  const yDelta = (value: number) => chart.top + (yDeltaMax - value) / (yDeltaMax - yDeltaMin) * plotHeight
  const spotPath = series.rows.map((row, index) => `${index ? 'L' : 'M'} ${x(index).toFixed(1)} ${ySpot(row.spotMovePct).toFixed(1)}`).join(' ')
  const deltaPath = series.rows.map((row, index) => `${index ? 'L' : 'M'} ${x(index).toFixed(1)} ${yDelta(row.initiated).toFixed(1)}`).join(' ')
  const candleWidth = Math.max(2, Math.min(10, plotWidth / Math.max(1, series.rows.length - 1) * 1.2 * candleInterval))

  return <section className="confirmation-panel">
    <div className="volatility-heading"><div><strong>Price and positioning confirmation</strong><span>Captured samples · playhead {current.time} IST · compared with opening capture {indiaTime(series.opening.at)}</span></div><div className="confirmation-actions"><div className="confirmation-style-toggle" aria-label="Chart style"><button type="button" aria-pressed={chartStyle === 'line'} onClick={() => setChartStyle('line')}>Lines</button><button type="button" aria-pressed={chartStyle === 'candles'} onClick={() => setChartStyle('candles')}>Candles</button></div>{chartStyle === 'candles' && <div className="candle-interval-control" aria-label="Candle interval"><span>Interval</span><button type="button" aria-label="Decrease candle interval" disabled={candleInterval <= 1} onClick={() => setCandleInterval((minutes) => Math.max(1, minutes - 1))}>−</button><strong>{candleInterval} min</strong><button type="button" aria-label="Increase candle interval" disabled={candleInterval >= 60} onClick={() => setCandleInterval((minutes) => Math.min(60, minutes + 1))}>+</button></div>}<button type="button" className="confirmation-toggle" onClick={() => setShowSpot((visible) => !visible)}>{showSpot ? 'Hide spot' : 'Show spot'}</button><span className={`confirmation-pill ${series.aligned}`}>{alignedLabel}</span></div></div>
    <div className="confirmation-metrics">
      <article><small>Spot since open</small><strong className={series.spotMovePct >= 0 ? 'positive' : 'negative'}>{series.spotMovePct > 0 ? '+' : ''}{series.spotMovePct.toFixed(2)}%</strong><span>{current.spot.toLocaleString('en-IN')} · ±0.05% treated as near-flat</span></article>
      <article><small>Initiated direction</small><strong className={current.direction === 'bullish' ? 'positive' : current.direction === 'bearish' ? 'negative' : ''}>{directionLabel}</strong><span>{formatCr(current.initiated)} Cr · {current.coverage}% classified</span></article>
      <article><small>Same direction · last 5 captures</small><strong>{series.persistence}/5</strong><span>{series.rows.length < 5 ? 'Early sample; fewer than five points' : `Current read is ${series.persistence} of the last 5 captures`}</span></article>
    </div>
    <div className={`confirmation-action-card ${entryCandidate ? 'candidate' : exitWatch ? 'exit-watch' : 'waiting'}`}>
      <div className="confirmation-action-title"><small>Paper-trade decision aid · experimental</small><strong>{actionHeadline}</strong></div>
      <div><span>Entry check</span><p>{entryCandidate
        ? `Since-open, 5-minute and 15-minute price/positioning reads agree, with ${series.alignmentPersistence}/5 recent captures aligned. Review the ${entrySide.toLowerCase()} idea against your strike, premium and risk limits.`
        : earlyCandidate
          ? `Early read: since-open and 1-minute readings agree, the available 5-minute read is not opposing, and all 5 recent captures align. This is lower-confidence; use it as an early paper candidate while waiting for the 5-minute and 15-minute checks to mature.`
          : 'Early candidate requires since-open + 1-minute agreement and 5/5 aligned recent captures from 09:20 onward. The stronger tier also requires the 5-minute and 15-minute reads to agree.'}</p></div>
      <div><span>Exit review</span><p>{exitWatch
        ? 'Price and positioning are no longer aligned, or the short windows point the other way. Review any open paper exposure and your preset premium stop.'
        : `If using this bias for a paper position, review it if both short windows turn against the entry direction or your preset premium stop is reached.`}</p></div>
      <small className="confirmation-action-note">Directional context only; early candidates have less confirmation. This does not choose a strike, size, or stop and is not validated as a profitable strategy.</small>
    </div>
    {current.coverage < 50 && <p className="context-caveat">Low classified coverage: less than half of the observed OI change has a premium-based category. Treat the direction summary cautiously.</p>}
    <div className="confirmation-chart-wrap">
      {series.rows.length < 2 ? <p className="context-empty">The chart appears after at least two captures from the opening baseline.</p> : <svg className="confirmation-chart" viewBox={`0 0 ${chart.width} ${chart.height}`} role="img" aria-label={`${symbol} spot ${chartStyle} and initiated-delta ${chartStyle} on a shared time axis`}>
        {[0, 1, 2, 3, 4].map((tick) => {
          const fraction = tick / 4
          const y = chart.top + fraction * plotHeight
          const spotValue = ySpotMax - fraction * (ySpotMax - ySpotMin)
          const deltaValue = yDeltaMax - fraction * (yDeltaMax - yDeltaMin)
          return <g key={tick}><line x1={chart.left} x2={chart.width - chart.right} y1={y} y2={y} stroke="#263640" strokeDasharray="3 4" />
            {showSpot && <text x={chart.left - 8} y={y + 4} textAnchor="end" fill="#69aefc" fontSize="11">{spotValue.toFixed(2)}%</text>}
            <text x={chart.width - chart.right + 8} y={y + 4} textAnchor="start" fill="#8fa6ff" fontSize="11">{deltaValue.toFixed(0)}</text></g>
        })}
        <line x1={chart.left} x2={chart.width - chart.right} y1={yDelta(0)} y2={yDelta(0)} stroke="#65757e" />
        {showSpot && <>
          {chartStyle === 'line' ? <>
            <path d={spotPath} fill="none" stroke="#69aefc" strokeWidth="2.2" vectorEffect="non-scaling-stroke" />
            {series.rows.map((row, index) => <circle key={row.at} cx={x(index)} cy={ySpot(row.spotMovePct)} r="2.2" fill="#69aefc"><title>{row.time} IST · {symbol} {row.spot.toLocaleString('en-IN')} · {row.spotMovePct > 0 ? '+' : ''}{row.spotMovePct.toFixed(2)}% from open</title></circle>)}
          </> : spotCandles.map((candle) => {
            const row = series.rows[candle.rowIndex]
            const openY = ySpot((candle.open - series.opening!.spot) / series.opening!.spot * 100)
            const closeY = ySpot((candle.close - series.opening!.spot) / series.opening!.spot * 100)
            const highY = ySpot((candle.high - series.opening!.spot) / series.opening!.spot * 100)
            const lowY = ySpot((candle.low - series.opening!.spot) / series.opening!.spot * 100)
            const color = candle.close > candle.open ? '#54c5b4' : candle.close < candle.open ? '#ff8c7a' : '#91a1aa'
            return <g key={`spot-${candle.bucket}`}>
              <line x1={x(candle.rowIndex)} x2={x(candle.rowIndex)} y1={highY} y2={lowY} stroke={color} strokeWidth="1" />
              <rect x={x(candle.rowIndex) - candleWidth / 2} y={Math.min(openY, closeY)} width={candleWidth} height={Math.max(1, Math.abs(closeY - openY))} fill={color} stroke={color} strokeWidth="0.7">
            <title>{row.time} IST · sampled {candleInterval}-minute {symbol} candle · O {candle.open.toLocaleString('en-IN')} · H {candle.high.toLocaleString('en-IN')} · L {candle.low.toLocaleString('en-IN')} · C {candle.close.toLocaleString('en-IN')}</title>
              </rect>
            </g>
          })}
        </>}
        {chartStyle === 'line' ? <path d={deltaPath} fill="none" stroke="#8fa6ff" strokeWidth="2.2" vectorEffect="non-scaling-stroke" /> : deltaCandles.map((candle) => {
          const row = series.rows[candle.rowIndex]
          const openY = yDelta(candle.open)
          const closeY = yDelta(candle.close)
          const highY = yDelta(candle.high)
          const lowY = yDelta(candle.low)
          const color = candle.close > candle.open ? '#54c5b4' : candle.close < candle.open ? '#ff8c7a' : '#91a1aa'
          return <g key={`delta-${candle.bucket}`}>
            <line x1={x(candle.rowIndex)} x2={x(candle.rowIndex)} y1={highY} y2={lowY} stroke={color} strokeWidth="1" />
            <rect x={x(candle.rowIndex) - candleWidth / 2} y={Math.min(openY, closeY)} width={candleWidth} height={Math.max(1, Math.abs(closeY - openY))} fill={color} stroke={color} strokeWidth="0.7">
              <title>{row.time} IST · initiated delta sampled {candleInterval}-minute candle · O {candle.open.toFixed(1)} · H {candle.high.toFixed(1)} · L {candle.low.toFixed(1)} · C {candle.close.toFixed(1)} Cr</title>
            </rect>
          </g>
        })}
        {[0, 0.25, 0.5, 0.75, 1].map((fraction) => {
          const index = Math.round(fraction * (series.rows.length - 1))
          return <text key={fraction} x={x(index)} y={chart.height - 6} textAnchor={fraction === 0 ? 'start' : fraction === 1 ? 'end' : 'middle'} fill="#91a1aa" fontSize="11">{series.rows[index]?.time}</text>
        })}
        {showSpot && <text x="2" y={chart.top + plotHeight / 2} transform={`rotate(-90 12 ${chart.top + plotHeight / 2})`} fill="#69aefc" fontSize="10">Spot change (%)</text>}
        <text x={chart.width - 3} y={chart.top + plotHeight / 2} transform={`rotate(90 ${chart.width - 12} ${chart.top + plotHeight / 2})`} fill="#8fa6ff" fontSize="10">Initiated (Cr)</text>
      </svg>}
    </div>
    <div className="confirmation-legend">{showSpot && <span><i className="spot-legend" /> {symbol} spot</span>}{chartStyle === 'line' ? <span><i className="position-legend" /> Since-open initiated delta</span> : <><span><i className="candle-up-legend" /> Reading higher than previous</span><span><i className="candle-down-legend" /> Reading lower than previous</span></>}</div>
    {chartStyle === 'candles' && <p className="context-caveat">{candleInterval}-minute candles are reconstructed from stored samples; their high and low show observed samples, not every market change during the interval.</p>}
    <p className="context-caveat">“Aligned” alone only means price movement and the positioning classification agree beyond the near-flat band; it is not a probability. The paper candidate above adds 5-minute, 15-minute, and persistence checks, but has not been backtested. The chart’s axes use percent from open and Cr, so their heights are not directly comparable. No VWAP is shown because this capture stores spot, not underlying traded volume.</p>
  </section>
}
