export interface GammaWallCandidate {
  strike: number
  netCr: number
  hasGamma: boolean
}

export function selectGammaWallStrikes(rows: GammaWallCandidate[]): { callWall: number | null; putWall: number | null } {
  const gammaRows = rows.filter((row) => row.hasGamma)
  const callCandidate = gammaRows.filter((row) => row.netCr > 0).sort((a, b) => b.netCr - a.netCr)[0]
  const putCandidate = gammaRows.filter((row) => row.netCr < 0).sort((a, b) => a.netCr - b.netCr)[0]
  return { callWall: callCandidate?.strike ?? null, putWall: putCandidate?.strike ?? null }
}
