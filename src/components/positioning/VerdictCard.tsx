import type { DeltaSummary, PositioningSnapshot } from '../../types/options'
import { formatCr } from '../../utils/format'

interface Props {
  verdict: PositioningSnapshot['verdict']
  summary: DeltaSummary
  biggestMove: string
  periodLabel?: string
  /** The latest one-minute comparison, shown alongside the longer selected period. */
  freshFlow?: {
    verdict: PositioningSnapshot['verdict']
    initiatedCr: number
    readPct: number
    spanMinutes: number
  } | null
}

export function VerdictCard({ verdict, summary, biggestMove, periodLabel = 'today since open', freshFlow = null }: Props) {
  const isBullish = verdict === 'bullish'
  const isNeutral = verdict === 'neutral'

  const longPct = Math.round(
    (summary.initiatedLongCr /
      (summary.initiatedLongCr + summary.initiatedShortCr || 1)) *
      100
  )
  const hasInitiatedActivity = summary.initiatedLongCr + summary.initiatedShortCr > 0
  const shortPct = hasInitiatedActivity ? 100 - longPct : 0

  return (
    <div className={`verdict-card ${verdict}`}>
      <div className={`verdict-badge ${verdict}`}>
        <span className="verdict-arrow">
          {isNeutral ? '—' : isBullish ? '▲' : '▼'}
        </span>
        <span className="verdict-label">
          {verdict.charAt(0).toUpperCase() + verdict.slice(1)}
        </span>
        <span className="verdict-sub">{periodLabel}</span>
      </div>

      <div className="verdict-detail">
        <div className="verdict-headline">
          <span className={`delta-value ${isNeutral ? '' : isBullish ? 'positive' : 'negative'}`}>
            {isBullish ? '+' : ''}{formatCr(summary.initiatedCr)} Cr
          </span>{' '}
          {periodLabel}
        </div>
        <div className="verdict-line">
          <strong>{!hasInitiatedActivity ? 'No classifiable change' : isNeutral ? `${longPct}% long / ${shortPct}% short` : `${isBullish ? longPct : shortPct}%`}</strong>{' '}
          {hasInitiatedActivity && (isNeutral ? 'of classified initiated delta is near balanced.' : <>of classified initiated delta for {periodLabel} leans <strong>{verdict}</strong>.</>)}
        </div>
        <div className="verdict-line">
          Biggest move: {biggestMove}
        </div>
        {freshFlow && <div className={`fresh-flow-read ${freshFlow.verdict}`}>
          <span>Fresh flow · {freshFlow.spanMinutes === 1 ? '1 min' : `${freshFlow.spanMinutes} min`}</span>
          <strong>{freshFlow.verdict === 'bullish' ? '▲ Long' : freshFlow.verdict === 'bearish' ? '▼ Short' : '— Balanced'} · {freshFlow.initiatedCr >= 0 ? '+' : ''}{formatCr(freshFlow.initiatedCr)} Cr</strong>
          <small>{freshFlow.readPct}% classified</small>
        </div>}
        <div className="verdict-disclaimer">
          Session flow and fresh flow can disagree: the session total is cumulative, while fresh flow only measures the latest observed interval. Both describe positioning from OI and premium changes; neither is a forecast or advice.
        </div>
      </div>
    </div>
  )
}
