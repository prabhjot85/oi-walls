import type {
  RawOptionLeg,
  ClassifiedLeg,
  OIClass,
  StrikeRow,
  DeltaSummary,
  QuadrantData,
  PositioningSnapshot,
} from '../types/options'

// ─── Classify a single leg ────────────────────────────────────────────────────

export function classifyLeg(leg: RawOptionLeg): ClassifiedLeg {
  const validOi = Number.isFinite(leg.oi) && Number.isFinite(leg.prevOi)
  const validPrices = Number.isFinite(leg.ltp) && Number.isFinite(leg.prevLtp)
  const validDelta = Number.isFinite(leg.delta) && Math.abs(leg.delta) <= 1.05
  const deltaOi = validOi ? leg.oi - leg.prevOi : 0
  const rawDeltaPremium = validPrices ? leg.ltp - leg.prevLtp : 0
  const deltaPremium = Math.abs(rawDeltaPremium) < 1e-6 ? 0 : rawDeltaPremium

  let oiClass: OIClass = 'no_change'
  if (deltaOi === 0) {
    oiClass = 'no_change'
  } else if (
    leg.comparisonAvailable === false
    || leg.comparisonAvailable === undefined
    || !validPrices
    || !validDelta
    || deltaPremium === 0
  ) {
    // No comparison baseline, invalid Greeks, or no spot-adjusted premium movement
    // means buyer/seller intent cannot be inferred. Keep OI change in Flow,
    // but exclude it from Initiated.
    oiClass = 'unclassified'
  } else if (deltaOi > 0 && deltaPremium >= 0) {
    oiClass = 'long_buildup'
  } else if (deltaOi > 0 && deltaPremium < 0) {
    oiClass = 'short_buildup'
  } else if (deltaOi < 0 && deltaPremium >= 0) {
    oiClass = 'short_cover'
  } else {
    oiClass = 'long_unwind'
  }

  /**
   * Initiated sign — who was behind the change?
   *
   * For calls:
   *   long_buildup  → buyers opened longs  → +1 (long delta)
   *   short_buildup → sellers opened shorts → −1 (short delta for calls is also bearish)
   *   short_cover   → sellers closed shorts → +1
   *   long_unwind   → buyers closed longs   → −1
   *
   * For puts (sign flips because put delta is negative):
   *   long_buildup  → put buyers opened → delta is −ve → −1
   *   short_buildup → put sellers opened → their position is long delta → +1
   *   short_cover   → put sellers closed → −1
   *   long_unwind   → put buyers closed → +1
   */
  let initiatedSign: 1 | -1 = 1

  if (leg.optionType === 'CE') {
    initiatedSign =
      oiClass === 'long_buildup' || oiClass === 'short_cover' ? 1 : -1
  } else {
    // PE: put seller = long delta
    initiatedSign =
      oiClass === 'short_buildup' || oiClass === 'long_unwind' ? 1 : -1
  }

  if (oiClass === 'no_change') {
    initiatedSign = 1 // doesn't matter, won't contribute
  }

  return { ...leg, deltaOi, deltaPremium, oiClass, initiatedSign }
}

// ─── Compute Cr values for a leg ─────────────────────────────────────────────

const CR = 1e7 // 1 crore

function isValidDeltaAndSpot(delta: number, spot: number): boolean {
  return Number.isFinite(delta) && Math.abs(delta) <= 1.05 && Number.isFinite(spot) && spot > 0
}

function stateCr(leg: RawOptionLeg, spot: number): number {
  if (!Number.isFinite(leg.oi) || leg.oi <= 0 || !isValidDeltaAndSpot(leg.delta, spot)) return 0
  return (leg.oi * Math.abs(leg.delta) * spot) / CR
}

function flowCr(leg: ClassifiedLeg, spot: number): number {
  if (!Number.isFinite(leg.deltaOi) || leg.deltaOi === 0 || !isValidDeltaAndSpot(leg.delta, spot)) return 0
  return (Math.abs(leg.deltaOi) * Math.abs(leg.delta) * spot) / CR
}

function initiatedCr(leg: ClassifiedLeg, spot: number): number {
  // flow magnitude × initiated sign
  if (leg.oiClass === 'no_change' || leg.oiClass === 'unclassified') return 0
  return leg.initiatedSign * flowCr(leg, spot)
}

// ─── Build strike rows ────────────────────────────────────────────────────────

export function buildStrikeRows(
  legs: ClassifiedLeg[],
  spot: number
): StrikeRow[] {
  const strikeMap = new Map<number, StrikeRow>()

  for (const leg of legs) {
    if (!strikeMap.has(leg.strike)) {
      strikeMap.set(leg.strike, {
        strike: leg.strike,
        call: null,
        put: null,
        initiatedDeltaCr: 0,
        stateDeltaCr: 0,
        flowDeltaCr: 0,
      })
    }
    const row = strikeMap.get(leg.strike)!
    if (leg.optionType === 'CE') {
      row.call = leg
    } else {
      row.put = leg
    }
  }

  // Compute net Cr per strike
  for (const row of strikeMap.values()) {
    let stateNet = 0
    let flowNet = 0
    let initiatedNet = 0

    if (row.call) {
      stateNet += stateCr(row.call, spot)
      flowNet += flowCr(row.call, spot)
      initiatedNet += initiatedCr(row.call, spot)
    }
    if (row.put) {
      // Puts carry negative delta in State/Flow (counted as bought)
      stateNet -= stateCr(row.put, spot)
      flowNet -= flowCr(row.put, spot)
      initiatedNet += initiatedCr(row.put, spot)
    }

    row.stateDeltaCr = stateNet
    row.flowDeltaCr = flowNet
    row.initiatedDeltaCr = initiatedNet
  }

  return Array.from(strikeMap.values()).sort((a, b) => a.strike - b.strike)
}

