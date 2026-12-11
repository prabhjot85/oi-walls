import type { DeltaSummary, PositioningSnapshot } from '../../types/options'
import { formatCr, formatShares } from '../../utils/format'

interface Props {
  summary: DeltaSummary
  verdict: PositioningSnapshot['verdict']
  hasComparisonBaseline?: boolean
  accumulateSinceOpen?: boolean
}

export function SummaryTable({ summary, verdict, hasComparisonBaseline = true, accumulateSinceOpen = false }: Props) {
  const isBullish = verdict === 'bullish'
  const isNeutral = verdict === 'neutral'
  const initiatedTotal = summary.initiatedLongCr + summary.initiatedShortCr

  const longPct = initiatedTotal ? Math.round((summary.initiatedLongCr / initiatedTotal) * 100) : 0
  const shortPct = initiatedTotal ? 100 - longPct : 0

  const rows = [
    {
      label: 'State',
      value: summary.stateCr,
      sign: summary.stateCr >= 0 ? 'positive' : 'negative',
      whatSign: summary.stateCr < 0 ? 'puts outweigh calls' : summary.stateCr > 0 ? 'calls outweigh puts' : 'calls and puts balance',
      howCounted: 'open OI × Δ · every contract as bought, so no side and no direction',
    },
    {
      label: 'Flow',
      value: hasComparisonBaseline ? summary.flowCr : null,
      sign: summary.flowCr >= 0 ? 'positive' : 'negative',
      whatSign: hasComparisonBaseline ? (summary.flowCr < 0 ? 'puts outweigh calls' : summary.flowCr > 0 ? 'calls outweigh puts' : 'calls and puts balance') : 'Needs comparison baseline',
      howCounted: hasComparisonBaseline ? 'ΔOI × Δ · every contract as bought, so no side and no direction' : 'Requires a compatible option-chain baseline',
    },
    {
      label: 'Initiated',
      value: hasComparisonBaseline ? summary.initiatedCr : null,
      sign: summary.initiatedCr >= 0 ? 'positive' : 'negative',
      whatSign: hasComparisonBaseline ? `${isNeutral ? '—' : isBullish ? '▲' : '▼'} ${isNeutral ? 'Balanced' : isBullish ? 'Long' : 'Short'} Δ · ${verdict}` : 'Not available',
      howCounted: hasComparisonBaseline
        ? accumulateSinceOpen ? 'Sum of capture-to-capture ΔOI × Δ, signed from each interval’s OI/premium class' : 'ΔOI × Δ · buyer/seller side inferred from premium change'
        : 'Requires an open or previous-close chain baseline and usable IV',
      highlight: true,
    },
  ]

  return (
    <div className="summary-table">
      <table>
        <thead>
          <tr>
            <th>Reading</th>
            <th>Δ · Cr</th>
            <th>What the sign says</th>
            <th>How it is counted</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} className={r.highlight ? 'highlight-row' : ''}>
              <td className="row-label">{r.label}</td>
              <td className={`row-value ${r.value === null ? '' : r.sign}`}>
                {r.value === null ? '—' : <>{r.value >= 0 ? '+' : ''}{formatCr(r.value)} Cr</>}
              </td>
              <td className={r.highlight ? verdict : ''}>{r.whatSign}</td>
              <td className="row-desc">{r.howCounted}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {/* Split bar */}
      {hasComparisonBaseline && initiatedTotal > 0 ? <div className="split-row">
        <span className="split-short">
          ▼ {formatCr(summary.initiatedShortCr)} Cr · {shortPct}%
        </span>
        <div className="split-bar">
          <div
            className="split-bar-short"
            style={{ width: `${shortPct}%` }}
          />
          <div
            className="split-bar-long"
            style={{ width: `${longPct}%` }}
          />
        </div>
        <span className="split-long">
          {formatCr(summary.initiatedLongCr)} Cr · {longPct}% ▲
        </span>
      </div> : null}

      {/* Read */}
      {hasComparisonBaseline ? <div className="read-row">
        {summary.readPct}% of ΔOI could be classified ·{' '}
        {formatShares(summary.classifiedShares)} shares
        {initiatedTotal === 0 && ' · no directional change classified'}
      </div> : <div className="read-row">Read coverage is unavailable until an opening or previous-close baseline is collected.</div>}

      <div className="footnote">
        {hasComparisonBaseline
          ? accumulateSinceOpen
            ? 'STATE: current OI × delta. FLOW: opening-to-current ΔOI × delta, every contract counted as bought. INITIATED sums observed capture-to-capture flow, so later premium moves do not reclassify earlier OI changes. Gaps over 2 minutes are skipped; flat premium changes remain unclassified. This describes positioning and is not a forecast.'
            : 'STATE and FLOW: OI × delta, every contract counted as bought (calls +, puts −). INITIATED: ΔOI × delta signed from the OI class. Flat premium changes remain unclassified; this reading describes positioning and is not a forecast.'
          : 'STATE: current OI × delta, every contract counted as bought (calls +, puts −). Flow and initiated readings require an opening or previous-close comparison.'}
      </div>
    </div>
  )
}
