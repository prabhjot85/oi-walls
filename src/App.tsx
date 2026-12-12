import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import type { AppNotification, NewAppNotification } from './types/notification'
import { type InstrumentSymbol } from './types/market'
import { playAlertSound } from './utils/alertSound'
import './index.css'

type DashboardPage = 'positioning' | 'pricedelta' | 'oiwalls' | 'oibuilds' | 'setups' | 'ironfly' | 'pinbreak'
const DASHBOARD_PAGES: DashboardPage[] = ['positioning', 'pricedelta', 'oiwalls', 'oibuilds', 'setups', 'ironfly', 'pinbreak']

function pageFromUrl(): DashboardPage {
  const value = new URLSearchParams(window.location.search).get('tab')
  return DASHBOARD_PAGES.includes(value as DashboardPage) ? value as DashboardPage : 'positioning'
}

const MemoPositioningTab = memo(lazy(async () => ({ default: (await import('./components/positioning/PositioningTab')).PositioningTab })))
const MemoPriceDeltaTab = memo(lazy(async () => ({ default: (await import('./components/positioning/PriceDeltaTab')).PriceDeltaTab })))
const MemoIronFlyTab = memo(lazy(async () => ({ default: (await import('./components/ironfly/IronFlyTab')).IronFlyTab })))
const MemoOneWaySetupsTab = memo(lazy(async () => ({ default: (await import('./components/positioning/OneWaySetupsTab')).OneWaySetupsTab })))
const MemoOIBuildsTab = memo(lazy(async () => ({ default: (await import('./components/positioning/OIBuildsTab')).OIBuildsTab })))
const MemoNearbyOIWallTab = memo(lazy(async () => ({ default: (await import('./components/positioning/PinBreakTab')).NearbyOIWallTab })))
const MemoPinBreakTab = memo(lazy(async () => ({ default: (await import('./components/positioning/PinBreakTab')).PinBreakTab })))

function DashboardLoading() {
  return <div className="dashboard-loading" role="status">Loading dashboard…</div>
}

function isAllowedNotification(item: Pick<AppNotification, 'key' | 'tab' | 'instrument'>): boolean {
  return item.key.startsWith('golden-strike:') && item.key.includes(':oi-change:')
    && item.tab === 'positioning' && (item.instrument === 'NIFTY' || item.instrument === 'SENSEX')
}

