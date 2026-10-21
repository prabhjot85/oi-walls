import { useState, useEffect, useMemo, useRef, type FormEvent } from 'react'
import { usePositioningStore } from '../../store/positioningStore'
import { VerdictCard } from './VerdictCard'
import { SummaryTable } from './SummaryTable'
import { QuadrantChart } from './QuadrantChart'
import { DeltaByStrike } from './DeltaByStrike'
import { StrikeTable } from './StrikeTable'
import { VolatilityContext } from './VolatilityContext'
import { OIOverview } from './OIOverview'
import { PaperJournal } from './PaperJournal'
import { ConfirmationPanel } from './ConfirmationPanel'
import { PositioningTimeline } from './PositioningTimeline'
import { TimeframeOverview, type PositioningComparisonWindow } from './TimeframeOverview'
import { SignalResearchPanel } from './SignalResearchPanel'
import { CollapsiblePanel } from './CollapsiblePanel'
import { OI_CLASS_LABEL } from '../../utils/oiClass'
import { formatCr } from '../../utils/format'
import { buildPositioningSnapshot } from '../../engine/classify'
import { getMockOptionChainAt, MOCK_SPOT } from '../../api/mock'
import { parseNseEodCsvFiles } from '../../api/nseCsv'

function indiaTime(at: string): string {
  return new Date(at).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

function getOpeningSnapshot<T extends { at: string }>(snapshots: T[]): T | null {
  return snapshots.find(({ at }) => {
    const time = indiaTime(at)
    return time >= '09:15' && time <= '09:20'
  }) ?? null
}

function getRollingBaseline<T extends { at: string }>(snapshots: T[], selected: T | null, minutes: number): T | null {
  if (!selected) return null
  const targetAt = Date.parse(selected.at) - minutes * 60_000
  const candidate = snapshots.reduce<T | null>((closest, frame) => {
    if (Date.parse(frame.at) > targetAt) return closest
    if (!closest || Date.parse(frame.at) > Date.parse(closest.at)) return frame
    return closest
  }, null)
  // A stale point should not be presented as a precise short-window comparison.
  return candidate && targetAt - Date.parse(candidate.at) <= 2 * 60_000 ? candidate : null
}

function indiaDate(at: string): string {
  return new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

function sessionLabel(day: string): string {
  return new Date(`${day}T00:00:00+05:30`).toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short',
  })
}

