import { useMemo } from 'react'
import { buildPositioningSnapshot } from '../../engine/classify'
import { buildPremiumBasedPositioningSnapshot, subtractSinceOpenFlows, withSinceOpenFlow } from '../../engine/sinceOpenFlow'
import type { SinceOpenFlowSnapshot } from '../../engine/sinceOpenFlow'
import type { RecordedQuoteSnapshot } from '../../store/positioningStore'

export type PositioningComparisonWindow = 'open' | 'previous_close' | 'last_1m' | 'last_5m' | 'last_15m' | 'last_30m'

interface TimeframeOverviewProps {
  snapshots: RecordedQuoteSnapshot[]
  previousCloseSnapshot: RecordedQuoteSnapshot | null
  openingBaselineLabel: string | null
  sinceOpenFlows: Array<SinceOpenFlowSnapshot | null>
  activeIndex: number
  selectedWindow: PositioningComparisonWindow
  onSelectWindow: (window: PositioningComparisonWindow) => void
}

const WINDOWS: { key: PositioningComparisonWindow; label: string; minutes?: number }[] = [
  { key: 'open', label: 'Since open' },
  { key: 'previous_close', label: 'Previous close' },
  { key: 'last_1m', label: 'Last 1 min', minutes: 1 },
  { key: 'last_5m', label: 'Last 5 min', minutes: 5 },
  { key: 'last_15m', label: 'Last 15 min', minutes: 15 },
  { key: 'last_30m', label: 'Last 30 min', minutes: 30 },
]

function isOpeningCapture(at: string): boolean {
  const time = new Date(at).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  return time >= '09:15' && time <= '09:20'
}

function getBaselineIndex(snapshots: RecordedQuoteSnapshot[], endpoint: number, minutes: number): number {
  const target = Date.parse(snapshots[endpoint].at) - minutes * 60_000
  let low = 0
  let high = endpoint
  let found = -1
  while (low <= high) {
    const middle = (low + high) >>> 1
    if (Date.parse(snapshots[middle].at) <= target) {
      found = middle
      low = middle + 1
    } else high = middle - 1
  }
  return found >= 0 && target - Date.parse(snapshots[found].at) <= 2 * 60_000 ? found : -1
}

