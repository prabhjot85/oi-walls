import type { InstrumentSymbol } from '../../types/market'
import { INSTRUMENT_LABELS } from '../../types/market'
import { DELTA_ROC_MIN_RATE_BY_INSTRUMENT } from '../../engine/deltaRocSurge'

interface Props {
  instrument: InstrumentSymbol
  showFlowSurges: boolean
  showDeltaRocSurges: boolean
  onShowFlowSurgesChange: (show: boolean) => void
  onShowDeltaRocSurgesChange: (show: boolean) => void
}

export function SurgeOverlayControls({ instrument, showFlowSurges, showDeltaRocSurges, onShowFlowSurgesChange, onShowDeltaRocSurgesChange }: Props) {
  const threshold = DELTA_ROC_MIN_RATE_BY_INSTRUMENT[instrument] ?? 900
  const activeCount = Number(showFlowSurges) + Number(showDeltaRocSurges)
  return <details className="surge-overlay-menu">
    <summary>Surge overlays <span>{activeCount}/2 on</span></summary>
    <div className="surge-overlay-options" role="group" aria-label="Chart surge overlays">
      <label title="5- and 15-minute initiated-flow burst confirmations">
        <input type="checkbox" checked={showFlowSurges} onChange={(event) => onShowFlowSurgesChange(event.target.checked)} /> Confirmed flow surges
      </label>
      <label title={`20% swing reversal plus at least ₹${threshold} Cr/min over 2 minutes for ${INSTRUMENT_LABELS[instrument]}`}>
        <input type="checkbox" checked={showDeltaRocSurges} onChange={(event) => onShowDeltaRocSurgesChange(event.target.checked)} /> Delta ROC reversal surges
      </label>
      <small>{INSTRUMENT_LABELS[instrument]} ROC floor · ₹{threshold} Cr/min</small>
    </div>
  </details>
}
