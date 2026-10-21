import type { StrikeRow } from '../../types/options'
import { formatCr, formatShares } from '../../utils/format'
import { OI_CLASS_LABEL, OI_CLASS_COLOR } from '../../utils/oiClass'

interface Props {
  strikes: StrikeRow[]
  spot: number
  hasBaseline?: boolean
}

export function StrikeTable({ strikes, spot, hasBaseline = true }: Props) {
  const atm = Math.round(spot / 50) * 50

  const legValue = (leg: NonNullable<StrikeRow['call']>, kind: 'state' | 'flow' | 'initiated') => {
    const shares = kind === 'state' ? leg.oi : Math.abs(leg.deltaOi)
    const magnitude = (shares * Math.abs(leg.delta) * spot) / 1e7
    if (kind === 'initiated') return leg.oiClass === 'unclassified' || leg.oiClass === 'no_change' ? 0 : magnitude * leg.initiatedSign
    return magnitude * (leg.optionType === 'CE' ? 1 : -1)
  }
  const sideTotal = (side: 'call' | 'put', kind: 'oi' | 'initiated' | 'state' | 'flow') => strikes.reduce((sum, row) => {
    const leg = side === 'call' ? row.call : row.put
    if (!leg) return sum
    if (kind === 'oi') return sum + leg.deltaOi
    return sum + legValue(leg, kind)
  }, 0)
  const netInitiated = sideTotal('call', 'initiated') + sideTotal('put', 'initiated')
  const callInitiatedTotal = sideTotal('call', 'initiated')
  const putInitiatedTotal = sideTotal('put', 'initiated')

  return (
    <div className="strike-table-wrap">
      <table className="strike-table">
        <thead>
          <tr>
            <th colSpan={5} className="side-header call-header">Calls</th>
            <th className="strike-header">Strike</th>
            <th colSpan={5} className="side-header put-header">Puts</th>
          </tr>
          <tr>
            <th>Class</th>
            <th>ΔOI (shares)</th>
            <th>Initiated Δ (Cr)</th>
            <th>State Δ (Cr)</th>
            <th>Flow Δ (Cr)</th>
            <th />
            <th>Class</th>
            <th>ΔOI (shares)</th>
            <th>Initiated Δ (Cr)</th>
            <th>State Δ (Cr)</th>
            <th>Flow Δ (Cr)</th>
          </tr>
        </thead>
        <tbody>
          {strikes.map((row) => {
            const isAtm = row.strike === atm
            const call = row.call
            const put = row.put

            return (
              <tr
                key={row.strike}
                className={isAtm ? 'atm-row' : ''}
              >
                {/* Call side */}
                <td>
                  {call && hasBaseline && (
                    <span
                      className="class-badge"
                      style={{ backgroundColor: OI_CLASS_COLOR[call.oiClass] }}
                    >
                      {OI_CLASS_LABEL[call.oiClass]}
                    </span>
                  )}
                </td>
                <td className="num">
                  {call && hasBaseline ? formatShares(call.deltaOi) : '—'}
                </td>
                <td className={`num ${call && hasBaseline && legValue(call, 'initiated') >= 0 ? 'positive' : 'negative'}`}>
                  {call && hasBaseline ? `${legValue(call, 'initiated') >= 0 ? '+' : ''}${formatCr(legValue(call, 'initiated'))}` : '—'}
                </td>
                <td className={`num ${call && legValue(call, 'state') >= 0 ? 'positive' : 'negative'}`}>
                  {call ? formatCr(legValue(call, 'state')) : '—'}
                </td>
                <td className={`num ${call && hasBaseline && legValue(call, 'flow') >= 0 ? 'positive' : 'negative'}`}>
                  {call && hasBaseline ? formatCr(legValue(call, 'flow')) : '—'}
                </td>

                {/* Strike */}
                <td className={`strike-cell ${isAtm ? 'atm-strike' : ''}`}>
                  {isAtm && <span className="atm-dot" />}
                  {row.strike.toLocaleString('en-IN')}
                </td>

                {/* Put side */}
                <td>
                  {put && hasBaseline && (
                    <span
                      className="class-badge"
                      style={{ backgroundColor: OI_CLASS_COLOR[put.oiClass] }}
                    >
                      {OI_CLASS_LABEL[put.oiClass]}
                    </span>
                  )}
                </td>
                <td className="num">
                  {put && hasBaseline ? formatShares(put.deltaOi) : '—'}
                </td>
                <td className={`num ${put && hasBaseline && legValue(put, 'initiated') >= 0 ? 'positive' : 'negative'}`}>
                  {put && hasBaseline ? `${legValue(put, 'initiated') >= 0 ? '+' : ''}${formatCr(legValue(put, 'initiated'))}` : '—'}
                </td>
                <td className={`num ${put && legValue(put, 'state') >= 0 ? 'positive' : 'negative'}`}>
                  {put ? formatCr(legValue(put, 'state')) : '—'}
                </td>
                <td className={`num ${put && hasBaseline && legValue(put, 'flow') >= 0 ? 'positive' : 'negative'}`}>
                  {put && hasBaseline ? formatCr(legValue(put, 'flow')) : '—'}
                </td>
              </tr>
            )
          })}
        </tbody>
        <tfoot>
          <tr className="strike-total-row">
            <th>Total</th>
            <td className="num">{hasBaseline ? formatShares(sideTotal('call', 'oi')) : '—'}</td>
            <td className={`num ${callInitiatedTotal >= 0 ? 'positive' : 'negative'}`}>{hasBaseline ? `${callInitiatedTotal > 0 ? '+' : ''}${formatCr(callInitiatedTotal)}` : '—'}</td>
            <td className="num positive">{formatCr(sideTotal('call', 'state'))}</td>
            <td className="num positive">{hasBaseline ? formatCr(sideTotal('call', 'flow')) : '—'}</td>
            <th className="strike-cell">TOTAL<span className="strike-total-net">Net Initiated {netInitiated > 0 ? '+' : ''}{formatCr(netInitiated)} Cr</span></th>
            <th>Total</th>
            <td className="num">{hasBaseline ? formatShares(sideTotal('put', 'oi')) : '—'}</td>
            <td className={`num ${putInitiatedTotal >= 0 ? 'positive' : 'negative'}`}>{hasBaseline ? `${putInitiatedTotal > 0 ? '+' : ''}${formatCr(putInitiatedTotal)}` : '—'}</td>
            <td className="num negative">{formatCr(sideTotal('put', 'state'))}</td>
            <td className="num negative">{hasBaseline ? formatCr(sideTotal('put', 'flow')) : '—'}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}
