import type { OIClass, OptionType, QuadrantData, StrikeRow } from '../../types/options'
import { formatCr } from '../../utils/format'

interface Props {
  quadrants: QuadrantData[]
  strikes: StrikeRow[]
  spot: number
}

// Maps OIClass to a grid position: [row, col] (1-indexed CSS grid)
const GRID_POS: Record<string, [number, number]> = {
  short_buildup: [1, 1], // top-left:  OI added ↑, premium fell
  long_buildup: [1, 2],  // top-right: OI added ↑, premium rose
  long_unwind: [2, 1],   // bot-left:  OI cut ↓,  premium fell
  short_cover: [2, 2],   // bot-right: OI cut ↓,  premium rose
}

const CLASS_COLORS: Record<string, { bg: string; accent: string }> = {
  long_buildup: { bg: '#0d1f2d', accent: '#3b82f6' },
  short_buildup: { bg: '#1f0d0d', accent: '#f97316' },
  short_cover: { bg: '#0d1a1f', accent: '#3b82f6' },
  long_unwind: { bg: '#1a1a0d', accent: '#f97316' },
}

interface BubbleProps {
  label: string
  valueCr: number
  sign: 'long' | 'short'
  type: 'call' | 'put'
  maxCr: number
  oiClass: OIClass
  optionType: OptionType
  strikes: StrikeRow[]
  spot: number
  totalCr: number
}

function formatBubbleCr(value: number): string {
  return Math.abs(value) < 1000 ? value.toFixed(2) : formatCr(value)
}

function positionLabel(oiClass: OIClass, type: 'call' | 'put'): string {
  const position = type === 'call' ? 'call' : 'put'
  switch (oiClass) {
    case 'long_buildup': return `Long ${position}s`
    case 'short_buildup': return `Short ${position}s`
    case 'short_cover': return `Short ${position}s closed`
    case 'long_unwind': return `Long ${position}s closed`
    default: return position
  }
}

function Bubble({ label, valueCr, sign, type, maxCr, oiClass, optionType, strikes, spot, totalCr }: BubbleProps) {
  const sharePct = totalCr > 0 ? Math.round(valueCr / totalCr * 100) : 0
  const topStrikes = strikes.flatMap((row) => {
    const leg = optionType === 'CE' ? row.call : row.put
    if (!leg || leg.oiClass !== oiClass) return []
    const contributionCr = (Math.abs(leg.deltaOi) * Math.abs(leg.delta) * spot) / 1e7
    return [{ strike: row.strike, contributionCr }]
  }).sort((a, b) => b.contributionCr - a.contributionCr).slice(0, 3)

  const details = (
    <span className="bubble-tooltip" role="tooltip">
      <strong>{sharePct}% of classified delta · top {topStrikes.length} {label.toLowerCase()} strikes</strong>
      {topStrikes.length ? topStrikes.map(({ strike, contributionCr }) => (
        <span className="bubble-tooltip-row" key={strike}>
          <span>{strike.toLocaleString('en-IN')} {optionType}</span>
          <b>{formatBubbleCr(contributionCr)} Cr</b>
        </span>
      )) : <span className="bubble-tooltip-empty">No strikes in this category</span>}
    </span>
  )

  if (valueCr <= 0) return (
    <div className="bubble-wrap">
      <span className="bubble-type-label" style={{ color: type === 'call' ? '#22d3ee' : '#f87171' }}>{label}</span>
      <span className="bubble-interaction" tabIndex={0} aria-label={`${label}: no classified change`}>
        <span className="bubble-dot" />
        {details}
      </span>
      <div className="bubble-empty">No classified change</div>
    </div>
  )

  const pct = Math.sqrt(valueCr / Math.max(maxCr, 1))
  const size = Math.max(14, Math.min(120, pct * 120))
  const isLong = sign === 'long'
  const directionLabel = positionLabel(oiClass, type)

  return (
    <div className="bubble-wrap">
      <span
        className="bubble-type-label"
        style={{ color: type === 'call' ? '#22d3ee' : '#f87171' }}
      >
        {label}
      </span>
      <span className="bubble-interaction" tabIndex={0} aria-label={`${label}, ${formatBubbleCr(valueCr)} crore. Hover for top strikes.`}>
        <span
          className="bubble"
          style={{
            width: size,
            height: size,
            backgroundColor: isLong ? '#3b82f6' : '#f97316',
            opacity: 0.85,
          }}
        />
        {details}
      </span>
      <div className={`bubble-value ${isLong ? 'positive' : 'negative'}`}>
        {isLong ? '+' : ''}{formatBubbleCr(valueCr)} Cr
      </div>
      <div className={`bubble-sign ${isLong ? 'positive' : 'negative'}`}>
        {isLong ? '▲' : '▼'} {directionLabel} · {isLong ? 'bullish' : 'bearish'}
      </div>
    </div>
  )
}

export function QuadrantChart({ quadrants, strikes, spot }: Props) {
  const maxCr = Math.max(...quadrants.flatMap((q) => [q.callInitiatedCr, q.putInitiatedCr]))
  const totalCr = quadrants.reduce((sum, q) => sum + q.callInitiatedCr + q.putInitiatedCr, 0)

  return (
    <div className="quadrant-chart">
      {/* Axis labels */}
      <div className="axis-label axis-top">OI added ▲</div>
      <div className="axis-label axis-bottom">OI cut ▼</div>
      <div className="axis-label axis-left">Premium fell</div>
      <div className="axis-label axis-right">Premium rose</div>

      <div className="quadrant-grid">
        {quadrants.map((q) => {
          const [row, col] = GRID_POS[q.class] ?? [1, 1]
          const colors = CLASS_COLORS[q.class]

          return (
            <div
              key={q.class}
              className="quadrant-cell"
              style={{
                gridRow: row,
                gridColumn: col,
                backgroundColor: colors.bg,
                borderColor: colors.accent + '44',
              }}
            >
              <div className="quadrant-header">
                <span
                  className="quadrant-dot"
                  style={{ backgroundColor: colors.accent }}
                />
                <strong style={{ color: colors.accent }}>{q.label}</strong>
                <span className="quadrant-subtitle">
                  {q.oiAdded ? 'OI added, ' : 'OI cut, '}
                  {q.premiumRose ? 'premium rose' : 'premium fell'}
                </span>
              </div>

              <div className="quadrant-bubbles">
                <Bubble
                  label="Calls"
                  valueCr={q.callInitiatedCr}
                  sign={q.callSign}
                  type="call"
                  maxCr={maxCr}
                  oiClass={q.class}
                  optionType="CE"
                  strikes={strikes}
                  spot={spot}
                  totalCr={totalCr}
                />
                <Bubble
                  label="Puts"
                  valueCr={q.putInitiatedCr}
                  sign={q.putSign}
                  type="put"
                  maxCr={maxCr}
                  oiClass={q.class}
                  optionType="PE"
                  strikes={strikes}
                  spot={spot}
                  totalCr={totalCr}
                />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