export function TimeframeOverview({ snapshots, previousCloseSnapshot, openingBaselineLabel, sinceOpenFlows, activeIndex, selectedWindow, onSelectWindow }: TimeframeOverviewProps) {
  const openingIndex = useMemo(() => {
    const actualOpeningIndex = snapshots.findIndex(({ at }) => isOpeningCapture(at))
    return actualOpeningIndex >= 0 ? actualOpeningIndex : snapshots.length > 0 ? 0 : -1
  }, [snapshots])

  const readings = useMemo(() => {
    const current = snapshots[activeIndex]
    if (!current) return []
    return WINDOWS.map((window) => {
      let legs = current.legs
      let matched = current.legs.length
      let baselineIndex = -1

      if (window.key === 'previous_close') {
        if (!previousCloseSnapshot || (current.expiry && previousCloseSnapshot.expiry && current.expiry !== previousCloseSnapshot.expiry))
          return { ...window, verdict: null, initiatedCr: null, readPct: 0, matched: 0, total: current.legs.length }
        const oldLegs = new Map(previousCloseSnapshot.legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
        matched = 0
        legs = current.legs.map((leg) => {
          const old = oldLegs.get(`${leg.strike}:${leg.optionType}`)
          if (!old) return { ...leg, comparisonAvailable: false }
          matched += 1
          return { ...leg, prevOi: old.oi, prevLtp: old.ltp, comparisonAvailable: true }
        })
        if (!matched) return { ...window, verdict: null, initiatedCr: null, readPct: 0, matched, total: current.legs.length }
      } else {
        baselineIndex = window.key === 'open'
          ? openingIndex >= 0 && current.at >= snapshots[openingIndex].at ? openingIndex : -1
          : getBaselineIndex(snapshots, activeIndex, window.minutes!)
        if (baselineIndex < 0) {
          return { ...window, verdict: null, initiatedCr: null, readPct: 0, matched: 0, total: current.legs.length }
        }
        const oldLegs = new Map(snapshots[baselineIndex].legs.map((leg) => [`${leg.strike}:${leg.optionType}`, leg]))
        matched = 0
        legs = current.legs.map((leg) => {
          const old = oldLegs.get(`${leg.strike}:${leg.optionType}`)
          if (!old) return { ...leg, comparisonAvailable: false }
          matched += 1
          return { ...leg, prevOi: old.oi, prevLtp: old.ltp, comparisonAvailable: true }
        })
        if (matched === 0) {
          return { ...window, verdict: null, initiatedCr: null, readPct: 0, matched, total: current.legs.length }
        }
      }

      const comparisonBaseline = window.key === 'previous_close' ? previousCloseSnapshot : snapshots[baselineIndex]
      const baseSnapshot = comparisonBaseline
        ? buildPremiumBasedPositioningSnapshot(current, comparisonBaseline)
        : buildPositioningSnapshot(legs, current.spot)
      let snapshot = baseSnapshot
      if (window.key === 'open' && sinceOpenFlows[activeIndex]) {
        snapshot = withSinceOpenFlow(baseSnapshot, sinceOpenFlows[activeIndex]!)
      } else if (window.minutes && sinceOpenFlows[baselineIndex!] && sinceOpenFlows[activeIndex]) {
        snapshot = withSinceOpenFlow(baseSnapshot, subtractSinceOpenFlows(sinceOpenFlows[activeIndex]!, sinceOpenFlows[baselineIndex!]!))
      }
      return {
        ...window,
        verdict: snapshot.verdict,
        initiatedCr: snapshot.summary.initiatedCr,
        readPct: snapshot.summary.readPct,
        matched,
        total: current.legs.length,
      }
    })
  }, [snapshots, previousCloseSnapshot, activeIndex, openingIndex, sinceOpenFlows])

  const displayWindows = WINDOWS.map((window) => window.key === 'open' && openingBaselineLabel?.includes('opening data missed')
    ? { ...window, label: 'Since first capture' }
    : window)

  if (snapshots.length < 2 || readings.length === 0) return null

  return (
    <section className="timeframe-overview" aria-label="Positioning across comparison timeframes">
      <div className="timeframe-overview-heading">
        <div>
          <h3>Positioning across timeframes</h3>
          <p>All initiated-delta comparisons use OI plus premium changes; rolling windows sum classified capture intervals</p>
        </div>
        <span>Initiated delta · ₹ Cr</span>
      </div>
      <div className="timeframe-cards">
        {readings.map((reading) => {
          const displayWindow = displayWindows.find(({ key }) => key === reading.key)!
          return <button
          key={reading.key}
          type="button"
          className={`timeframe-card ${reading.verdict ?? 'unavailable'} ${selectedWindow === reading.key ? 'selected' : ''}`}
          onClick={() => onSelectWindow(reading.key)}
          aria-pressed={selectedWindow === reading.key}
          title={reading.verdict ? `Show ${displayWindow.label.toLowerCase()} comparison in the dashboard below` : `No valid ${displayWindow.label.toLowerCase()} baseline for this session`}
        >
          <span className="timeframe-card-label">{displayWindow.label}</span>
          <strong className="timeframe-card-verdict">{reading.verdict ?? 'No reading'}</strong>
          <span className="timeframe-card-value">{reading.initiatedCr === null ? '—' : `${reading.initiatedCr > 0 ? '+' : ''}${reading.initiatedCr.toLocaleString('en-IN', { maximumFractionDigits: 0 })} Cr`}</span>
          <span className="timeframe-card-detail">{reading.verdict ? `${reading.readPct}% classified · ${reading.matched}/${reading.total} legs` : reading.key === 'open' ? 'No 09:15–09:20 capture' : 'Baseline unavailable'}</span>
        </button>
        })}
      </div>
    </section>
  )
}
