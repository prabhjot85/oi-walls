import { useState, useEffect, useMemo, type FormEvent } from 'react'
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
import { PriceDeltaDashboard } from './PriceDeltaDashboard'
import { PositioningTimeline } from './PositioningTimeline'
import { TimeframeOverview, type PositioningComparisonWindow } from './TimeframeOverview'
import { SignalResearchPanel } from './SignalResearchPanel'
import { CollapsiblePanel } from './CollapsiblePanel'
import { SurgeOverlayControls } from './SurgeOverlayControls'
import { OI_CLASS_LABEL } from '../../utils/oiClass'
import { formatCr } from '../../utils/format'
import { buildPositioningSnapshot } from '../../engine/classify'
import { buildPremiumBasedPositioningSnapshot, buildSinceOpenFlowSeries, subtractSinceOpenFlows, withSinceOpenFlow } from '../../engine/sinceOpenFlow'
import { getMockOptionChainAt, MOCK_SPOT } from '../../api/mock'
import { parseNseEodCsvFiles } from '../../api/nseCsv'
import { INDEX_SYMBOLS, INSTRUMENT_LABELS, STOCK_SYMBOLS, isIndexSymbol, isInstrumentSymbol, type InstrumentSymbol } from '../../types/market'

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
  // Captures are time-ordered; binary search avoids four full scans on every
  // replay step (especially noticeable on a full day of 30-second samples).
  let low = 0
  let high = snapshots.length - 1
  let match = -1
  while (low <= high) {
    const middle = (low + high) >>> 1
    if (Date.parse(snapshots[middle]!.at) <= targetAt) { match = middle; low = middle + 1 }
    else high = middle - 1
  }
  const candidate = match >= 0 ? snapshots[match]! : null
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

