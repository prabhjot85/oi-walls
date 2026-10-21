export type PaperSide = 'SELL_CALL' | 'SELL_PUT'
export type PaperThesis = 'bullish' | 'bearish' | 'range_bound'
export interface PaperTrade {
  id: number
  createdAt: string
  thesis: PaperThesis
  side: PaperSide
  strike: number
  expiry: string
  entryPremium: number
  quantity: number
  exitPremium: number | null
  notes: string
  closedAt: string | null
  spotAtEntry: number
  initiatedDeltaCr: number
  readCoverage: number
}
