export type IronFlySide = 'CE' | 'PE'
export type IronFlyRole = 'short' | 'wing'

export interface IronFlyLeg {
  id: string
  role: IronFlyRole
  optionType: IronFlySide
  strike: number
  entry: number
  entryDelta: number
  active: boolean
  openedAt: string
  exit?: number
}

export interface IronFlyRoll {
  at: string
  side: IronFlySide
  fromStrike: number
  toStrike: number
  closePrice: number
  openPrice: number
}

export interface IronFlyTrade {
  mode: 'paper' | 'tracked'
  lots: number
  expiry: string
  startedAt: string
  spotAtEntry: number
  legs: IronFlyLeg[]
  rolls: IronFlyRoll[]
  closedAt?: string
  finalPnl?: number
}

export interface IronFlySettings {
  triggerDelta: number
  targetDelta: number
  wingDelta: number
  exitDaysBefore: number
  lots: number
  profitTarget: number
  adjustmentMode: 'manual' | 'automatic'
}

export interface IronFlyState {
  settings: IronFlySettings
  trade: IronFlyTrade | null
  history: IronFlyTrade[]
}
