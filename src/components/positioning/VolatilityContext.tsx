import type { RawOptionLeg } from '../../types/options'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'

function pct(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? '—' : `${value.toFixed(2)}%`
}

function price(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? '—' : `₹${value.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
}

interface Props { legs: RawOptionLeg[]; spot: number; history?: RecordedQuoteSnapshot[] }

export function VolatilityContext({ legs, spot, history = [] }: Props) {
  const calls = legs.filter((leg) => leg.optionType === 'CE')
  const puts = legs.filter((leg) => leg.optionType === 'PE')
  const nearestCall = calls.reduce<RawOptionLeg | undefined>((best, leg) =>
    !best || Math.abs(leg.strike - spot) < Math.abs(best.strike - spot) ? leg : best, undefined)
  const nearestPut = puts.reduce<RawOptionLeg | undefined>((best, leg) =>
    !best || Math.abs(leg.strike - spot) < Math.abs(best.strike - spot) ? leg : best, undefined)
  const atmIvs = [nearestCall?.iv, nearestPut?.iv].filter((iv): iv is number => Number.isFinite(iv))
  const atmIv = atmIvs.length ? atmIvs.reduce((sum, iv) => sum + iv, 0) / atmIvs.length : undefined
  const atmStraddle = nearestCall && nearestPut ? nearestCall.ltp + nearestPut.ltp : undefined
  const quotedStraddleRange = Number.isFinite(nearestCall?.bid) && Number.isFinite(nearestPut?.bid)
    && Number.isFinite(nearestCall?.ask) && Number.isFinite(nearestPut?.ask)
    ? `${price(nearestCall!.bid! + nearestPut!.bid!)} bid / ${price(nearestCall!.ask! + nearestPut!.ask!)} ask` : '—'
  const atmQuotedWidth = Number.isFinite(nearestCall?.bid) && Number.isFinite(nearestCall?.ask)
    && Number.isFinite(nearestPut?.bid) && Number.isFinite(nearestPut?.ask)
    ? (nearestCall!.ask! - nearestCall!.bid!) + (nearestPut!.ask! - nearestPut!.bid!) : undefined
  const otmPut = puts.filter((leg) => leg.strike <= spot).sort((a, b) => b.strike - a.strike)[0]
  const otmCall = calls.filter((leg) => leg.strike >= spot).sort((a, b) => a.strike - b.strike)[0]
  const ivGap = Number.isFinite(otmPut?.iv) && Number.isFinite(otmCall?.iv) ? otmPut!.iv! - otmCall!.iv! : undefined
  const gammaRows = [...legs]
    .filter((leg) => Number.isFinite(leg.gamma) && leg.gamma! >= 0)
    .reduce((map, leg) => {
      const row = map.get(leg.strike) ?? { strike: leg.strike, call: 0, put: 0 }
      row[leg.optionType === 'CE' ? 'call' : 'put'] = leg.oi * leg.gamma!
      map.set(leg.strike, row)
      return map
    }, new Map<number, { strike: number; call: number; put: number }>())
  const profile = [...gammaRows.values()].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, 11).sort((a, b) => a.strike - b.strike)
  const maxGammaWeight = Math.max(1, ...profile.flatMap((row) => [row.call, row.put]))
  const gammaByStrike = [...gammaRows.values()].map(({ call, put }) => call + put)
  const gammaTotal = gammaByStrike.reduce((sum, value) => sum + value, 0)
  const gammaHhi = gammaTotal > 0 ? gammaByStrike.reduce((sum, value) => sum + (value / gammaTotal) ** 2, 0) * 10_000 : undefined
  const hasIv = atmIv !== undefined
  const ivRows = [...new Set(legs.filter((leg) => Number.isFinite(leg.iv)).map((leg) => leg.strike))]
    .sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot)).slice(0, 15).sort((a, b) => a - b)
    .map((strike) => ({ strike, call: calls.find((leg) => leg.strike === strike)?.iv, put: puts.find((leg) => leg.strike === strike)?.iv }))
  const maxIv = Math.max(1, ...ivRows.flatMap((row) => [row.call ?? 0, row.put ?? 0]))
  const returns = history.slice(1).flatMap((snapshot, index) => {
    const previous = history[index]
    const minutes = (Date.parse(snapshot.at) - Date.parse(previous.at)) / 60_000
    return minutes > 0 && snapshot.spot > 0 && previous.spot > 0
      ? [Math.log(snapshot.spot / previous.spot) / Math.sqrt(minutes)] : []
  })
  const meanReturn = returns.length ? returns.reduce((sum, value) => sum + value, 0) / returns.length : 0
  const realizedVol = returns.length >= 29
    ? Math.sqrt(returns.reduce((sum, value) => sum + (value - meanReturn) ** 2, 0) / (returns.length - 1) * 375 * 252) * 100
    : undefined
  const ivRealizedGap = atmIv !== undefined && realizedVol !== undefined ? atmIv - realizedVol : undefined

  return (
    <section className="volatility-context">
      <div className="volatility-heading">
        <div><strong>Volatility &amp; gamma context</strong><span>Live chain inputs · {spot.toLocaleString('en-IN')} spot</span></div>
        <span className="context-pill">{hasIv ? 'INDstocks' : 'Not in this archive'}</span>
      </div>
      <div className="volatility-metrics">
        <article><small>Near-ATM IV</small><strong>{pct(atmIv)}</strong><span>Mean of nearest call and put</span></article>
        <article><small>ATM straddle</small><strong>{price(atmStraddle)}</strong><span>Nearest call + put LTP</span></article>
        <article><small>Quoted straddle</small><strong className="quoted-range">{quotedStraddleRange}</strong><span>{atmQuotedWidth === undefined ? 'Bid/ask unavailable' : `Combined bid/ask width ${price(atmQuotedWidth)}`}</span></article>
        <article><small>Near-ATM put − call IV</small><strong>{ivGap === undefined ? '—' : `${ivGap > 0 ? '+' : ''}${ivGap.toFixed(2)} pts`}</strong><span>Nearest OTM strikes; not delta-matched</span></article>
        <article title="Realized volatility annualized from captured spot returns up to this replay point"><small>ATM IV − session realized vol</small><strong>{ivRealizedGap === undefined ? '—' : `${ivRealizedGap > 0 ? '+' : ''}${ivRealizedGap.toFixed(2)} pts`}</strong><span>{realizedVol === undefined ? 'Needs 30+ live captures' : `ATM IV ${atmIv!.toFixed(2)}% · realized ${realizedVol.toFixed(2)}% ann.`}</span></article>
      </div>
      <div className="gamma-profile iv-smile">
        <div className="gamma-profile-title"><strong>IV smile · selected expiry</strong><span>Calls and puts by strike · percentage points</span></div>
        {ivRows.length ? ivRows.map((row) => <div className="gamma-row" key={row.strike}>
          <span className="gamma-strike">{row.strike.toLocaleString('en-IN')}{Math.abs(row.strike - spot) < 0.01 ? ' · ATM' : ''}</span>
          <span className="gamma-track"><i className="gamma-call" style={{ width: `${(row.call ?? 0) / maxIv * 100}%` }} /></span>
          <span className="gamma-track"><i className="gamma-put" style={{ width: `${(row.put ?? 0) / maxIv * 100}%` }} /></span>
        </div>) : <p className="context-empty">IV is not present in this archive.</p>}
        <div className="gamma-legend"><span><i className="gamma-call-key" /> Calls</span><span><i className="gamma-put-key" /> Puts</span></div>
      </div>
      <div className="gamma-profile">
        <div className="gamma-profile-title"><strong>Gross gamma weight near spot</strong><span>OI × gamma · calls and puts shown separately · strike HHI {gammaHhi === undefined ? '—' : gammaHhi.toFixed(0)}</span></div>
        {profile.length ? profile.map((row) => (
          <div className="gamma-row" key={row.strike}>
            <span className="gamma-strike">{row.strike.toLocaleString('en-IN')}{Math.abs(row.strike - spot) < 0.01 ? ' · ATM' : ''}</span>
            <span className="gamma-track"><i className="gamma-call" style={{ width: `${row.call / maxGammaWeight * 100}%` }} /></span>
            <span className="gamma-track"><i className="gamma-put" style={{ width: `${row.put / maxGammaWeight * 100}%` }} /></span>
          </div>
        )) : <p className="context-empty">Gamma is not available for these saved rows yet. New live captures will store it when the provider supplies it.</p>}
        <div className="gamma-legend"><span><i className="gamma-call-key" /> Calls</span><span><i className="gamma-put-key" /> Puts</span></div>
      </div>
      <p className="context-caveat">The quoted straddle sums the displayed top-of-book bid and ask; it is a snapshot, not a fill guarantee. The last-price straddle can differ. Gross gamma weight describes where listed open interest is gamma-sensitive. Strike HHI measures concentration (higher means more concentrated). OI does not identify who is long or short, so this is not net dealer GEX, a gamma flip, or a directional signal. IV versus realized uses captured spot samples (about every 30 seconds while recording) up to this replay point, annualized; it needs at least 30 captured intervals and is only a rough same-session comparison. NSE EOD imports do not include IV or gamma.</p>
    </section>
  )
}
