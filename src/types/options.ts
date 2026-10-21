// ─── Core option chain types ────────────────────────────────────────────────

export type OptionType = 'CE' | 'PE'

/** Raw option-chain row (quotes + OI history) */
export interface RawOptionLeg {
  strike: number
  optionType: OptionType
  /** Current OI in shares (lot × qty) */
  oi: number
  /** Previous close OI */
  prevOi: number
  /** Last traded price */
  ltp: number
  /** Previous close LTP */
  prevLtp: number
  /** Delta (0–1 for calls, −1–0 for puts) */
  delta: number
  /** Current implied volatility, as percentage points when provided by INDstocks. */
  iv?: number
  /** Current option gamma from the provider. */
  gamma?: number
  /** Current traded volume. */
  volume?: number
  /** Top of book. Quotes may be absent in archived NSE EOD data. */
  bid?: number
  ask?: number
  /** Whether prevOi/prevLtp come from a real comparison point (open or prior close). */
  comparisonAvailable?: boolean
}

// ─── Classification ──────────────────────────────────────────────────────────

/**
 * Four OI × premium combinations:
 *
 *  OI ↑  premium ↑  → Long Buildup   (longs added)        → Long Δ  bullish
 *  OI ↑  premium ↓  → Short Buildup  (shorts added)        → Short Δ bearish (calls) / Long Δ (puts)
 *  OI ↓  premium ↑  → Short Covering (shorts exiting)      → Long Δ  bullish
 *  OI ↓  premium ↓  → Long Unwind    (longs exiting)       → Short Δ bearish
 */
export type OIClass =
  | 'long_buildup'
  | 'short_buildup'
  | 'short_cover'
  | 'long_unwind'
  | 'unclassified'
  | 'no_change'

export interface ClassifiedLeg extends RawOptionLeg {
  deltaOi: number          // ΔOI in shares
  deltaPremium: number     // ΔLTP
  oiClass: OIClass
  /** Initiated delta sign: +1 long, −1 short */
  initiatedSign: 1 | -1
}

// ─── Strike-level aggregation ────────────────────────────────────────────────

export interface StrikeRow {
  strike: number
  call: ClassifiedLeg | null
  put: ClassifiedLeg | null
  /** Net initiated delta (Cr) at this strike */
  initiatedDeltaCr: number
  /** Net state delta (Cr) at this strike */
  stateDeltaCr: number
  /** Net flow delta (Cr) at this strike */
  flowDeltaCr: number
}

// ─── Summary totals ─────────────────────────────────────────────────────────

export interface DeltaSummary {
  /** Sum of OI × delta × spot — every contract as bought */
  stateCr: number
  /** Sum of ΔOI × delta × spot — every change as bought */
  flowCr: number
  /** Sum of ΔOI × delta × spot × initiatedSign */
  initiatedCr: number
  /** Long (positive) portion of initiated */
  initiatedLongCr: number
  /** Short (negative) portion of initiated */
  initiatedShortCr: number
  /** % of ΔOI that could be classified */
  readPct: number
  /** Total ΔOI shares that were classified */
  classifiedShares: number
  /** Total ΔOI shares (abs) */
  totalDeltaOiShares: number
}

// ─── Per-quadrant bubble data ────────────────────────────────────────────────

export interface QuadrantData {
  class: OIClass
  label: string
  /** X-axis: OI added (up) or OI cut (down) */
  oiAdded: boolean
  /** Y-axis: premium rose (right) or fell (left) */
  premiumRose: boolean
  callInitiatedCr: number
  putInitiatedCr: number
  callSign: 'long' | 'short'
  putSign: 'long' | 'short'
  totalInitiatedCr: number
}

// ─── Full positioning snapshot ───────────────────────────────────────────────

export interface PositioningSnapshot {
  spot: number
  timestamp: Date
  strikes: StrikeRow[]
  summary: DeltaSummary
  quadrants: QuadrantData[]
  verdict: 'bullish' | 'bearish' | 'neutral'
}