// ─── Aggregate summary ────────────────────────────────────────────────────────

export function computeSummary(
  legs: ClassifiedLeg[],
  spot: number
): DeltaSummary {
  let stateCrTotal = 0
  let flowCrTotal = 0
  let initiatedCrTotal = 0
  let initiatedLong = 0
  let initiatedShort = 0
  let classifiedShares = 0
  let totalDeltaOiShares = 0

  for (const leg of legs) {
    const absDeltaOi = Number.isFinite(leg.deltaOi) ? Math.abs(leg.deltaOi) : 0
    const sc = stateCr(leg, spot)
    const fc = flowCr(leg, spot)

    if (leg.optionType === 'CE') {
      stateCrTotal += sc
      flowCrTotal += fc
    } else {
      stateCrTotal -= sc
      flowCrTotal -= fc
    }

    const ic = initiatedCr(leg, spot)
    initiatedCrTotal += ic
    if (ic >= 0) initiatedLong += ic
    else initiatedShort += Math.abs(ic)

    totalDeltaOiShares += absDeltaOi
    if (leg.oiClass !== 'no_change' && leg.oiClass !== 'unclassified') classifiedShares += absDeltaOi
  }

  const readPct =
    totalDeltaOiShares > 0
      ? Math.round((classifiedShares / totalDeltaOiShares) * 100)
      : 0

  return {
    stateCr: stateCrTotal,
    flowCr: flowCrTotal,
    initiatedCr: initiatedCrTotal,
    initiatedLongCr: initiatedLong,
    initiatedShortCr: initiatedShort,
    readPct,
    classifiedShares,
    totalDeltaOiShares,
  }
}

// ─── Build quadrant data ──────────────────────────────────────────────────────

type DirectionalOIClass = Exclude<OIClass, 'no_change' | 'unclassified'>

const QUADRANT_META: Record<
  DirectionalOIClass,
  {
    label: string
    oiAdded: boolean
    premiumRose: boolean
    callSign: 'long' | 'short'
    putSign: 'long' | 'short'
  }
> = {
  long_buildup: {
    label: 'Long buildup',
    oiAdded: true,
    premiumRose: true,
    callSign: 'long',
    putSign: 'short',
  },
  short_buildup: {
    label: 'Short buildup',
    oiAdded: true,
    premiumRose: false,
    callSign: 'short',
    putSign: 'long',
  },
  short_cover: {
    label: 'Short cover',
    oiAdded: false,
    premiumRose: true,
    callSign: 'long',
    putSign: 'short',
  },
  long_unwind: {
    label: 'Long unwind',
    oiAdded: false,
    premiumRose: false,
    callSign: 'short',
    putSign: 'long',
  },
}

export function buildQuadrants(
  legs: ClassifiedLeg[],
  spot: number
): QuadrantData[] {
  const map = new Map<DirectionalOIClass, { callCr: number; putCr: number }>()
  const classes: DirectionalOIClass[] = [
    'long_buildup',
    'short_buildup',
    'short_cover',
    'long_unwind',
  ]
  for (const c of classes) map.set(c, { callCr: 0, putCr: 0 })

  for (const leg of legs) {
    if (leg.oiClass === 'no_change' || leg.oiClass === 'unclassified') continue
    const bucket = map.get(leg.oiClass)!
    const ic = Math.abs(initiatedCr(leg, spot))
    if (leg.optionType === 'CE') bucket.callCr += ic
    else bucket.putCr += ic
  }

  return classes.map((c) => {
    const meta = QUADRANT_META[c]
    const { callCr, putCr } = map.get(c)!
    return {
      class: c,
      label: meta.label,
      oiAdded: meta.oiAdded,
      premiumRose: meta.premiumRose,
      callSign: meta.callSign,
      putSign: meta.putSign,
      callInitiatedCr: callCr,
      putInitiatedCr: putCr,
      totalInitiatedCr: callCr + putCr,
    }
  })
}

// ─── Main entry: build full snapshot ─────────────────────────────────────────

export function buildPositioningSnapshot(
  rawLegs: RawOptionLeg[],
  spot: number
): PositioningSnapshot {
  const classified = rawLegs.map(classifyLeg)
  const strikes = buildStrikeRows(classified, spot)
  const summary = computeSummary(classified, spot)
  const quadrants = buildQuadrants(classified, spot)

  const verdict: PositioningSnapshot['verdict'] =
    Math.abs(summary.initiatedCr) < 100
      ? 'neutral'
      : summary.initiatedCr > 0
        ? 'bullish'
        : 'bearish'

  return {
    spot,
    timestamp: new Date(),
    strikes,
    summary,
    quadrants,
    verdict,
  }
}