export function PositioningTab() {
  const { snapshot, liveSnapshots, loading, error, load, useMock, setUseMock, lastRefreshed } =
    usePositioningStore()

  const [view, setView] = useState<'table' | 'chart'>('chart')
  const [showStrikes, setShowStrikes] = useState(false)
  const [showDeltaByStrike, setShowDeltaByStrike] = useState(false)
  const [replayProgress, setReplayProgress] = useState(1)
  const [requestedSession, setRequestedSession] = useState('')
  const [isPlaying, setIsPlaying] = useState(false)
  const [indstocksConfigured, setIndstocksConfigured] = useState(false)
  const [indstocksAuthState, setIndstocksAuthState] = useState<'missing' | 'unverified' | 'valid' | 'invalid'>('missing')
  const [showTokenSettings, setShowTokenSettings] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const [tokenVisible, setTokenVisible] = useState(false)
  const [tokenSaving, setTokenSaving] = useState(false)
  const [tokenMessage, setTokenMessage] = useState('')
  const [alertsEnabled, setAlertsEnabled] = useState(() => localStorage.getItem('hedgewall:positioning-alerts') === 'true')
  const [alertMessage, setAlertMessage] = useState('')
  const lastAlertReading = useRef<{ key: string; at: string; verdict: string } | null>(null)
  const [comparisonWindow, setComparisonWindow] = useState<PositioningComparisonWindow>('open')
  const [nseImporting, setNseImporting] = useState(false)
  const [nseImportMessage, setNseImportMessage] = useState('')

  const sessionDays = useMemo(() => [...new Set(liveSnapshots.map(({ at }) => indiaDate(at)))], [liveSnapshots])
  const today = indiaDate(new Date().toISOString())
  const defaultReplaySession = sessionDays.includes(today)
    ? today
    : sessionDays[sessionDays.length - 1] ?? ''
  const hasPreviousSession = sessionDays.some((day) => day < today)
  const selectedSession = sessionDays.includes(requestedSession)
    ? requestedSession
    : defaultReplaySession
  const sessionSnapshots = useMemo(() => liveSnapshots.filter(({ at }) => indiaDate(at) === selectedSession), [liveSnapshots, selectedSession])
  const openingSnapshot = useMemo(() => getOpeningSnapshot(sessionSnapshots), [sessionSnapshots])
  const replayIndex = sessionSnapshots.length > 1
    ? Math.round(replayProgress * (sessionSnapshots.length - 1))
    : Math.max(0, sessionSnapshots.length - 1)
  const selectedLiveSnapshot = sessionSnapshots[replayIndex] ?? null
  const isNseEod = selectedLiveSnapshot?.source === 'nse_eod'
  const rollingWindowMinutes = comparisonWindow === 'last_5m' ? 5 : comparisonWindow === 'last_15m' ? 15 : 30
  const isRollingWindow = comparisonWindow.startsWith('last_')
  const rollingBaselines = useMemo(() => ({
    5: getRollingBaseline(sessionSnapshots, selectedLiveSnapshot, 5),
    15: getRollingBaseline(sessionSnapshots, selectedLiveSnapshot, 15),
    30: getRollingBaseline(sessionSnapshots, selectedLiveSnapshot, 30),
  }), [sessionSnapshots, selectedLiveSnapshot])
  const rollingBaseline = isRollingWindow ? rollingBaselines[rollingWindowMinutes] : null
  const rollingMatchedLegs = selectedLiveSnapshot && rollingBaseline
    ? selectedLiveSnapshot.legs.filter((leg) => rollingBaseline.legs.some((base) => base.strike === leg.strike && base.optionType === leg.optionType)).length
    : 0
  const openingBaselineAvailable = Boolean(openingSnapshot && selectedLiveSnapshot && selectedLiveSnapshot.at >= openingSnapshot.at)
  const previousCloseAvailable = Boolean(selectedLiveSnapshot?.legs.length && selectedLiveSnapshot.legs.every((leg) => leg.comparisonAvailable))
  const hasComparisonBaseline = useMock || isNseEod || (comparisonWindow === 'open'
    ? openingBaselineAvailable
    : comparisonWindow === 'previous_close' ? previousCloseAvailable : rollingMatchedLegs > 0)
  const periodLabel = isNseEod ? 'NSE end-of-day' : selectedSession && selectedSession !== indiaDate(new Date().toISOString())
    ? (comparisonWindow === 'open' ? 'session since open' : comparisonWindow === 'previous_close' ? 'session vs previous close' : `last ${rollingWindowMinutes} minutes`)
    : (comparisonWindow === 'open' ? 'today since open' : comparisonWindow === 'previous_close' ? 'today vs previous close' : `last ${rollingWindowMinutes} minutes`)
  const rollingBaselineLabel = rollingBaseline
    ? `${indiaTime(rollingBaseline.at)} IST · ${Math.round((Date.parse(selectedLiveSnapshot!.at) - Date.parse(rollingBaseline.at)) / 60_000)} min span`
    : `no capture within 2 minutes of the ${rollingWindowMinutes}-minute start`

  const displaySnapshot = useMemo(() => {
    if (useMock) {
      if (replayProgress === 1) return snapshot
      return buildPositioningSnapshot(getMockOptionChainAt(replayProgress), MOCK_SPOT)
    }
    if (!selectedLiveSnapshot) return snapshot
    const legs = isNseEod || comparisonWindow === 'previous_close'
      ? selectedLiveSnapshot.legs
      : selectedLiveSnapshot.legs.map((leg) => {
        const baseline = isRollingWindow
          ? rollingBaseline?.legs.find((item) => item.strike === leg.strike && item.optionType === leg.optionType)
          : openingBaselineAvailable
            ? openingSnapshot?.legs.find((item) => item.strike === leg.strike && item.optionType === leg.optionType)
            : undefined
        return {
          ...leg,
          prevOi: baseline?.oi ?? leg.oi,
          prevLtp: baseline?.ltp ?? leg.ltp,
          comparisonAvailable: Boolean(baseline),
        }
      })
    return buildPositioningSnapshot(legs, selectedLiveSnapshot.spot)
  }, [useMock, replayProgress, snapshot, selectedLiveSnapshot, isNseEod, openingSnapshot, openingBaselineAvailable, rollingBaseline, comparisonWindow, isRollingWindow])

  async function importNseFiles(fileList: FileList | null) {
    if (!fileList?.length) return
    setNseImporting(true)
    setNseImportMessage('')
    try {
      const snapshots = await parseNseEodCsvFiles(Array.from(fileList))
      const response = await fetch('/api/positioning/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshots }),
      })
      const body = await response.json() as { message?: string }
      if (!response.ok) throw new Error(body.message ?? 'Could not save the NSE data.')
      setUseMock(false)
      setComparisonWindow('previous_close')
      await load()
      setNseImportMessage(`Imported ${snapshots.length} NSE EOD session${snapshots.length === 1 ? '' : 's'}.`)
    } catch (cause) {
      setNseImportMessage(cause instanceof Error ? cause.message : 'Could not import those NSE files.')
    } finally {
      setNseImporting(false)
    }
  }

  async function saveIndstocksToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!tokenInput.trim()) return
    setTokenSaving(true)
    setTokenMessage('Checking token with INDstocks…')
    try {
      const response = await fetch('/api/auth/indstocks', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: tokenInput.trim() }),
      })
      const body = await response.json() as { message?: string; authenticated?: boolean }
      if (!response.ok || !body.authenticated) throw new Error(body.message ?? 'Could not save the token.')
      setIndstocksConfigured(true)
      setIndstocksAuthState('valid')
      setTokenInput('')
      setTokenMessage('Connected. The API will capture the next available snapshot.')
      setUseMock(false)
      await load()
    } catch (cause) {
      setIndstocksAuthState('invalid')
      setTokenMessage(cause instanceof Error ? cause.message : 'Could not validate the token.')
    } finally {
      setTokenSaving(false)
    }
  }

  async function togglePositioningAlerts() {
    if (alertsEnabled) {
      localStorage.setItem('hedgewall:positioning-alerts', 'false')
      setAlertsEnabled(false)
      setAlertMessage('Positioning alerts are off.')
      return
    }
    if (!('Notification' in window)) {
      setAlertMessage('This browser does not support desktop notifications.')
      return
    }
    const permission = Notification.permission === 'default'
      ? await Notification.requestPermission()
      : Notification.permission
    if (permission === 'granted') {
      localStorage.setItem('hedgewall:positioning-alerts', 'true')
      setAlertsEnabled(true)
      setAlertMessage('Alerts enabled for verdict changes in the selected live window.')
    } else {
      localStorage.setItem('hedgewall:positioning-alerts', 'false')
      setAlertsEnabled(false)
      setAlertMessage('Notifications are blocked. Allow them for localhost in your browser settings, then try again.')
    }
  }

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    fetch('/api/auth/status')
      .then((response) => response.ok ? response.json() as Promise<{
        configured: boolean
        authenticated: boolean
        indstocksConfigured: boolean
        authState?: 'missing' | 'unverified' | 'valid' | 'invalid'
      }> : null)
      .then((status) => {
        if (!status) return
        setIndstocksConfigured(status.indstocksConfigured)
        setIndstocksAuthState(status.authState ?? (status.authenticated ? 'valid' : status.indstocksConfigured ? 'unverified' : 'missing'))
        if (status.authenticated) {
          setUseMock(false)
          void load()
        }
      })
      .catch(() => undefined)
  }, [load, setUseMock])

  useEffect(() => {
    if (!isPlaying) return
    const timer = window.setInterval(() => {
      setReplayProgress((progress) => Math.min(1, progress + 0.005))
    }, 100)
    return () => window.clearInterval(timer)
  }, [isPlaying])

  useEffect(() => {
    if (replayProgress >= 1) setIsPlaying(false)
  }, [replayProgress])

  useEffect(() => {
    if (useMock) return
    const timer = window.setInterval(() => {
      const store = usePositioningStore.getState()
      if (!store.loading) void store.load()
      void fetch('/api/auth/status')
        .then((response) => response.ok ? response.json() as Promise<{ indstocksConfigured: boolean; authState?: 'missing' | 'unverified' | 'valid' | 'invalid'; authenticated: boolean }> : null)
        .then((status) => {
          if (!status) return
          setIndstocksConfigured(status.indstocksConfigured)
          setIndstocksAuthState(status.authState ?? (status.authenticated ? 'valid' : status.indstocksConfigured ? 'unverified' : 'missing'))
        })
        .catch(() => undefined)
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [useMock])

  const liveReplayEnabled = useMock || sessionSnapshots.length > 1
  const replayTime = useMock
    ? new Date(0, 0, 0, 9, 15 + Math.round(replayProgress * 375)).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : selectedLiveSnapshot ? indiaTime(selectedLiveSnapshot.at) : '09:15'
  const replayEnd = useMock
    ? '15:30'
    : sessionSnapshots.length ? indiaTime(sessionSnapshots[sessionSnapshots.length - 1].at) : '15:30'
  const latestSessionSnapshot = sessionSnapshots.at(-1) ?? null
  const selectedPointIsLive = Boolean(!useMock && selectedSession === today && selectedLiveSnapshot && latestSessionSnapshot && selectedLiveSnapshot.at === latestSessionSnapshot.at)
  useEffect(() => {
    if (!selectedPointIsLive || !hasComparisonBaseline || !displaySnapshot) {
      lastAlertReading.current = null
      return
    }
    const key = `${selectedSession}:${comparisonWindow}`
    const current = { key, at: selectedLiveSnapshot!.at, verdict: displaySnapshot.verdict }
    const previous = lastAlertReading.current
    if (previous && previous.key === key && previous.at !== current.at && previous.verdict !== current.verdict
      && alertsEnabled && 'Notification' in window && Notification.permission === 'granted') {
      new Notification('Hedgewall positioning changed', {
        body: `${previous.verdict.toUpperCase()} → ${current.verdict.toUpperCase()} · ${periodLabel} · NIFTY ${displaySnapshot.spot.toLocaleString('en-IN')}`,
        icon: '/favicon.svg',
        tag: `hedgewall-positioning-${key}`,
      })
    }
    lastAlertReading.current = current
  }, [selectedPointIsLive, hasComparisonBaseline, displaySnapshot, selectedSession, comparisonWindow, selectedLiveSnapshot, alertsEnabled, periodLabel])
  const latestSnapshotAgeSec = latestSessionSnapshot
    ? Math.max(0, (Date.now() - Date.parse(latestSessionSnapshot.at)) / 1000)
    : Infinity
  const liveDataState = useMock ? 'mock'
    : latestSessionSnapshot?.source === 'nse_eod' ? 'archive'
      : selectedSession !== today ? 'replay'
        : !latestSessionSnapshot ? 'waiting'
          : latestSnapshotAgeSec <= 90 ? 'fresh'
            : latestSnapshotAgeSec <= 180 ? 'delayed' : 'stale'
  const liveDataLabel = {
    mock: 'Illustrative mock data',
    archive: 'NSE end-of-day archive',
    replay: 'Historical session',
    waiting: 'Waiting for live capture',
    fresh: 'Live capture · fresh',
    delayed: 'Live capture · delayed',
    stale: 'Live capture · stale',
  }[liveDataState]

  // Derive biggest move description from quadrants
  function biggestMove(): string {
    if (!displaySnapshot) return ''
    const sorted = [...displaySnapshot.quadrants].sort(
      (a, b) => b.totalInitiatedCr - a.totalInitiatedCr
    )
    const top = sorted[0]
    if (!top || top.totalInitiatedCr < 1) return 'no classifiable OI change'
    return `${OI_CLASS_LABEL[top.class].toLowerCase()} (${periodLabel}) · +${formatCr(top.totalInitiatedCr)} Cr`
  }

  return (
    <div className="positioning-tab">
      {/* Header bar */}
      <div className="tab-header">
        <h2 className="tab-title">
          <span className="tab-number">①</span> Positioning
        </h2>

        <div className="tab-controls">
          <div className="view-toggle">
            <button
              className={view === 'table' ? 'active' : ''}
              onClick={() => setView('table')}
            >
              Table
            </button>
            <button
              className={view === 'chart' ? 'active' : ''}
              onClick={() => setView('chart')}
            >
              Chart
            </button>
          </div>

          <label className="mock-toggle">
            <input
              type="checkbox"
              checked={useMock}
              onChange={(e) => {
                setUseMock(e.target.checked)
                setComparisonWindow('open')
                setReplayProgress(1)
                setIsPlaying(false)
                void load()
              }}
            />
            Mock data
          </label>

          {isNseEod && (
            <span className="connect-btn connected" title="NSE historical contract-wise CSV data is loaded in the backend archive">
              NSE EOD data loaded
            </span>
          )}
          <button
            className={`connect-btn ${indstocksAuthState === 'valid' ? 'connected' : ''} ${indstocksAuthState === 'invalid' ? 'token-rejected' : ''}`}
            title={indstocksAuthState === 'valid' ? 'INDstocks token verified; click to manage it' : 'Add or replace the INDstocks access token'}
            onClick={() => { setShowTokenSettings((value) => !value); setTokenMessage('') }}
            type="button"
          >
            {indstocksAuthState === 'invalid' ? 'INDstocks token expired / rejected' : indstocksAuthState === 'valid' ? 'INDstocks connected' : indstocksConfigured ? 'Update INDstocks token' : 'Connect INDstocks'}
          </button>

          <label className="nse-import-btn">
            {nseImporting ? 'Importing NSE…' : 'Import NSE CSV'}
            <input type="file" accept=".csv,text/csv" multiple disabled={nseImporting} onChange={(event) => {
              void importNseFiles(event.currentTarget.files)
              event.currentTarget.value = ''
            }} />
          </label>
          <button className="refresh-btn" onClick={load} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>

          <button
            className={`connect-btn ${alertsEnabled ? 'connected' : ''}`}
            onClick={() => void togglePositioningAlerts()}
            type="button"
            title="Show a browser notification when the selected live comparison window changes bullish, bearish, or neutral. Keep this dashboard open."
          >
            {alertsEnabled ? 'Positioning alerts on' : 'Enable positioning alerts'}
          </button>

          {lastRefreshed && (
            <span className="last-refreshed">
              {lastRefreshed.toLocaleTimeString('en-IN')}
            </span>
          )}
        </div>
      </div>
      {alertMessage && <div className="token-feedback" role="status">{alertMessage}</div>}

      {showTokenSettings && (
        <form className="token-settings-panel" onSubmit={(event) => void saveIndstocksToken(event)}>
          <div className="token-settings-copy">
            <strong>INDstocks access token</strong>
            <span>{indstocksAuthState === 'invalid' ? 'The saved token was rejected. Paste a fresh token to reconnect.' : 'Paste a current token. We’ll validate it before saving.'}</span>
          </div>
          <div className="token-input-row">
            <input
              aria-label="INDstocks access token"
              autoComplete="off"
              spellCheck={false}
              type={tokenVisible ? 'text' : 'password'}
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              placeholder={indstocksConfigured ? 'Enter replacement token' : 'Paste access token'}
            />
            <button className="token-secondary-btn" type="button" onClick={() => setTokenVisible((visible) => !visible)}>
              {tokenVisible ? 'Hide' : 'Show'}
            </button>
            <button className="refresh-btn" type="submit" disabled={tokenSaving || !tokenInput.trim()}>
              {tokenSaving ? 'Checking…' : 'Save token'}
            </button>
            <button className="token-secondary-btn" type="button" onClick={() => setShowTokenSettings(false)}>Close</button>
          </div>
          <div className={`token-feedback ${indstocksAuthState === 'invalid' ? 'error' : ''}`} aria-live="polite">
            {tokenMessage || 'Stored locally in .env.local; the token is never saved in browser storage.'}
          </div>
        </form>
      )}

      {indstocksConfigured && indstocksAuthState === 'invalid' && (
        <div className="token-expired-alert" role="alert">
          <div>
            <strong>INDstocks rejected the saved access token.</strong>
            <span>It may be expired or revoked. Live captures will resume after you replace it.</span>
          </div>
          <button type="button" onClick={() => { setShowTokenSettings(true); setTokenMessage('') }}>
            Update token
          </button>
        </div>
      )}

      <div className="replay-bar">
        <div className="replay-heading">
          <span className="replay-label">{isNseEod ? 'EOD session' : 'Replay session'}</span>
          <span className="replay-time">{replayTime}</span>
        </div>
        {!useMock && sessionDays.length > 1 && (
          <select
            className="replay-session-select"
            aria-label="Replay session day"
            value={selectedSession}
            onChange={(event) => {
              setRequestedSession(event.target.value)
              setReplayProgress(1)
              setIsPlaying(false)
            }}
          >
            {[...sessionDays].reverse().map((day) => (
              <option key={day} value={day}>{sessionLabel(day)}</option>
            ))}
          </select>
        )}
        <button
          className="replay-play"
          onClick={() => {
            if (replayProgress >= 1) setReplayProgress(0)
            setIsPlaying((playing) => !playing)
          }}
          disabled={!liveReplayEnabled}
          title={useMock ? 'Play the illustrative session replay' : 'Play captured live quotes'}
        >
          {isPlaying ? 'Ⅱ' : '▶'}
        </button>
        <input
          aria-label="Replay time"
          type="range"
          min="0"
          max="1"
          step="0.005"
          value={replayProgress}
          disabled={!liveReplayEnabled}
          onChange={(event) => {
            setIsPlaying(false)
            setReplayProgress(Number(event.target.value))
          }}
        />
        <span className="replay-end">{replayEnd}</span>
        {!useMock && <span className="replay-note">{isNseEod ? `${sessionSnapshots.length} NSE EOD snapshot${sessionSnapshots.length === 1 ? '' : 's'}` : sessionSnapshots.length > 1 ? `${sessionSnapshots.length} saved snapshots` : 'Backend recorder runs until 15:40 IST on trading days'}</span>}
      </div>

      <div className={`data-status-strip ${liveDataState}`}>
        <strong>{liveDataLabel}</strong>
        {!useMock && latestSessionSnapshot && <>
          <span>Latest capture {indiaTime(latestSessionSnapshot.at)} IST</span>
          <span>{new Set(latestSessionSnapshot.legs.map(({ strike }) => strike)).size} strikes · {latestSessionSnapshot.legs.length} legs</span>
        </>}
        {displaySnapshot && <span>{hasComparisonBaseline ? `${displaySnapshot.summary.readPct}% of ΔOI classified` : 'Comparison baseline not available'}</span>}
        {isRollingWindow && selectedLiveSnapshot && <span>{rollingMatchedLegs}/{selectedLiveSnapshot.legs.length} option legs matched to window baseline</span>}
      </div>

      {!useMock && !hasPreviousSession && (
        <div className="replay-import-hint">
          Yesterday’s replay is not loaded yet. Import NSE historical CSVs for both CE and PE; the dashboard will select the previous session automatically. NSE files provide one end-of-day point per date, not an intraday replay.
        </div>
      )}

      {!useMock && !isNseEod && (
        <div className="comparison-window" role="group" aria-label="Positioning comparison window">
          <span>Compare:</span>
          <button
            className={comparisonWindow === 'open' ? 'active' : ''}
            onClick={() => setComparisonWindow('open')}
          >Since open</button>
          <button
            className={comparisonWindow === 'previous_close' ? 'active' : ''}
            onClick={() => setComparisonWindow('previous_close')}
            disabled={!previousCloseAvailable}
            title={previousCloseAvailable ? 'Compare with INDstocks previous close OI and premium' : 'Previous-close values are not present in these saved snapshots'}
          >Previous close</button>
          {([5, 15, 30] as const).map((minutes) => {
            const windowKey = `last_${minutes}m` as const
            const available = Boolean(rollingBaselines[minutes] && selectedLiveSnapshot?.legs.some((leg) =>
              rollingBaselines[minutes]?.legs.some((base) => base.strike === leg.strike && base.optionType === leg.optionType)
            ))
            return <button
              key={minutes}
              className={comparisonWindow === windowKey ? 'active' : ''}
              onClick={() => setComparisonWindow(windowKey)}
              disabled={!available}
              title={available
                ? `Compare with the closest saved snapshot at or before ${indiaTime(rollingBaselines[minutes]!.at)} IST`
                : `No capture within 2 minutes of the ${minutes}-minute window start`}
            >Last {minutes} minutes</button>
          })}
        </div>
      )}

      {!useMock && !isNseEod && sessionSnapshots.length > 1 && (
        <CollapsiblePanel title="Positioning across timeframes" storageKey="timeframes"><TimeframeOverview
          snapshots={sessionSnapshots}
          activeIndex={replayIndex}
          selectedWindow={comparisonWindow}
          onSelectWindow={setComparisonWindow}
        /></CollapsiblePanel>
      )}

      {!useMock && !isNseEod && sessionSnapshots.length > 1 && (
        <CollapsiblePanel title="Positioning signal research" storageKey="signal-research"><SignalResearchPanel snapshots={sessionSnapshots} activeIndex={replayIndex} /></CollapsiblePanel>
      )}

      {!useMock && !isNseEod && sessionSnapshots.length > 1 && (
        <CollapsiblePanel title="Positioning timeline" storageKey="timeline"><PositioningTimeline
          snapshots={sessionSnapshots}
          activeIndex={replayIndex}
          onSelectIndex={(index) => {
            setIsPlaying(false)
            setReplayProgress(index / (sessionSnapshots.length - 1))
          }}
        /></CollapsiblePanel>
      )}

      {/* Error */}
      {error && (
        <div className="error-banner">
          ⚠ {error}
        </div>
      )}

      {!useMock && (
        <div className="data-note">
          {isNseEod
            ? 'NSE historical EOD CSV: OI is already in underlying units; daily OI change is paired with open-to-close premium movement. Delta is estimated from moneyness because NSE’s report does not provide Greeks. This is end-of-day research data, not intraday replay.'
            : <>INDstocks positioning is descriptive, not a leading signal or forecast. {comparisonWindow === 'open'
            ? openingBaselineAvailable ? `Flow and initiated readings compare with the ${indiaTime(openingSnapshot!.at)} opening capture.` : 'Since-open flow needs a saved capture between 09:15 and 09:20 for the selected session.'
            : comparisonWindow === 'previous_close'
              ? previousCloseAvailable ? 'Flow and initiated readings compare with INDstocks previous-close OI and premium.' : 'Previous-close comparison is unavailable for this saved data.'
              : `Flow and initiated readings compare with the closest saved capture at or before ${rollingWindowMinutes} minutes earlier (${rollingBaselineLabel}); ${rollingMatchedLegs} of ${selectedLiveSnapshot?.legs.length ?? 0} current option legs matched.`}</>}
        </div>
      )}
      {nseImportMessage && <div className={nseImportMessage.startsWith('Imported') ? 'import-message' : 'error-banner'}>{nseImportMessage}</div>}

      {/* Loading skeleton */}
      {loading && !snapshot && (
        <div className="skeleton-wrap">
          <div className="skeleton skeleton-verdict" />
          <div className="skeleton skeleton-table" />
        </div>
      )}

      {/* Main content */}
      {displaySnapshot && (
        <>
          {hasComparisonBaseline ? (
            <CollapsiblePanel title="Positioning verdict" storageKey="verdict"><VerdictCard
              verdict={displaySnapshot.verdict}
              summary={displaySnapshot.summary}
              biggestMove={biggestMove()}
              periodLabel={periodLabel}
            /></CollapsiblePanel>
          ) : (
            <CollapsiblePanel title="Current positioning state" storageKey="verdict"><div className="live-state-card">
              <span className="live-pill">{isNseEod ? 'EOD' : selectedSession === indiaDate(new Date().toISOString()) ? 'LIVE' : 'REPLAY'} · {isNseEod ? 'NSE' : 'INDSTOCKS'}</span>
              <div><strong>Current positioning state</strong><span> {formatCr(displaySnapshot.summary.stateCr)} Cr · OI-weighted delta at {displaySnapshot.spot.toLocaleString('en-IN')}</span></div>
              <small>{comparisonWindow === 'open'
                ? 'Overall initiated direction is unavailable before the opening comparison point.'
                : comparisonWindow === 'previous_close'
                  ? 'Overall initiated direction is unavailable without previous-close OI and premium.'
                  : 'Overall initiated direction is unavailable without an earlier snapshot with matching option legs.'}</small>
            </div></CollapsiblePanel>
          )}

          {!useMock && !isNseEod && <CollapsiblePanel title="Price and positioning confirmation" storageKey="confirmation"><ConfirmationPanel history={sessionSnapshots.slice(0, replayIndex + 1)} /></CollapsiblePanel>}

          <CollapsiblePanel title={view === 'table' ? 'Positioning summary table' : 'Positioning buildup chart'} storageKey="main-visualization">{view === 'table' ? (
            <SummaryTable summary={displaySnapshot.summary} verdict={displaySnapshot.verdict} hasComparisonBaseline={hasComparisonBaseline} />
          ) : (
            hasComparisonBaseline ? <QuadrantChart quadrants={displaySnapshot.quadrants} strikes={displaySnapshot.strikes} spot={displaySnapshot.spot} /> : (
              <div className="live-chart-empty">
                <span>Buildup, unwind, and cover classifications need a valid comparison baseline and premium movement.</span>
                {comparisonWindow === 'open' && previousCloseAvailable && (
                  <button className="chart-baseline-action" onClick={() => setComparisonWindow('previous_close')}>
                    Show previous-close chart
                  </button>
                )}
              </div>
            )
          )}</CollapsiblePanel>

          {/* Strike detail toggle */}
          <div className="strike-toggle-row">
            <button
              className="strike-toggle-btn"
              onClick={() => setShowDeltaByStrike((v) => !v)}
            >
              {showDeltaByStrike ? '▲ Hide' : '▼ Show'} Delta by strike
            </button>
            <button
              className="strike-toggle-btn"
              onClick={() => setShowStrikes((v) => !v)}
            >
              {showStrikes ? '▲ Hide' : '▼ Show'} strike table
            </button>
          </div>

          {showDeltaByStrike && (
            <CollapsiblePanel title="Delta by strike" storageKey="delta-by-strike"><DeltaByStrike strikes={displaySnapshot.strikes} spot={displaySnapshot.spot} hasBaseline={hasComparisonBaseline} /></CollapsiblePanel>
          )}
          {showStrikes && (
              <CollapsiblePanel title="Strike details" storageKey="strike-details"><StrikeTable strikes={displaySnapshot.strikes} spot={displaySnapshot.spot} hasBaseline={hasComparisonBaseline} /></CollapsiblePanel>
          )}
          <CollapsiblePanel title="Volatility and gamma context" storageKey="volatility"><VolatilityContext legs={selectedLiveSnapshot?.legs ?? []} spot={displaySnapshot.spot} history={sessionSnapshots.slice(0, replayIndex + 1)} /></CollapsiblePanel>
          <CollapsiblePanel title="Open interest map" storageKey="oi-overview"><OIOverview strikes={displaySnapshot.strikes} spot={displaySnapshot.spot} hasBaseline={hasComparisonBaseline} /></CollapsiblePanel>
          {!useMock && !isNseEod && selectedSession === today && selectedLiveSnapshot === latestSessionSnapshot && ['fresh', 'delayed'].includes(liveDataState) && <CollapsiblePanel title="Paper-trade journal" storageKey="paper-journal"><PaperJournal spot={displaySnapshot.spot} initiatedDeltaCr={displaySnapshot.summary.initiatedCr} readCoverage={displaySnapshot.summary.readPct} hasBaseline={hasComparisonBaseline} /></CollapsiblePanel>}
        </>
      )}
    </div>
  )
}