export default function App() {
  const [page, setPage] = useState<DashboardPage>(pageFromUrl)
  const [mountedPages, setMountedPages] = useState<Set<DashboardPage>>(() => new Set(['positioning', pageFromUrl()]))
  const [notifications, setNotifications] = useState<AppNotification[]>([])
  const [notificationHistory, setNotificationHistory] = useState<AppNotification[]>([])
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [oiWallFocusRequest, setOiWallFocusRequest] = useState<{ symbol: InstrumentSymbol; requestId: number } | null>(null)
  const loadNotifications = useCallback(async () => {
    try {
      const response = await fetch('/api/notifications')
      if (response.ok) {
        const items = ((await response.json()) as { notifications: AppNotification[] }).notifications.filter(isAllowedNotification)
        setNotifications(items)
      }
    } catch { /* Keep the current inbox visible if the API is briefly unavailable. */ }
  }, [])
  useEffect(() => {
    void loadNotifications()
    const timer = window.setInterval(() => void loadNotifications(), 15_000)
    return () => window.clearInterval(timer)
  }, [loadNotifications])
  const addNotification = useCallback(async (notification: NewAppNotification) => {
    if (!isAllowedNotification(notification)) return
    try {
      const response = await fetch('/api/notifications', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(notification),
      })
      if (response.ok) {
        const result = (await response.json()) as { created: boolean; notifications: AppNotification[] }
        setNotifications(result.notifications.filter(isAllowedNotification))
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
      if (response.ok) setNotificationHistory(((await response.json()) as { notifications: AppNotification[] }).notifications.filter(isAllowedNotification))
    } catch { /* Keep previously loaded notification history visible. */ }
  }, [])
  const positioningPendingCount = useMemo(() => notifications.filter(({ tab }) => tab === 'positioning').length, [notifications])
  const navigateTo = useCallback((nextPage: DashboardPage) => {
    const url = new URL(window.location.href)
    url.searchParams.set('tab', nextPage)
    window.history.pushState(null, '', url)
    setMountedPages((current) => current.has(nextPage) ? current : new Set(current).add(nextPage))
    setPage(nextPage)
  }, [])
  useEffect(() => {
    const onPopState = () => {
      const nextPage = pageFromUrl()
      setMountedPages((current) => current.has(nextPage) ? current : new Set(current).add(nextPage))
      setPage(nextPage)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])
  const openOiWallInstrument = useCallback((instrument: InstrumentSymbol) => {
    navigateTo('oiwalls')
    setOiWallFocusRequest({ symbol: instrument, requestId: Date.now() })
  }, [navigateTo])
  const clearOiWallFocusRequest = useCallback((requestId: number) => {
    setOiWallFocusRequest((current) => current?.requestId === requestId ? null : current)
  }, [])
  return (
    <>
      <nav className="app-page-nav" aria-label="Dashboard pages">
        <button className={page === 'positioning' ? 'active' : ''} aria-label={positioningPendingCount ? `Positioning, ${positioningPendingCount} unread notification${positioningPendingCount === 1 ? '' : 's'}` : 'Positioning'} onClick={() => navigateTo('positioning')}>
          Positioning{positioningPendingCount > 0 && <span className="nav-pending-indicator"><span aria-hidden="true">🔔</span><b>{positioningPendingCount}</b></span>}
        </button>
        <button className={page === 'pricedelta' ? 'active' : ''} onClick={() => navigateTo('pricedelta')}>Price × Delta</button>
        <button className={page === 'oiwalls' ? 'active' : ''} onClick={() => navigateTo('oiwalls')}>OI Walls</button>
        <button className={page === 'oibuilds' ? 'active' : ''} onClick={() => navigateTo('oibuilds')}>OI Builds</button>
        <button className={page === 'setups' ? 'active' : ''} onClick={() => navigateTo('setups')}>Setups</button>
        <button className={page === 'pinbreak' ? 'active' : ''} onClick={() => navigateTo('pinbreak')}>Pin / Break</button>
        <button className={page === 'ironfly' ? 'active' : ''} onClick={() => navigateTo('ironfly')}>Iron Fly</button>
        <div className="app-notification-wrap">
          <button className="app-notification-button" aria-label={`Notifications${notifications.length ? `, ${notifications.length} unread` : ''}`} aria-expanded={notificationsOpen} onClick={() => setNotificationsOpen((open) => !open)}>
            🔔{notifications.length > 0 && <span className="app-notification-count">{notifications.length}</span>}
          </button>
          {notificationsOpen && <section className="app-notification-panel" aria-label={historyOpen ? 'Dismissed notification history' : 'Unread notifications'}>
            <header><strong>{historyOpen ? 'Dismissed history' : 'Unread notifications'}</strong><div><button onClick={() => { const next = !historyOpen; setHistoryOpen(next); if (next) void loadNotificationHistory() }}>{historyOpen ? 'Unread' : 'History'}</button><button aria-label="Close notifications" onClick={() => setNotificationsOpen(false)}>×</button></div></header>
            {(historyOpen ? notificationHistory : notifications).length ? (historyOpen ? notificationHistory : notifications).map((item) => <article key={item.key}>
              <button className="app-notification-link" onClick={() => { openOiWallInstrument(item.instrument!); setNotificationsOpen(false) }}><small>{item.instrument}</small><strong>{item.title}</strong><span>{item.body}</span></button>
              {item.dismissedAt ? <time className="app-notification-dismissed">Dismissed {new Date(item.dismissedAt).toLocaleString()}</time> : <button className="app-notification-dismiss" aria-label={`Dismiss ${item.title}`} onClick={() => void dismissNotification(item.key)}>Dismiss</button>}
            </article>) : <p>{historyOpen ? 'No dismissed notifications.' : 'No unread notifications.'}</p>}
          </section>}
        </div>
      </nav>
      {mountedPages.has('positioning') && <Suspense fallback={<DashboardLoading />}><div className="positioning-tab" style={{ display: page === 'positioning' ? 'block' : 'none' }}><MemoPositioningTab active={page === 'positioning'} /></div></Suspense>}
      {mountedPages.has('pricedelta') && <Suspense fallback={<DashboardLoading />}><MemoPriceDeltaTab active={page === 'pricedelta'} /></Suspense>}
      {mountedPages.has('ironfly') && <Suspense fallback={<DashboardLoading />}><div style={{ display: page === 'ironfly' ? 'block' : 'none' }}><MemoIronFlyTab /></div></Suspense>}
      {mountedPages.has('oiwalls') && <Suspense fallback={<DashboardLoading />}><div className="pinbreak-page-wrap" style={{ display: page === 'oiwalls' ? 'block' : 'none' }}><MemoNearbyOIWallTab active={page === 'oiwalls'} onNotification={addNotification} focusRequest={oiWallFocusRequest} onFocusRequestHandled={clearOiWallFocusRequest} /></div></Suspense>}
      {mountedPages.has('oibuilds') && <Suspense fallback={<DashboardLoading />}><div className="pinbreak-page-wrap" style={{ display: page === 'oibuilds' ? 'block' : 'none' }}><MemoOIBuildsTab active={page === 'oibuilds'} /></div></Suspense>}
      {mountedPages.has('setups') && <Suspense fallback={<DashboardLoading />}><div className="pinbreak-page-wrap" style={{ display: page === 'setups' ? 'block' : 'none' }}><MemoOneWaySetupsTab active={page === 'setups'} onOpenInstrument={openOiWallInstrument} /></div></Suspense>}
      {mountedPages.has('pinbreak') && <Suspense fallback={<DashboardLoading />}><div className="pinbreak-page-wrap" style={{ display: page === 'pinbreak' ? 'block' : 'none' }}><MemoPinBreakTab active={page === 'pinbreak'} /></div></Suspense>}
    </>
  )
}
