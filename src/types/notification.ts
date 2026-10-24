import type { InstrumentSymbol } from './market'

export type DashboardTab = 'positioning' | 'ironfly' | 'flowsurge'

export interface AppNotification {
  key: string
  tab: DashboardTab
  title: string
  body: string
  instrument?: InstrumentSymbol
  createdAt: string
  dismissedAt?: string
}

export type NewAppNotification = Omit<AppNotification, 'createdAt'>