export function PositioningTab({ focusRequest, onFocusRequestHandled, active = true }: {
  focusRequest?: { symbol: InstrumentSymbol; requestId: number } | null
  onFocusRequestHandled?: (requestId: number) => void
  active?: boolean
}) {
  const { snapshot, liveSnapshots, availableSessions, availableExpiries, activeExpiry, setActiveExpiry, loading, error, load, useMock, setUseMock, activeSymbol, setActiveSymbol, lastRefreshed } =
    usePositioningStore()
  const showingIndices = isIndexSymbol(activeSymbol)
  const symbolOptions: readonly InstrumentSymbol[] = showingIndices ? INDEX_SYMBOLS : STOCK_SYMBOLS

  const [view, setView] = useState<'table' | 'chart'>('chart')
  const [showStrikes, setShowStrikes] = useState(false)
  const [showDeltaByStrike, setShowDeltaByStrike] = useState(false)
  const [replayProgress, setReplayProgress] = useState(1)
  const [manualReplayTime, setManualReplayTime] = useState('09:15:00')
  const [editingReplayTime, setEditingReplayTime] = useState(false)
  const [requestedSession, setRequestedSession] = useState('')
  const [isPlaying, setIsPlaying] = useState(false)
  const [indstocksConfigured, setIndstocksConfigured] = useState(false)
  const [indstocksAuthState, setIndstocksAuthState] = useState<'missing' | 'unverified' | 'valid' | 'invalid'>('missing')
  const [showTokenSettings, setShowTokenSettings] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const [tokenVisible, setTokenVisible] = useState(false)
  const [tokenSaving, setTokenSaving] = useState(false)
  const [tokenMessage, setTokenMessage] = useState('')
  const [authMode, setAuthMode] = useState<'manual' | 'totp'>('manual')
  const [totpConfigured, setTotpConfigured] = useState(false)
  const [totpClientId, setTotpClientId] = useState('')
  const [totpMpin, setTotpMpin] = useState('')
  const [totpSecret, setTotpSecret] = useState('')
  const [alertsEnabled, setAlertsEnabled] = useState(() => localStorage.getItem('hedgewall:positioning-alerts') === 'true')
  const [alertMessage, setAlertMessage] = useState('')
  const [comparisonWindow, setComparisonWindow] = useState<PositioningComparisonWindow>('open')
  const [showFlowSurges, setShowFlowSurges] = useState(() => localStorage.getItem('hedgewall:show-flow-surges') !== 'false')
  const [showDeltaRocSurges, setShowDeltaRocSurges] = useState(() => localStorage.getItem('hedgewall:show-delta-roc-surges') !== 'false')
  const [nseImporting, setNseImporting] = useState(false)
  const [nseImportMessage, setNseImportMessage] = useState('')

  const updateShowFlowSurges = (show: boolean) => {
    localStorage.setItem('hedgewall:show-flow-surges', String(show))
    setShowFlowSurges(show)
  }
  const updateShowDeltaRocSurges = (show: boolean) => {
    localStorage.setItem('hedgewall:show-delta-roc-surges', String(show))
    setShowDeltaRocSurges(show)
  }

  const sessionDays = availableSessions
  const today = indiaDate(new Date().toISOString())
  const defaultReplaySession = sessionDays.includes(today)
    ? today
    : sessionDays[sessionDays.length - 1] ?? ''
  const hasPreviousSession = sessionDays.some((day) => day < today)
  const selectedSession = sessionDays.includes(requestedSession)
    ? requestedSession
    : defaultReplaySession
  const sessionSnapshots = useMemo(() => liveSnapshots.filter(({ at, expiry }) => indiaDate(at) === selectedSession && (!activeExpiry || expiry === activeExpiry)), [liveSnapshots, selectedSession, activeExpiry])
  const previousSessionDate = [...new Set(liveSnapshots.map(({ at }) => indiaDate(at)))].filter((day) => day < selectedSession).at(-1) ?? ''
  const previousCloseSnapshot = useMemo(() => {
    if (!previousSessionDate) return null
    const candidates = liveSnapshots.filter(({ at, source, expiry }) => source !== 'nse_eod' && indiaDate(at) === previousSessionDate && (!activeExpiry || expiry === activeExpiry))
      .filter(({ at }) => indiaTime(at) >= '15:15' && indiaTime(at) <= '15:30')
    return candidates.at(-1) ?? null
  }, [liveSnapshots, previousSessionDate, activeExpiry])
  const selectedExpiry = activeExpiry || sessionSnapshots.find(({ expiry }) => expiry)?.expiry
  const previousSessionExpiry = liveSnapshots
    .filter(({ at, source, expiry }) => source !== 'nse_eod' && expiry && indiaDate(at) < selectedSession)
    .at(-1)?.expiry
  const expiryRolled = Boolean(selectedExpiry && previousSessionExpiry && selectedExpiry !== previousSessionExpiry)
  const trueOpeningSnapshot = useMemo(() => getOpeningSnapshot(sessionSnapshots), [sessionSnapshots])
  // If the 09:15–09:20 capture was missed (as happened for stocks while
  // INDstocks was rate-limiting requests), use the first saved chain as a
  // clearly-labeled partial-session baseline instead of hiding positioning.
  const openingSnapshot = trueOpeningSnapshot ?? sessionSnapshots[0] ?? null
  const openingBaselineLabel = trueOpeningSnapshot
    ? `open capture at ${indiaTime(trueOpeningSnapshot.at)}`
    : openingSnapshot ? `first capture at ${indiaTime(openingSnapshot.at)} (opening data missed)` : null
  const openingIndex = openingSnapshot ? sessionSnapshots.indexOf(openingSnapshot) : -1
  const sinceOpenFlowSeries = useMemo(() => buildSinceOpenFlowSeries(sessionSnapshots, openingIndex), [sessionSnapshots, openingIndex])
  const replayIndex = sessionSnapshots.length > 1
    ? Math.round(replayProgress * (sessionSnapshots.length - 1))
    : Math.max(0, sessionSnapshots.length - 1)
  const selectedLiveSnapshot = sessionSnapshots[replayIndex] ?? null
  const isNseEod = selectedLiveSnapshot?.source === 'nse_eod'
  const rollingWindowMinutes = comparisonWindow === 'last_1m' ? 1 : comparisonWindow === 'last_5m' ? 5 : comparisonWindow === 'last_15m' ? 15 : 30
  const isRollingWindow = comparisonWindow.startsWith('last_')
  const rollingBaselines = useMemo(() => ({
    1: getRollingBaseline(sessionSnapshots, selectedLiveSnapshot, 1),
    5: getRollingBaseline(sessionSnapshots, selectedLiveSnapshot, 5),
    15: getRollingBaseline(sessionSnapshots, selectedLiveSnapshot, 15),
    30: getRollingBaseline(sessionSnapshots, selectedLiveSnapshot, 30),
  }), [sessionSnapshots, selectedLiveSnapshot])
  const rollingBaseline = isRollingWindow ? rollingBaselines[rollingWindowMinutes] : null
  const rollingMatchedLegs = selectedLiveSnapshot && rollingBaseline
    ? selectedLiveSnapshot.legs.filter((leg) => rollingBaseline.legs.some((base) => base.strike === leg.strike && base.optionType === leg.optionType)).length
    : 0
  const openingBaselineAvailable = Boolean(openingSnapshot && selectedLiveSnapshot && selectedLiveSnapshot.at >= openingSnapshot.at)
  const previousCloseExpiryCompatible = Boolean(selectedLiveSnapshot && previousCloseSnapshot
    && (!selectedLiveSnapshot.expiry || !previousCloseSnapshot.expiry || selectedLiveSnapshot.expiry === previousCloseSnapshot.expiry))
  const previousCloseMatchedLegs = selectedLiveSnapshot && previousCloseSnapshot && previousCloseExpiryCompatible
    ? selectedLiveSnapshot.legs.filter((leg) => previousCloseSnapshot.legs.some((base) => base.strike === leg.strike && base.optionType === leg.optionType)).length
    : 0
  const previousCloseAvailable = previousCloseMatchedLegs > 0
  const hasComparisonBaseline = useMock || isNseEod || (comparisonWindow === 'open'
    ? openingBaselineAvailable
    : comparisonWindow === 'previous_close' ? previousCloseAvailable : rollingMatchedLegs > 0)
  const sinceOpenPeriod = trueOpeningSnapshot ? 'since open' : openingSnapshot ? `since first capture (${indiaTime(openingSnapshot.at)})` : 'since open'
  const periodLabel = isNseEod ? 'NSE end-of-day' : selectedSession && selectedSession !== indiaDate(new Date().toISOString())
    ? (comparisonWindow === 'open' ? `session ${sinceOpenPeriod}` : comparisonWindow === 'previous_close' ? 'session vs previous close' : `last ${rollingWindowMinutes} minute${rollingWindowMinutes === 1 ? '' : 's'}`)
    : (comparisonWindow === 'open' ? `today ${sinceOpenPeriod}` : comparisonWindow === 'previous_close' ? 'today vs previous close' : `last ${rollingWindowMinutes} minute${rollingWindowMinutes === 1 ? '' : 's'}`)
  const rollingBaselineLabel = rollingBaseline
    ? `${indiaTime(rollingBaseline.at)} IST · ${Math.round((Date.parse(selectedLiveSnapshot!.at) - Date.parse(rollingBaseline.at)) / 60_000)} min span`
    : `no capture within 2 minutes of the ${rollingWindowMinutes}-minute start`

  const displaySnapshot = useMemo(() => {
    if (useMock) {
      if (replayProgress === 1) return snapshot
      return buildPositioningSnapshot(getMockOptionChainAt(replayProgress), MOCK_SPOT)
    }
    if (!selectedLiveSnapshot) return snapshot
    const baseline = comparisonWindow === 'previous_close'
      ? previousCloseExpiryCompatible ? previousCloseSnapshot : null
      : isRollingWindow
        ? rollingBaseline
        : openingBaselineAvailable ? openingSnapshot : null
    const baselineByLeg = new Map(baseline?.legs.map((item) => [`${item.strike}:${item.optionType}`, item]) ?? [])
    const legs = isNseEod
      ? selectedLiveSnapshot.legs
      : selectedLiveSnapshot.legs.map((leg) => {
        const baselineLeg = baselineByLeg.get(`${leg.strike}:${leg.optionType}`)
        return {
          ...leg,
          prevOi: baselineLeg?.oi ?? leg.oi,
          prevLtp: baselineLeg?.ltp ?? leg.ltp,
          comparisonAvailable: Boolean(baselineLeg),
        }
      })
    const baseSnapshot = baseline
      ? buildPremiumBasedPositioningSnapshot(selectedLiveSnapshot, baseline)
      : buildPositioningSnapshot(legs, selectedLiveSnapshot.spot)
    const sinceOpenFlow = sinceOpenFlowSeries[replayIndex]
    if (comparisonWindow === 'open' && sinceOpenFlow) return withSinceOpenFlow(baseSnapshot, sinceOpenFlow)
    if (isRollingWindow && rollingBaseline) {
      const baselineIndex = sessionSnapshots.indexOf(rollingBaseline)
      const endFlow = sinceOpenFlowSeries[replayIndex]
      const startFlow = sinceOpenFlowSeries[baselineIndex]
      if (endFlow && startFlow) return withSinceOpenFlow(baseSnapshot, subtractSinceOpenFlows(endFlow, startFlow))
      return baseSnapshot
    }
    return baseSnapshot
  }, [useMock, replayProgress, snapshot, selectedLiveSnapshot, sessionSnapshots, replayIndex, isNseEod, openingSnapshot, openingBaselineAvailable, rollingBaseline, comparisonWindow, isRollingWindow, sinceOpenFlowSeries, previousCloseSnapshot, previousCloseExpiryCompatible])

  const sinceOpenTradeRead = useMemo(() => {
    const fallback = {
      initiatedCr: displaySnapshot?.summary.initiatedCr ?? 0,
      readPct: displaySnapshot?.summary.readPct ?? 0,
    }
    const sinceOpenFlow = sinceOpenFlowSeries[replayIndex]
    if (!selectedLiveSnapshot || !openingSnapshot || !openingBaselineAvailable || !sinceOpenFlow) {
      return fallback
    }
    return { initiatedCr: sinceOpenFlow.initiatedCr, readPct: sinceOpenFlow.readPct }
  }, [selectedLiveSnapshot, openingSnapshot, openingBaselineAvailable, displaySnapshot, sinceOpenFlowSeries, replayIndex])

  // Keep the latest impulse visible when the main verdict is a longer window.
  // A deeply negative (or positive) since-open total should not conceal a fresh
  // interval that has just classified in the opposite direction.
  const freshFlowRead = useMemo(() => {
    if (useMock || isNseEod || !selectedLiveSnapshot) return null
    const baseline = rollingBaselines[1]
    if (!baseline) return null
    const baselineIndex = sessionSnapshots.indexOf(baseline)
    const endFlow = sinceOpenFlowSeries[replayIndex]
    const startFlow = sinceOpenFlowSeries[baselineIndex]
    const reading = endFlow && startFlow
      ? withSinceOpenFlow(buildPositioningSnapshot(selectedLiveSnapshot.legs, selectedLiveSnapshot.spot), subtractSinceOpenFlows(endFlow, startFlow))
      : buildPremiumBasedPositioningSnapshot(selectedLiveSnapshot, baseline)
    const spanMinutes = Math.max(1, Math.round((Date.parse(selectedLiveSnapshot.at) - Date.parse(baseline.at)) / 60_000))
    return {
      verdict: reading.verdict,
      initiatedCr: reading.summary.initiatedCr,
      readPct: reading.summary.readPct,
      spanMinutes,
    }
  }, [useMock, isNseEod, selectedLiveSnapshot, rollingBaselines, sessionSnapshots, replayIndex, sinceOpenFlowSeries])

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

  async function setupIndstocksTotp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setTokenSaving(true)
    setTokenMessage('Generating and verifying one access token…')
    try {
      const response = await fetch('/api/auth/totp', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: totpClientId.trim(), mpin: totpMpin.trim(), secret: totpSecret.trim() }),
      })
      const body = await response.json() as { message?: string; authenticated?: boolean }
      if (!response.ok || !body.authenticated) throw new Error(body.message ?? 'Could not configure automatic token generation.')
      setIndstocksConfigured(true)
      setTotpConfigured(true)
      setIndstocksAuthState('valid')
      setTotpClientId('')
      setTotpMpin('')
      setTotpSecret('')
      setTokenMessage('Automatic token generation is on. The server will renew the token before it expires.')
      setUseMock(false)
      await load()
    } catch (cause) {
      setTokenMessage(cause instanceof Error ? cause.message : 'Could not configure automatic token generation.')
    } finally {
      setTokenSaving(false)
    }
  }

  async function togglePositioningAlerts() {
    if (alertsEnabled) {
      localStorage.setItem('hedgewall:positioning-alerts', 'false')
      setAlertsEnabled(false)
      setAlertMessage('Golden-strike desktop alerts are off.')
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
      setAlertMessage('Desktop alerts enabled for OI-change golden-strike shifts on NIFTY and SENSEX.')
    } else {
      localStorage.setItem('hedgewall:positioning-alerts', 'false')
      setAlertsEnabled(false)
      setAlertMessage('Desktop notifications are blocked. Allow them for localhost in your browser settings, then try again.')
    }
  }

  useEffect(() => {
    load(activeSymbol, undefined, activeExpiry)
  }, [load, activeSymbol, activeExpiry])

  useEffect(() => {
    if (!focusRequest) return
    setUseMock(false)
    if (activeSymbol === focusRequest.symbol) void load(focusRequest.symbol)
    else setActiveSymbol(focusRequest.symbol)
    onFocusRequestHandled?.(focusRequest.requestId)
  }, [focusRequest, activeSymbol, load, setActiveSymbol, setUseMock, onFocusRequestHandled])

  useEffect(() => {
    fetch('/api/auth/status')
      .then((response) => response.ok ? response.json() as Promise<{
        configured: boolean
        authenticated: boolean
        indstocksConfigured: boolean
        authState?: 'missing' | 'unverified' | 'valid' | 'invalid'
        totpConfigured?: boolean
      }> : null)
      .then((status) => {
        if (!status) return
        setIndstocksConfigured(status.indstocksConfigured)
        setIndstocksAuthState(status.authState ?? (status.authenticated ? 'valid' : status.indstocksConfigured ? 'unverified' : 'missing'))
        setTotpConfigured(Boolean(status.totpConfigured))
        if (status.authenticated) {
          setUseMock(false)
          void load()
        }
      })
      .catch(() => undefined)
  }, [load, setUseMock])

  useEffect(() => {
    if (!isPlaying) return
    // Advance at a human-readable pace: one captured snapshot per second (or
    // one simulated minute per second for the illustrative replay).
    const frameCount = useMock ? 375 : Math.max(1, sessionSnapshots.length - 1)
    const progressPerFrame = 1 / frameCount
    const timer = window.setInterval(() => {
      setReplayProgress((progress) => Math.min(1, progress + progressPerFrame))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [isPlaying, useMock, sessionSnapshots.length])

  useEffect(() => {
    if (replayProgress >= 1) setIsPlaying(false)
  }, [replayProgress])

  useEffect(() => {
    if (useMock) return
    const timer = window.setInterval(() => {
      const store = usePositioningStore.getState()
      // Keep the selected replay day loaded. Refreshing without the session
      // silently replaced historical replay rows with the latest session.
      if (!store.loading) void store.load(activeSymbol, selectedSession)
      void fetch('/api/auth/status')
        .then((response) => response.ok ? response.json() as Promise<{ indstocksConfigured: boolean; authState?: 'missing' | 'unverified' | 'valid' | 'invalid'; authenticated: boolean; totpConfigured?: boolean }> : null)
        .then((status) => {
          if (!status) return
          setIndstocksConfigured(status.indstocksConfigured)
          setIndstocksAuthState(status.authState ?? (status.authenticated ? 'valid' : status.indstocksConfigured ? 'unverified' : 'missing'))
          setTotpConfigured(Boolean(status.totpConfigured))
        })
        .catch(() => undefined)
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [useMock, activeSymbol, selectedSession])

  const liveReplayEnabled = useMock || sessionSnapshots.length > 1
  const replayTime = useMock
    ? new Date(0, 0, 0, 9, 15, Math.round(replayProgress * 750) * 30).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    : selectedLiveSnapshot ? new Date(selectedLiveSnapshot.at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '09:15:00'
  const replayEnd = useMock
    ? '15:30:00'
    : sessionSnapshots.length ? new Date(sessionSnapshots[sessionSnapshots.length - 1].at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '15:30:00'
  const displayedReplayTime = editingReplayTime ? manualReplayTime : replayTime
  const [manualHour, manualMinute, manualSecond = 0] = displayedReplayTime.split(':').map(Number)
  const [endHour, endMinute, endSecond = 0] = replayEnd.split(':').map(Number)
  const replayTimeIsValid = /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(displayedReplayTime)
    && manualHour * 3600 + manualMinute * 60 + manualSecond >= 9 * 3600 + 15 * 60
    && manualHour * 3600 + manualMinute * 60 + manualSecond <= endHour * 3600 + endMinute * 60 + endSecond
  const stepReplayInterval = (direction: -1 | 1) => {
    setIsPlaying(false)
    if (useMock) {
      const currentStep = Math.round(replayProgress * 750)
      setReplayProgress(Math.max(0, Math.min(750, currentStep + direction)) / 750)
      return
    }
    const currentAt = Date.parse(sessionSnapshots[replayIndex]?.at ?? '')
    if (!Number.isFinite(currentAt)) return
    const targetAt = currentAt + direction * 30_000
    const firstAllowed = direction > 0 ? replayIndex + 1 : 0
    const lastAllowed = direction < 0 ? replayIndex - 1 : sessionSnapshots.length - 1
    let low = firstAllowed
    let high = lastAllowed
    let insertion = lastAllowed + 1
    while (low <= high) {
      const middle = (low + high) >>> 1
      if (Date.parse(sessionSnapshots[middle]!.at) >= targetAt) { insertion = middle; high = middle - 1 }
      else low = middle + 1
    }
    const candidates = [insertion, insertion - 1].filter((index) => index >= firstAllowed && index <= lastAllowed)
    const nextIndex = candidates.reduce((best, index) =>
      Math.abs(Date.parse(sessionSnapshots[index]!.at) - targetAt) < Math.abs(Date.parse(sessionSnapshots[best]!.at) - targetAt) ? index : best,
    candidates[0] ?? -1)
    if (nextIndex >= 0) setReplayProgress(nextIndex / (sessionSnapshots.length - 1))
  }
  useEffect(() => {
    if (!active || !liveReplayEnabled || isNseEod) return
    const handleReplayShortcut = (event: KeyboardEvent) => {
      const target = event.target
      if (!event.shiftKey || event.altKey || event.ctrlKey || event.metaKey
        || (target instanceof HTMLElement && (target.isContentEditable
          || /^(TEXTAREA|SELECT)$/.test(target.tagName)
          || (target.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'range')))) return
      const key = event.key === 'ArrowLeft' || event.code === 'ArrowLeft' ? 'ArrowLeft'
        : event.key === 'ArrowRight' || event.code === 'ArrowRight' ? 'ArrowRight' : event.key
      if (key === 'ArrowLeft' && (useMock ? replayProgress > 0 : replayIndex > 0)) {
        event.preventDefault()
        stepReplayInterval(-1)
      } else if (key === 'ArrowRight' && (useMock ? replayProgress < 1 : replayIndex < sessionSnapshots.length - 1)) {
        event.preventDefault()
        stepReplayInterval(1)
      }
    }
    window.addEventListener('keydown', handleReplayShortcut)
    return () => window.removeEventListener('keydown', handleReplayShortcut)
  }, [active, liveReplayEnabled, isNseEod, useMock, replayProgress, replayIndex, sessionSnapshots.length, stepReplayInterval])
  const selectReplayTime = (time: string) => {
    const [hour, minute, second = 0] = time.split(':').map(Number)
    if (!Number.isFinite(hour) || !Number.isFinite(minute) || !Number.isFinite(second)) return
    setIsPlaying(false)
    const targetSeconds = hour * 3600 + minute * 60 + second
    if (useMock) {
      setReplayProgress(Math.max(0, Math.min(750, Math.round((targetSeconds - (9 * 3600 + 15 * 60)) / 30))) / 750)
      return
    }
    let nearestIndex = -1
    let nearestDistance = Number.POSITIVE_INFINITY
    sessionSnapshots.forEach((item, index) => {
      const [snapshotHour, snapshotMinute, snapshotSecond] = new Date(item.at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).split(':').map(Number)
      const distance = Math.abs(snapshotHour * 3600 + snapshotMinute * 60 + snapshotSecond - targetSeconds)
      if (distance < nearestDistance) {
        nearestIndex = index
        nearestDistance = distance
      }
    })
    if (nearestIndex >= 0 && sessionSnapshots.length > 1) {
      setReplayProgress(nearestIndex / (sessionSnapshots.length - 1))
    }
  }
  const latestSessionSnapshot = sessionSnapshots.at(-1) ?? null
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
          <div className="instrument-universe-toggle" role="radiogroup" aria-label="Positioning instrument group">
            <button type="button" role="radio" aria-checked={showingIndices} className={showingIndices ? 'active' : ''} onClick={() => {
              setIsPlaying(false); setReplayProgress(1); setRequestedSession(''); setComparisonWindow('open')
              setActiveSymbol('NIFTY'); setUseMock(false)
            }}>Indices</button>
            <button type="button" role="radio" aria-checked={!showingIndices} className={!showingIndices ? 'active' : ''} onClick={() => {
              setIsPlaying(false); setReplayProgress(1); setRequestedSession(''); setComparisonWindow('open')
              setActiveSymbol('RELIANCE'); setUseMock(false)
            }}>Stocks</button>
          </div>
          <label className="index-select-label">{showingIndices ? 'Index' : 'Stock'}
            <select aria-label={`Positioning ${showingIndices ? 'index' : 'stock'}`} value={activeSymbol} onChange={(event) => {
              if (!isInstrumentSymbol(event.target.value)) return
              const symbol = event.target.value
              setIsPlaying(false)
              setReplayProgress(1)
              setRequestedSession('')
              setComparisonWindow('open')
              setActiveSymbol(symbol)
              setUseMock(false)
            }}>
              {symbolOptions.map((symbol) => <option key={symbol} value={symbol}>{INSTRUMENT_LABELS[symbol]}</option>)}
            </select>
          </label>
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
                if (e.target.checked && activeSymbol !== 'NIFTY') setActiveSymbol('NIFTY')
                setUseMock(e.target.checked)
                setComparisonWindow('open')
                setReplayProgress(1)
                setIsPlaying(false)
                void load(e.target.checked ? 'NIFTY' : activeSymbol)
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

          {isIndexSymbol(activeSymbol) && <label className="nse-import-btn">
            {nseImporting ? 'Importing NSE…' : 'Import NSE CSV'}
            <input type="file" accept=".csv,text/csv" multiple disabled={nseImporting} onChange={(event) => {
              void importNseFiles(event.currentTarget.files)
              event.currentTarget.value = ''
            }} />
          </label>}
          <button className="refresh-btn" onClick={() => void load(activeSymbol, selectedSession)} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>

          <button
            className={`connect-btn ${alertsEnabled ? 'connected' : ''}`}
            onClick={() => void togglePositioningAlerts()}
            type="button"
            title="Show a desktop notification when the golden strike changes in the OI-change metric for live NIFTY or SENSEX. Keep Hedgewall open."
          >
            {alertsEnabled ? 'Golden OI alerts on' : 'Enable golden OI alerts'}
          </button>

          {availableExpiries.length > 1 && ['NIFTY', 'SENSEX'].includes(activeSymbol) && <label className="index-select-label">Expiry
            <select aria-label="Positioning expiry" value={activeExpiry || availableExpiries[0]} onChange={(event) => {
              setIsPlaying(false); setReplayProgress(1); setRequestedSession(''); setActiveExpiry(event.target.value)
            }}>{availableExpiries.map((expiry) => <option key={expiry} value={expiry}>{expiry}</option>)}</select>
          </label>}
          {lastRefreshed && (
            <span className="last-refreshed">
              {lastRefreshed.toLocaleTimeString('en-IN')}
            </span>
          )}
        </div>
      </div>
      {alertMessage && <div className="token-feedback" role="status">{alertMessage}</div>}

      {showTokenSettings && (
        <form className="token-settings-panel" onSubmit={(event) => void (authMode === 'totp' ? setupIndstocksTotp(event) : saveIndstocksToken(event))}>
          <div className="token-settings-copy">
            <strong>{authMode === 'totp' ? 'Automatic token generation' : 'INDstocks access token'}</strong>
            <span>{authMode === 'totp' ? 'Enable TOTP on INDstocks first. The secret is shown once there; enter it here to store it locally.' : indstocksAuthState === 'invalid' ? 'The saved token was rejected. Paste a fresh token to reconnect.' : 'Paste a current token. We’ll validate it before saving.'}</span>
          </div>
          {authMode === 'manual' ? <div className="token-input-row">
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
          </div> : <div className="token-input-row totp-input-row">
            <input aria-label="INDstocks Client ID" autoComplete="off" spellCheck={false} value={totpClientId} onChange={(event) => setTotpClientId(event.target.value)} placeholder="Client ID" />
            <input aria-label="INDstocks MPIN" autoComplete="off" type="password" value={totpMpin} onChange={(event) => setTotpMpin(event.target.value)} placeholder="MPIN" />
            <input aria-label="INDstocks TOTP secret" autoComplete="off" spellCheck={false} type="password" value={totpSecret} onChange={(event) => setTotpSecret(event.target.value)} placeholder="Base32 TOTP secret" />
            <button className="refresh-btn" type="submit" disabled={tokenSaving || !totpClientId.trim() || !totpMpin.trim() || !totpSecret.trim()}>
              {tokenSaving ? 'Connecting…' : 'Set up TOTP'}
            </button>
          </div>}
          <div className={`token-feedback ${indstocksAuthState === 'invalid' ? 'error' : ''}`} aria-live="polite">
            {tokenMessage || (authMode === 'totp'
              ? `Credentials are sent only to this local API and saved in .env.local (file permissions 600). ${totpConfigured ? 'Automatic generation is already configured; entering new details replaces it.' : 'The TOTP enrollment itself must be completed on the INDstocks website.'}`
              : 'Stored locally in .env.local; the token is never saved in browser storage.')}
          </div>
          <div className="token-mode-actions">
            <button className="token-secondary-btn" type="button" onClick={() => { setAuthMode(authMode === 'manual' ? 'totp' : 'manual'); setTokenMessage('') }}>
              {authMode === 'manual' ? (totpConfigured ? 'Update automatic token setup' : 'Set up TOTP for automatic tokens') : 'Use a pasted access token'}
            </button>
            <button className="token-secondary-btn" type="button" onClick={() => setShowTokenSettings(false)}>Close</button>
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
          {!isNseEod ? <label className="replay-time-control"><span>Go to</span><input
            className="replay-time-picker"
            aria-label="Select replay time"
            type="text"
            inputMode="numeric"
            maxLength={8}
            placeholder="HH:MM:SS"
            value={displayedReplayTime}
            disabled={!liveReplayEnabled}
            onFocus={() => {
              setManualReplayTime(replayTime)
              setEditingReplayTime(true)
            }}
            onChange={(event) => setManualReplayTime(event.target.value)}
            onBlur={() => setEditingReplayTime(false)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && replayTimeIsValid) {
                event.preventDefault()
                selectReplayTime(displayedReplayTime)
                setEditingReplayTime(false)
              }
            }}
            title={`Enter a time between 09:15:00 and ${replayEnd}`}
          /><button type="button" className="replay-time-submit" disabled={!liveReplayEnabled || !replayTimeIsValid} onMouseDown={(event) => event.preventDefault()} onClick={() => { selectReplayTime(displayedReplayTime); setEditingReplayTime(false) }}>Go</button></label> : <span className="replay-time">{replayTime}</span>}
        </div>
        {!useMock && sessionDays.length > 1 && (
          <select
            className="replay-session-select"
            aria-label="Replay session day"
            value={selectedSession}
            onChange={(event) => {
              const nextSession = event.target.value
              setRequestedSession(nextSession)
              setReplayProgress(1)
              setIsPlaying(false)
              void load(activeSymbol, nextSession)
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
        <button
          className="replay-step"
          type="button"
          aria-label="Step replay back 30 seconds"
          title="Step back 30 seconds"
          disabled={!liveReplayEnabled || isNseEod || (useMock ? replayProgress <= 0 : replayIndex <= 0)}
          onClick={() => stepReplayInterval(-1)}
        >−30s</button>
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
        <button
          className="replay-step"
          type="button"
          aria-label="Step replay forward 30 seconds"
          title="Step forward 30 seconds"
          disabled={!liveReplayEnabled || isNseEod || (useMock ? replayProgress >= 1 : replayIndex >= sessionSnapshots.length - 1)}
          onClick={() => stepReplayInterval(1)}
        >+30s</button>
        <span className="replay-end">{replayEnd}</span>
        <span className="replay-note">Shift + ←/→ · step 30 sec</span>
        {!useMock && <span className="replay-note">{isNseEod ? `${sessionSnapshots.length} NSE EOD snapshot${sessionSnapshots.length === 1 ? '' : 's'}` : sessionSnapshots.length > 1 ? `${sessionSnapshots.length} saved snapshots` : 'Backend recorder runs until 15:40 IST on trading days'}</span>}
      </div>

      <div className={`data-status-strip ${liveDataState}`}>
        <strong>{liveDataLabel}</strong>
        {!useMock && latestSessionSnapshot && <>
          <span>Latest capture {indiaTime(latestSessionSnapshot.at)} IST</span>
          <span>{new Set(latestSessionSnapshot.legs.map(({ strike }) => strike)).size} strikes · {latestSessionSnapshot.legs.length} legs</span>
          {selectedExpiry && <span className={expiryRolled ? 'expiry-rollover' : ''}>{expiryRolled ? 'Expiry rollover' : 'Expiry'} · {selectedExpiry}{expiryRolled ? ` (previous ${previousSessionExpiry})` : ''}</span>}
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
          >{trueOpeningSnapshot ? 'Since open' : 'Since first capture'}</button>
          <button
            className={comparisonWindow === 'previous_close' ? 'active' : ''}
            onClick={() => setComparisonWindow('previous_close')}
            disabled={!previousCloseAvailable}
            title={previousCloseAvailable ? `Compare with saved ${previousSessionDate} close snapshot at ${indiaTime(previousCloseSnapshot!.at)} IST` : 'A prior-session closing snapshot with matching option legs is unavailable'}
          >Previous close</button>
          {([1, 5, 15, 30] as const).map((minutes) => {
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

      {!useMock && !isNseEod && sessionSnapshots.length > 1 && <SurgeOverlayControls instrument={activeSymbol} showFlowSurges={showFlowSurges} showDeltaRocSurges={showDeltaRocSurges} onShowFlowSurgesChange={updateShowFlowSurges} onShowDeltaRocSurgesChange={updateShowDeltaRocSurges} />}

      {!useMock && !isNseEod && sessionSnapshots.length > 1 && (
        <CollapsiblePanel title="Positioning across timeframes" storageKey="timeframes"><TimeframeOverview
          snapshots={sessionSnapshots}
          previousCloseSnapshot={previousCloseSnapshot}
          activeIndex={replayIndex}
          sinceOpenFlows={sinceOpenFlowSeries}
          selectedWindow={comparisonWindow}
          openingBaselineLabel={openingBaselineLabel}
          onSelectWindow={setComparisonWindow}
        /></CollapsiblePanel>
      )}

      {!useMock && !isNseEod && sessionSnapshots.length > 1 && (
        <CollapsiblePanel title="Positioning signal research" storageKey="signal-research"><SignalResearchPanel snapshots={sessionSnapshots} activeIndex={replayIndex} sinceOpenFlows={sinceOpenFlowSeries} symbol={INSTRUMENT_LABELS[activeSymbol]} /></CollapsiblePanel>
      )}

      {!useMock && !isNseEod && sessionSnapshots.length > 1 && (
        <CollapsiblePanel title="Positioning timeline" storageKey="timeline"><PositioningTimeline
          snapshots={sessionSnapshots}
          previousCloseSnapshot={previousCloseSnapshot}
          activeIndex={replayIndex}
          symbol={INSTRUMENT_LABELS[activeSymbol]}
          instrument={activeSymbol}
          selectedWindow={comparisonWindow}
          openingBaselineLabel={openingBaselineLabel}
          onSelectWindow={setComparisonWindow}
          showFlowSurges={showFlowSurges}
          showDeltaRocSurges={showDeltaRocSurges}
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
            ? openingBaselineAvailable ? `State is current OI; total flow compares with the ${openingBaselineLabel}; initiated delta uses the original premium-change classifier (OI change plus option premium direction). Gaps over 2 minutes are skipped.` : 'No capture is available for the selected session baseline.'
            : comparisonWindow === 'previous_close'
              ? previousCloseAvailable ? `Flow and initiated readings compare with the saved ${previousSessionDate} close snapshot at ${indiaTime(previousCloseSnapshot!.at)} IST${selectedLiveSnapshot?.expiry && previousCloseSnapshot?.expiry ? ` · expiry ${selectedLiveSnapshot.expiry}` : ' · expiry was not recorded, so rollover cannot be ruled out'}. ${previousCloseMatchedLegs} of ${selectedLiveSnapshot?.legs.length ?? 0} current option legs matched.` : 'Previous-close comparison is unavailable: no compatible saved prior-session close snapshot or matching option legs.'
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
              freshFlow={freshFlowRead}
            /></CollapsiblePanel>
          ) : (
            <CollapsiblePanel title="Current positioning state" storageKey="verdict"><div className="live-state-card">
              <span className="live-pill">{isNseEod ? 'EOD' : selectedSession === indiaDate(new Date().toISOString()) ? 'LIVE' : 'REPLAY'} · {isNseEod ? 'NSE' : 'INDSTOCKS'}</span>
              <div><strong>Current positioning state</strong><span> {formatCr(displaySnapshot.summary.stateCr)} Cr · OI-weighted delta at {displaySnapshot.spot.toLocaleString('en-IN')}</span></div>
              <small>{comparisonWindow === 'open'
                ? 'Overall initiated direction is unavailable before the opening comparison point.'
                : comparisonWindow === 'previous_close'
                  ? 'Overall initiated direction is unavailable without a compatible previous-close option chain.'
                  : 'Overall initiated direction is unavailable without an earlier snapshot with matching option legs.'}</small>
            </div></CollapsiblePanel>
          )}

      {!useMock && !isNseEod && <CollapsiblePanel title="Price and positioning confirmation" storageKey="confirmation"><ConfirmationPanel history={sessionSnapshots} activeIndex={replayIndex} sinceOpenFlows={sinceOpenFlowSeries} symbol={INSTRUMENT_LABELS[activeSymbol]} instrument={activeSymbol} showFlowSurges={showFlowSurges} showDeltaRocSurges={showDeltaRocSurges} onSelectIndex={(index) => { setIsPlaying(false); setReplayProgress(index / Math.max(1, sessionSnapshots.length - 1)) }} onStepReplayMinute={stepReplayInterval} canStepBack={liveReplayEnabled && replayIndex > 0} canStepForward={liveReplayEnabled && replayIndex < sessionSnapshots.length - 1} /></CollapsiblePanel>}

      {!useMock && !isNseEod && sessionSnapshots.length > 1 && <CollapsiblePanel title="Price × delta" storageKey="price-delta"><PriceDeltaDashboard history={sessionSnapshots} activeIndex={replayIndex} symbol={INSTRUMENT_LABELS[activeSymbol]} onSelectIndex={(index) => {
        setIsPlaying(false)
        setReplayProgress(index / Math.max(1, sessionSnapshots.length - 1))
      }} /></CollapsiblePanel>}

          <CollapsiblePanel title={view === 'table' ? 'Positioning summary table' : 'Positioning buildup chart'} storageKey="main-visualization">{view === 'table' ? (
            <SummaryTable summary={displaySnapshot.summary} verdict={displaySnapshot.verdict} hasComparisonBaseline={hasComparisonBaseline} accumulateSinceOpen={comparisonWindow === 'open'} />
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
          {!useMock && activeSymbol === 'NIFTY' && !isNseEod && selectedSession === today && selectedLiveSnapshot === latestSessionSnapshot && ['fresh', 'delayed'].includes(liveDataState) && <CollapsiblePanel title="Paper-trade journal" storageKey="paper-journal"><PaperJournal spot={displaySnapshot.spot} initiatedDeltaCr={sinceOpenTradeRead.initiatedCr} readCoverage={sinceOpenTradeRead.readPct} hasBaseline={openingBaselineAvailable} legs={selectedLiveSnapshot.legs} quoteAt={selectedLiveSnapshot.at} /></CollapsiblePanel>}
        </>
      )}
    </div>
  )
}
