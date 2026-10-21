import type { ClassifiedLeg, StrikeRow } from '../../types/options'
import { formatCr } from '../../utils/format'
import { OI_CLASS_COLOR, OI_CLASS_LABEL } from '../../utils/oiClass'

type Measure = 'state' | 'flow' | 'initiated'
type Side = 'call' | 'put'

interface Props {
  strikes: StrikeRow[]
  spot: number
  hasBaseline: boolean
}

const MEASURES: Measure[] = ['state', 'flow', 'initiated']

function valueFor(leg: ClassifiedLeg | null, side: Side, measure: Measure, spot: number): number {
  if (!leg) return 0
  const optionSign = side === 'call' ? 1 : -1
  const deltaWeight = Math.abs(leg.delta) * spot / 1e7
  if (measure === 'state') return optionSign * leg.oi * deltaWeight
  const flow = optionSign * Math.abs(leg.deltaOi) * deltaWeight
  if (measure === 'flow') return flow
  if (leg.oiClass === 'unclassified' || leg.oiClass === 'no_change') return 0
  return Math.abs(leg.deltaOi) * deltaWeight * leg.initiatedSign
}

function MeasureCell({ value, maxAbs }: { value: number; maxAbs: number }) {
  const width = Math.abs(value) === 0 ? 0 : Math.min(50, Math.max(2, Math.abs(value) / Math.max(maxAbs, 0.0001) * 50))
  const positive = value >= 0
  return (
    <div className="delta-metric-cell">
      <span className={`delta-metric-value ${positive ? 'positive' : 'negative'}`}>
        {value > 0 ? '+' : ''}{formatCr(value)}
      </span>
      <span className="delta-bar-track" aria-hidden="true">
        <span className={`delta-bar ${positive ? 'is-positive' : 'is-negative'}`} style={{ width: `${width}%` }} />
      </span>
    </div>
  )
}

export function DeltaByStrike({ strikes, spot, hasBaseline }: Props) {
  const maxima = Object.fromEntries(MEASURES.map((measure) => [measure, Math.max(
    0.0001,
    ...strikes.flatMap((row) => [
      Math.abs(valueFor(row.call, 'call', measure, spot)),
      Math.abs(valueFor(row.put, 'put', measure, spot)),
    ]),
  )])) as Record<Measure, number>

  const totals = Object.fromEntries(MEASURES.map((measure) => [measure, {
    call: strikes.reduce((sum, row) => sum + valueFor(row.call, 'call', measure, spot), 0),
    put: strikes.reduce((sum, row) => sum + valueFor(row.put, 'put', measure, spot), 0),
  }])) as Record<Measure, Record<Side, number>>
  const netInitiated = totals.initiated.call + totals.initiated.put
  const atm = strikes.reduce((nearest, row) =>
    Math.abs(row.strike - spot) < Math.abs(nearest - spot) ? row.strike : nearest,
  strikes[0]?.strike ?? spot)

  return (
    <div className="delta-profile-wrap">
      <div className="delta-profile-heading">
        <div><strong>Delta by strike</strong><span> Calls on the left · puts on the right · each measure scaled independently</span></div>
        <span className="delta-profile-spot">Spot {spot.toLocaleString('en-IN')}</span>
      </div>
      {!hasBaseline && <div className="delta-profile-note">Flow and Initiated bars need a comparison baseline; State shows current OI-weighted delta.</div>}
      <div className="delta-profile-scroll">
        <table className="delta-profile-table">
          <thead>
            <tr>
              <th colSpan={3} className="call-header">Calls</th>
              <th rowSpan={2} className="delta-profile-strike-head">Strike</th>
              <th colSpan={3} className="put-header">Puts</th>
            </tr>
            <tr>{MEASURES.map((measure) => <th key={`call-${measure}`}>{measure}</th>)}{MEASURES.map((measure) => <th key={`put-${measure}`}>{measure}</th>)}</tr>
          </thead>
          <tbody>
            {strikes.map((row) => (
              <tr key={row.strike} className={row.strike === atm ? 'delta-profile-atm' : ''}>
                {MEASURES.map((measure) => (
                  <td key={`call-${measure}`}>
                    <div className="delta-profile-leg">
                      {measure === 'initiated' && row.call && hasBaseline && (
                        <span className="delta-class-square" title={OI_CLASS_LABEL[row.call.oiClass]} style={{ backgroundColor: OI_CLASS_COLOR[row.call.oiClass] }} />
                      )}
                      <MeasureCell value={valueFor(row.call, 'call', measure, spot)} maxAbs={maxima[measure]} />
                    </div>
                  </td>
                ))}
                <td className="delta-profile-strike">{row.strike.toLocaleString('en-IN')}{row.strike === atm && <span className="delta-atm-label">ATM</span>}</td>
                {MEASURES.map((measure) => (
                  <td key={`put-${measure}`}>
                    <div className="delta-profile-leg put-side">
                      <MeasureCell value={valueFor(row.put, 'put', measure, spot)} maxAbs={maxima[measure]} />
                      {measure === 'initiated' && row.put && hasBaseline && (
                        <span className="delta-class-square" title={OI_CLASS_LABEL[row.put.oiClass]} style={{ backgroundColor: OI_CLASS_COLOR[row.put.oiClass] }} />
                      )}
                    </div>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              {MEASURES.map((measure) => <td key={`total-call-${measure}`}><MeasureCell value={totals[measure].call} maxAbs={maxima[measure]} /></td>)}
              <th className="delta-profile-total-strike">TOTAL<span>Net Initiated {netInitiated > 0 ? '+' : ''}{formatCr(netInitiated)} Cr</span></th>
              {MEASURES.map((measure) => <td key={`total-put-${measure}`}><MeasureCell value={totals[measure].put} maxAbs={maxima[measure]} /></td>)}
            </tr>
          </tfoot>
        </table>
      </div>
      <div className="delta-profile-legend"><span><i className="positive-swatch" /> Positive</span><span><i className="negative-swatch" /> Negative</span><span><i className="delta-class-square legend-class" /> OI classification</span></div>
    </div>
  )
}
