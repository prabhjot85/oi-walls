import { useCallback, useEffect, useMemo, useState } from 'react'
import { PositioningTab } from './components/positioning/PositioningTab'
import { IronFlyTab } from './components/ironfly/IronFlyTab'
import { FlowSurgePanel } from './components/positioning/FlowSurgePanel'
import type { AppNotification, NewAppNotification } from './types/notification'
import type { InstrumentSymbol } from './types/market'
import { playAlertSound } from './utils/alertSound'
import './index.css'

export default function App() {
  const [page, setPage] = useState<'positioning' | 'ironfly' | 'flowsurge'>('positioning')
  const [notifications, setNotifications] = useState<AppNotification[]>([])
  const [notificationHistory, setNotificationHistory] = useState<AppNotification[]>([])
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [positioningFocusRequest, setPositioningFocusRequest] = useState<{ symbol: InstrumentSymbol; requestId: number } | null>(null)
  const loadNotifications = useCallback(async () => {
    try {
      const response = await fetch('/api/notifications')
      if (response.ok) setNotifications(((await response.json()) as { notifications: AppNotification[] }).notifications)
    } catch { /* Keep the current inbox visible if the API is briefly unavailable. */ }
  }, [])
  useEffect(() => { void loadNotifications() }, [loadNotifications])
  const addNotification = useCallback(async (notification: NewAppNotification) => {
    try {
      const response = await fetch('/api/notifications', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(notification),
      })
      if (response.ok) {
        const result = (await response.json()) as { created: boolean; notifications: AppNotification[] }
        setNotifications(result.notifications)
        if (result.created) playAlertSound()
      }
    } catch { /* The dashboard's live signal remains visible even if persistence is down. */ }
  }, [])
  const dismissNotification = useCallback(async (key: string) => {
    try {
      const response = await fetch(`/api/notifications/${encodeURIComponent(key)}`, { method: 'DELETE' })
      if (response.ok) setNotifications(((await response.json()) as { notifications: AppNotification[] }).notifications)
    } catch { /* Leave the item visible so dismissing never silently loses state. */ }
  }, [])
  const loadNotificationHistory = useCallback(async () => {
    try {
      const response = await fetch('/api/notifications?includeDismissed=true')
      if (response.ok) setNotificationHistory(((await response.json()) as { notifications: AppNotification[] }).notifications)
    } catch { /* Keep previously loaded notification history visible. */ }
  }, [])
  const positioningPendingCount = useMemo(() => notifications.filter(({ tab }) => tab === 'positioning').length, [notifications])
  const ironFlyPendingCount = useMemo(() => notifications.filter(({ tab }) => tab === 'ironfly').length, [notifications])
  const flowSurgePendingCount = useMemo(() => notifications.filter(({ tab }) => tab === 'flowsurge').length, [notifications])
  const openInstrument = useCallback((instrument: InstrumentSymbol) => {
    setPage('positioning')
    setPositioningFocusRequest({ symbol: instrument, requestId: Date.now() })
  }, [])
  return (
    <>
      <nav className="app-page-nav" aria-label="Dashboard pages">
        <button className={page === 'positioning' ? 'active' : ''} aria-label={positioningPendingCount ? `Positioning, ${positioningPendingCount} unread notification${positioningPendingCount === 1 ? '' : 's'}` : 'Positioning'} onClick={() => setPage('positioning')}>
          Positioning{positioningPendingCount > 0 && <span className="nav-pending-indicator"><span aria-hidden="true">🔔</span><b>{positioningPendingCount}</b></span>}
        </button>
        <button className={page === 'flowsurge' ? 'active' : ''} aria-label={flowSurgePendingCount ? `Flow Surge, ${flowSurgePendingCount} unread notification${flowSurgePendingCount === 1 ? '' : 's'}` : 'Flow Surge'} onClick={() => setPage('flowsurge')}>
          Flow Surge{flowSurgePendingCount > 0 && <span className="nav-pending-indicator"><span aria-hidden="true">🔔</span><b>{flowSurgePendingCount}</b></span>}
        </button>
        <button className={page === 'ironfly' ? 'active' : ''} aria-label={ironFlyPendingCount ? `Iron Fly, ${ironFlyPendingCount} pending action${ironFlyPendingCount === 1 ? '' : 's'}` : 'Iron Fly'} onClick={() => setPage('ironfly')}>
          Iron Fly{ironFlyPendingCount > 0 && <span className="nav-pending-indicator" title={`${ironFlyPendingCount} pending Iron Fly action${ironFlyPendingCount === 1 ? '' : 's'}`}><span aria-hidden="true">🔔</span><b>{ironFlyPendingCount}</b></span>}
        </button>
        <div className="app-notification-wrap">
          <button className="app-notification-button" aria-label={`Notifications${notifications.length ? `, ${notifications.length} unread` : ''}`} aria-expanded={notificationsOpen} onClick={() => setNotificationsOpen((open) => !open)}>
            🔔{notifications.length > 0 && <span className="app-notification-count">{notifications.length}</span>}
          </button>
          {notificationsOpen && <section className="app-notification-panel" aria-label={historyOpen ? 'Dismissed notification history' : 'Unread notifications'}>
            <header><strong>{historyOpen ? 'Dismissed history' : 'Unread notifications'}</strong><div><button onClick={() => { const next = !historyOpen; setHistoryOpen(next); if (next) void loadNotificationHistory() }}>{historyOpen ? 'Unread' : 'History'}</button><button aria-label="Close notifications" onClick={() => setNotificationsOpen(false)}>×</button></div></header>
            {(historyOpen ? notificationHistory : notifications).length ? (historyOpen ? notificationHistory : notifications).map((item) => <article key={item.key}>
              <button className="app-notification-link" onClick={() => { if (item.instrument) openInstrument(item.instrument); else setPage(item.tab); setNotificationsOpen(false) }}><small>{item.instrument ? item.instrument : item.tab === 'ironfly' ? 'IRON FLY' : item.tab === 'flowsurge' ? 'FLOW SURGE' : 'POSITIONING'}</small><strong>{item.title}</strong><span>{item.body}</span></button>
              {item.dismissedAt ? <time className="app-notification-dismissed">Dismissed {new Date(item.dismissedAt).toLocaleString()}</time> : <button className="app-notification-dismiss" aria-label={`Dismiss ${item.title}`} onClick={() => void dismissNotification(item.key)}>Dismiss</button>}
            </article>) : <p>{historyOpen ? 'No dismissed notifications.' : 'No unread notifications.'}</p>}
          </section>}
        </div>
      </nav>
      <div className="positioning-tab" style={{ display: page === 'positioning' ? 'block' : 'none' }}><PositioningTab onNotification={addNotification} focusRequest={positioningFocusRequest} /></div>
      <div style={{ display: page === 'ironfly' ? 'block' : 'none' }}><IronFlyTab onNotification={addNotification} /></div>
      <div className="flow-surge-page" style={{ display: page === 'flowsurge' ? 'block' : 'none' }}><FlowSurgePanel onNotification={addNotification} onSelectInstrument={openInstrument} /></div>
    </>
  )
}
