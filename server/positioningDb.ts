import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RawOptionLeg } from '../src/types/options.js'
import type { PaperTrade, PaperSide, PaperThesis } from '../src/types/paperTrade.js'
import type { IronFlyState } from '../src/types/ironfly.js'
import type { OneWayFlowCandidate } from '../src/engine/oneWayFlow.js'
import { buildOiWallHistory, type OIWallFrame, type OIWallPoint } from '../src/engine/oiWalls.js'
import { buildSinceOpenFlowSeries } from '../src/engine/sinceOpenFlow.js'
import { isNseTradingDay } from '../src/utils/nseCalendar.js'
import { isInstrumentSymbol, MULTI_INDEX_CAPTURE_START_DATE, type InstrumentSymbol } from '../src/types/market.js'

const RETAINED_TRADING_SESSIONS = 5
const OI_WALL_HISTORY_CACHE_VERSION = 5

export interface StoredQuoteSnapshot {
  at: string
  spot: number
  futuresPrice?: number | null
  legs: RawOptionLeg[]
  expiry?: string
  source?: 'indstocks' | 'nse_eod'
  symbol?: InstrumentSymbol
}

export interface OneWaySetupEvent extends OneWayFlowCandidate {
  eventKey: string
  sessionDate: string
  firstSeenAt: string
  lastSeenAt: string
  observedCount: number
  alertAt: string | null
  alertAtEstimated: boolean
}

const dbPath = resolve(process.env.POSITIONING_DB_PATH ?? 'data/positioning.sqlite')
mkdirSync(dirname(dbPath), { recursive: true })
const db = new DatabaseSync(dbPath)
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS quote_snapshots (
    at TEXT NOT NULL,
    session_date TEXT NOT NULL,
    spot REAL NOT NULL,
    legs_json TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'indstocks',
    symbol TEXT NOT NULL DEFAULT 'NIFTY',
    expiry TEXT NOT NULL DEFAULT '',
    futures_price REAL,
    revision INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (symbol, at)
  );
  CREATE TABLE IF NOT EXISTS paper_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    thesis TEXT NOT NULL,
    side TEXT NOT NULL,
    strike REAL NOT NULL,
    expiry TEXT NOT NULL,
    entry_premium REAL NOT NULL,
    quantity INTEGER NOT NULL,
    exit_premium REAL,
    notes TEXT NOT NULL DEFAULT '',
    closed_at TEXT,
    spot_at_entry REAL NOT NULL DEFAULT 0,
    initiated_delta_cr REAL NOT NULL DEFAULT 0,
    read_coverage REAL NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS ironfly_state (
    state_id INTEGER PRIMARY KEY CHECK (state_id = 1),
    settings_json TEXT NOT NULL,
    trade_json TEXT,
    history_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_notifications (
    alert_key TEXT PRIMARY KEY,
    tab TEXT NOT NULL CHECK (tab IN ('positioning', 'ironfly', 'flowsurge')),
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    dismissed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS flow_surge_events (
    event_key TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    session_date TEXT NOT NULL,
    event_at TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('bullish', 'bearish')),
    expiry TEXT NOT NULL,
    spot REAL NOT NULL,
    five_minute_cr REAL NOT NULL,
    prior_five_minute_cr REAL NOT NULL,
    fifteen_minute_cr REAL NOT NULL,
    read_pct REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS one_way_setup_events (
    event_key TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    session_date TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('bullish', 'bearish')),
    setup_type TEXT NOT NULL DEFAULT 'trend' CHECK (setup_type IN ('trend', 'rollover')),
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    observed_count INTEGER NOT NULL,
    spot REAL NOT NULL,
    net_delta_since_open_cr REAL NOT NULL,
    net_delta_15m_cr REAL NOT NULL,
    net_delta_5m_cr REAL NOT NULL,
    one_way_pct REAL NOT NULL,
    aligned_intervals INTEGER NOT NULL,
    measured_intervals INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS one_way_setup_backfills (
    session_date TEXT PRIMARY KEY,
    completed_at TEXT NOT NULL,
    snapshots_count INTEGER NOT NULL,
    signal_count INTEGER NOT NULL
  );
`)
const oneWayEventColumns = db.prepare('PRAGMA table_info(one_way_setup_events)').all() as Array<{ name: string }>
if (!oneWayEventColumns.some(({ name }) => name === 'setup_type')) db.exec("ALTER TABLE one_way_setup_events ADD COLUMN setup_type TEXT NOT NULL DEFAULT 'trend'")
if (!oneWayEventColumns.some(({ name }) => name === 'alert_at')) db.exec('ALTER TABLE one_way_setup_events ADD COLUMN alert_at TEXT')
if (!oneWayEventColumns.some(({ name }) => name === 'alert_at_estimated')) db.exec('ALTER TABLE one_way_setup_events ADD COLUMN alert_at_estimated INTEGER NOT NULL DEFAULT 0')
const snapshotColumns = db.prepare('PRAGMA table_info(quote_snapshots)').all() as Array<{ name: string }>
if (!snapshotColumns.some(({ name }) => name === 'futures_price')) db.exec('ALTER TABLE quote_snapshots ADD COLUMN futures_price REAL')
if (!snapshotColumns.some(({ name }) => name === 'source')) {
  db.exec("ALTER TABLE quote_snapshots ADD COLUMN source TEXT NOT NULL DEFAULT 'indstocks'")
}
if (!snapshotColumns.some(({ name }) => name === 'symbol')) {
  // Before multi-index capture was added, unlabelled rows were NIFTY. On the
  // rollout day the old server continued writing all indices into the
  // timestamp-only table, so keep those ambiguous rows for recovery instead
  // of assigning them to NIFTY.
  const legacyTables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(({ name }) => name))
  let legacyTable = 'quote_snapshots_legacy_unassigned'
  let suffix = 1
  while (legacyTables.has(legacyTable)) {
    legacyTable = `quote_snapshots_legacy_unassigned_${suffix}`
    suffix += 1
  }
  db.exec(`
    DROP INDEX IF EXISTS quote_snapshots_session_at;
    ALTER TABLE quote_snapshots RENAME TO ${legacyTable};
    CREATE TABLE quote_snapshots (
      at TEXT NOT NULL, session_date TEXT NOT NULL, spot REAL NOT NULL,
      legs_json TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'indstocks',
      symbol TEXT NOT NULL DEFAULT 'NIFTY', futures_price REAL, revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (symbol, at)
    );
    INSERT INTO quote_snapshots (at, session_date, spot, legs_json, source, symbol)
      SELECT at, session_date, spot, legs_json, source, 'NIFTY'
      FROM ${legacyTable}
      WHERE session_date < '${MULTI_INDEX_CAPTURE_START_DATE}';
  `)
}
if (!(db.prepare('PRAGMA table_info(quote_snapshots)').all() as Array<{ name: string }>).some(({ name }) => name === 'expiry')) {
  db.exec('ALTER TABLE quote_snapshots ADD COLUMN expiry TEXT')
}
// One capture timestamp can now contain both the current and next expiry.
// Upgrade the former (symbol, at) key without dropping retained history.
const quotePk = db.prepare('PRAGMA table_info(quote_snapshots)').all() as Array<{ name: string; pk: number }>
if (!quotePk.some(({ name, pk }) => name === 'expiry' && pk > 0)) {
  db.exec(`
    BEGIN;
    DROP INDEX IF EXISTS quote_snapshots_session_at;
    ALTER TABLE quote_snapshots RENAME TO quote_snapshots_single_expiry;
    CREATE TABLE quote_snapshots (
      at TEXT NOT NULL, session_date TEXT NOT NULL, spot REAL NOT NULL,
      legs_json TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'indstocks',
      symbol TEXT NOT NULL DEFAULT 'NIFTY', expiry TEXT NOT NULL DEFAULT '', futures_price REAL,
      revision INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (symbol, at, expiry)
    );
    INSERT INTO quote_snapshots (at, session_date, spot, legs_json, source, symbol, expiry, futures_price)
      SELECT at, session_date, spot, legs_json, source, symbol, COALESCE(expiry, ''), futures_price
      FROM quote_snapshots_single_expiry;
    DROP TABLE quote_snapshots_single_expiry;
    COMMIT;
  `)
}
if (!(db.prepare('PRAGMA table_info(quote_snapshots)').all() as Array<{ name: string }>).some(({ name }) => name === 'revision')) db.exec('ALTER TABLE quote_snapshots ADD COLUMN revision INTEGER NOT NULL DEFAULT 0')
db.exec(`CREATE TABLE IF NOT EXISTS oi_wall_history_cache (
  symbol TEXT NOT NULL, expiry TEXT NOT NULL, session_date TEXT NOT NULL,
  ignore_opening_five INTEGER NOT NULL, source_revision INTEGER NOT NULL,
  algorithm_version INTEGER NOT NULL DEFAULT 1,
  history_json TEXT NOT NULL, flow_json TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (symbol, expiry, session_date, ignore_opening_five)
)`)
if (!(db.prepare('PRAGMA table_info(oi_wall_history_cache)').all() as Array<{ name: string }>).some(({ name }) => name === 'algorithm_version')) db.exec('ALTER TABLE oi_wall_history_cache ADD COLUMN algorithm_version INTEGER NOT NULL DEFAULT 1')
if (!(db.prepare('PRAGMA table_info(app_notifications)').all() as Array<{ name: string }>).some(({ name }) => name === 'instrument')) {
  db.exec('ALTER TABLE app_notifications ADD COLUMN instrument TEXT')
}
const notificationTableSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'app_notifications'").get() as { sql: string } | undefined)?.sql ?? ''
if (!notificationTableSql.includes("'flowsurge'")) {
  db.exec(`
    BEGIN;
    CREATE TABLE app_notifications_next (
      alert_key TEXT PRIMARY KEY,
      tab TEXT NOT NULL CHECK (tab IN ('positioning', 'ironfly', 'flowsurge')),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      dismissed_at TEXT,
      instrument TEXT
    );
    INSERT INTO app_notifications_next (alert_key, tab, title, body, created_at, dismissed_at, instrument)
      SELECT alert_key, tab, title, body, created_at, dismissed_at, instrument FROM app_notifications;
    DROP TABLE app_notifications;
    ALTER TABLE app_notifications_next RENAME TO app_notifications;
    COMMIT;
  `)
}
// Keep only OI-change golden-strike alerts for NIFTY and SENSEX.
db.prepare(`DELETE FROM app_notifications
  WHERE NOT (alert_key LIKE 'golden-strike:%' AND alert_key LIKE '%:oi-change:%'
    AND tab = 'positioning' AND instrument IN ('NIFTY', 'SENSEX'))`).run()
db.exec('CREATE INDEX IF NOT EXISTS quote_snapshots_session_at ON quote_snapshots(symbol, session_date, at)')
db.exec('CREATE INDEX IF NOT EXISTS quote_snapshots_expiry_session_at ON quote_snapshots(symbol, expiry, session_date, at)')
db.exec('CREATE INDEX IF NOT EXISTS one_way_setup_session_first_seen ON one_way_setup_events(session_date, first_seen_at DESC)')
const paperColumns = db.prepare('PRAGMA table_info(paper_trades)').all() as Array<{ name: string }>
if (!paperColumns.some(({ name }) => name === 'spot_at_entry')) db.exec('ALTER TABLE paper_trades ADD COLUMN spot_at_entry REAL NOT NULL DEFAULT 0')
if (!paperColumns.some(({ name }) => name === 'initiated_delta_cr')) db.exec('ALTER TABLE paper_trades ADD COLUMN initiated_delta_cr REAL NOT NULL DEFAULT 0')
if (!paperColumns.some(({ name }) => name === 'read_coverage')) db.exec('ALTER TABLE paper_trades ADD COLUMN read_coverage REAL NOT NULL DEFAULT 0')

function indiaDate(at: string): string {
  return new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

export function saveQuoteSnapshot(snapshot: StoredQuoteSnapshot, symbol: InstrumentSymbol = snapshot.symbol ?? 'NIFTY', dedupeIntervalMs = 30_000): void {
  const dedupeIntervalSeconds = Math.max(1, Math.floor(dedupeIntervalMs / 1000))
  const timeBucket = Math.floor(Date.parse(snapshot.at) / dedupeIntervalMs)
  const expiry = snapshot.expiry ?? ''
  const existing = db.prepare("SELECT at FROM quote_snapshots WHERE symbol = ? AND expiry = ? AND CAST(strftime('%s', at) AS INTEGER) / ? = ?").get(symbol, expiry, dedupeIntervalSeconds, timeBucket) as { at: string } | undefined
  const at = existing?.at ?? snapshot.at
  const revision = Number((db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM quote_snapshots WHERE symbol = ? AND expiry = ?').get(symbol, expiry) as { revision: number }).revision) + 1
  db.prepare(`
    INSERT INTO quote_snapshots (at, session_date, spot, legs_json, source, symbol, expiry, futures_price, revision)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, at, expiry) DO UPDATE SET
      session_date = excluded.session_date,
      spot = excluded.spot,
      legs_json = excluded.legs_json,
      source = excluded.source,
      expiry = excluded.expiry,
      futures_price = COALESCE(excluded.futures_price, quote_snapshots.futures_price),
      revision = excluded.revision
  `).run(at, indiaDate(at), snapshot.spot, JSON.stringify(snapshot.legs), snapshot.source ?? 'indstocks', symbol, expiry,
    snapshot.futuresPrice != null && Number.isFinite(snapshot.futuresPrice) ? snapshot.futuresPrice : null, revision)
  pruneOldSessions(symbol)
}

export function getQuoteSnapshots(symbol: InstrumentSymbol = 'NIFTY', expiry?: string): StoredQuoteSnapshot[] {
  const sessionDates = getRetainedSessionDates(symbol)
  if (!sessionDates.length) return []
  const placeholders = sessionDates.map(() => '?').join(', ')
  const rows = db.prepare(`
    SELECT at, spot, legs_json, source, symbol, expiry, futures_price FROM quote_snapshots
    WHERE symbol = ? AND session_date IN (${placeholders}) AND (? IS NULL OR expiry = ?)
    ORDER BY at ASC
  `).all(symbol, ...sessionDates, expiry ?? null, expiry ?? null) as Array<{ at: string; spot: number; legs_json: string; source: 'indstocks' | 'nse_eod'; symbol: InstrumentSymbol; expiry: string | null; futures_price: number | null }>
  return rows.map((row) => ({
    at: row.at,
    spot: row.spot,
    futuresPrice: row.futures_price,
    legs: JSON.parse(row.legs_json) as RawOptionLeg[],
    ...(row.expiry ? { expiry: row.expiry } : {}),
    source: row.source, symbol: row.symbol,
  }))
}

export function getQuoteSnapshotsSince(symbol: InstrumentSymbol, since: string, expiry?: string): StoredQuoteSnapshot[] {
  const sessionDates = getRetainedSessionDates(symbol)
  if (!sessionDates.length) return []
  const placeholders = sessionDates.map(() => '?').join(', ')
  const rows = db.prepare(`
    SELECT at, spot, legs_json, source, symbol, expiry, futures_price FROM quote_snapshots
    WHERE symbol = ? AND at >= ? AND session_date IN (${placeholders}) AND (? IS NULL OR expiry = ?)
    ORDER BY at ASC
  `).all(symbol, since, ...sessionDates, expiry ?? null, expiry ?? null) as Array<{ at: string; spot: number; legs_json: string; source: 'indstocks' | 'nse_eod'; symbol: InstrumentSymbol; expiry: string | null; futures_price: number | null }>
  return rows.map((row) => ({
    at: row.at,
    spot: row.spot,
    futuresPrice: row.futures_price,
    legs: JSON.parse(row.legs_json) as RawOptionLeg[],
    ...(row.expiry ? { expiry: row.expiry } : {}),
    source: row.source,
    symbol: row.symbol,
  }))
}

export function getQuoteSnapshotsForSession(symbol: InstrumentSymbol, sessionDate: string, since?: string, expiry?: string): StoredQuoteSnapshot[] {
  const rows = db.prepare(`SELECT at, spot, legs_json, source, symbol, expiry, futures_price FROM quote_snapshots
    WHERE symbol = ? AND session_date = ? AND (? IS NULL OR at >= ?) AND (? IS NULL OR expiry = ?) ORDER BY at ASC`).all(symbol, sessionDate, since ?? null, since ?? null, expiry ?? null, expiry ?? null) as Array<{
      at: string; spot: number; legs_json: string; source: 'indstocks' | 'nse_eod'; symbol: InstrumentSymbol; expiry: string | null; futures_price: number | null
    }>
  return rows.map((row) => ({
    at: row.at, spot: row.spot, futuresPrice: row.futures_price, legs: JSON.parse(row.legs_json) as RawOptionLeg[],
    ...(row.expiry ? { expiry: row.expiry } : {}), source: row.source, symbol: row.symbol,
  }))
}

export function getQuoteSnapshotExpiries(symbol: InstrumentSymbol, sessionDate?: string): string[] {
  const rows = sessionDate
    ? db.prepare("SELECT DISTINCT expiry FROM quote_snapshots WHERE symbol = ? AND session_date = ? AND expiry <> '' ORDER BY expiry ASC").all(symbol, sessionDate)
    : db.prepare("SELECT DISTINCT expiry FROM quote_snapshots WHERE symbol = ? AND expiry <> '' ORDER BY expiry ASC").all(symbol)
  return (rows as Array<{ expiry: string }>).map(({ expiry }) => expiry)
}

export function getQuoteSnapshotSessionDates(symbol?: InstrumentSymbol): string[] {
  const rows = symbol
    ? db.prepare('SELECT DISTINCT session_date FROM quote_snapshots WHERE symbol = ? ORDER BY session_date DESC').all(symbol) as Array<{ session_date: string }>
    : db.prepare('SELECT DISTINCT session_date FROM quote_snapshots ORDER BY session_date DESC').all() as Array<{ session_date: string }>
  return rows
    .map(({ session_date }) => session_date).filter((day) => isNseTradingDay(`${day}T12:00:00+05:30`))
}

function mapOneWaySetupEvent(row: Record<string, unknown>): OneWaySetupEvent {
  return {
    eventKey: String(row.event_key), symbol: row.symbol as InstrumentSymbol,
    sessionDate: String(row.session_date), direction: row.direction as OneWaySetupEvent['direction'],
    setupType: row.setup_type as OneWaySetupEvent['setupType'],
    firstSeenAt: String(row.first_seen_at), lastSeenAt: String(row.last_seen_at), observedCount: Number(row.observed_count),
    alertAt: row.alert_at == null ? null : String(row.alert_at), alertAtEstimated: Number(row.alert_at_estimated) === 1,
    at: String(row.last_seen_at), spot: Number(row.spot),
    netDeltaSinceOpenCr: Number(row.net_delta_since_open_cr), netDelta15mCr: Number(row.net_delta_15m_cr),
    netDelta5mCr: Number(row.net_delta_5m_cr), oneWayPct: Number(row.one_way_pct),
    alignedIntervals: Number(row.aligned_intervals), measuredIntervals: Number(row.measured_intervals),
  }
}

function pruneOneWaySetupEvents(): void {
  const retainedDates = getQuoteSnapshotSessionDates().slice(0, RETAINED_TRADING_SESSIONS)
  if (!retainedDates.length) return
  const placeholders = retainedDates.map(() => '?').join(', ')
  db.prepare(`DELETE FROM one_way_setup_events WHERE session_date NOT IN (${placeholders})`).run(...retainedDates)
  db.prepare(`DELETE FROM one_way_setup_backfills WHERE session_date NOT IN (${placeholders})`).run(...retainedDates)
}

/** Deduplicate a continuous same-direction setup into one episode with observation counts. */
export function recordOneWaySetupObservation(sessionDate: string, candidate: OneWayFlowCandidate, alertAt: string | null = candidate.at): { event: OneWaySetupEvent; created: boolean } {
  const previous = db.prepare(`SELECT * FROM one_way_setup_events
    WHERE symbol = ? AND session_date = ? AND direction = ? AND setup_type = ? ORDER BY last_seen_at DESC LIMIT 1`)
    .get(candidate.symbol, sessionDate, candidate.direction, candidate.setupType) as Record<string, unknown> | undefined
  const currentAt = Date.parse(candidate.at)
  const previousAt = previous ? Date.parse(String(previous.last_seen_at)) : Number.NaN
  if (previous && currentAt === previousAt) return { event: mapOneWaySetupEvent(previous), created: false }

  const sameEpisode = previous && currentAt > previousAt && currentAt - previousAt <= 2 * 60_000
  if (sameEpisode) {
    db.prepare(`UPDATE one_way_setup_events SET last_seen_at = ?, observed_count = observed_count + 1,
      spot = ?, net_delta_since_open_cr = ?, net_delta_15m_cr = ?, net_delta_5m_cr = ?, one_way_pct = ?,
      aligned_intervals = ?, measured_intervals = ? WHERE event_key = ?`)
      .run(candidate.at, candidate.spot, candidate.netDeltaSinceOpenCr, candidate.netDelta15mCr, candidate.netDelta5mCr,
        candidate.oneWayPct, candidate.alignedIntervals, candidate.measuredIntervals, String(previous.event_key))
    const updated = db.prepare('SELECT * FROM one_way_setup_events WHERE event_key = ?').get(String(previous.event_key)) as Record<string, unknown>
    return { event: mapOneWaySetupEvent(updated), created: false }
  }

  const eventKey = `one-way-setup:${sessionDate}:${candidate.symbol}:${candidate.direction}:${candidate.setupType}:${candidate.at}`
  db.prepare(`INSERT INTO one_way_setup_events
    (event_key, symbol, session_date, direction, setup_type, first_seen_at, last_seen_at, observed_count, spot,
      net_delta_since_open_cr, net_delta_15m_cr, net_delta_5m_cr, one_way_pct, aligned_intervals, measured_intervals, alert_at, alert_at_estimated)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 0)`)
    .run(eventKey, candidate.symbol, sessionDate, candidate.direction, candidate.setupType, candidate.at, candidate.at, candidate.spot,
      candidate.netDeltaSinceOpenCr, candidate.netDelta15mCr, candidate.netDelta5mCr, candidate.oneWayPct,
      candidate.alignedIntervals, candidate.measuredIntervals, alertAt)
  pruneOneWaySetupEvents()
  const created = db.prepare('SELECT * FROM one_way_setup_events WHERE event_key = ?').get(eventKey) as Record<string, unknown>
  return { event: mapOneWaySetupEvent(created), created: true }
}

export function setOneWaySetupEstimatedAlertTime(eventKey: string, alertAt: string | null): void {
  db.prepare('UPDATE one_way_setup_events SET alert_at = ?, alert_at_estimated = 1 WHERE event_key = ?').run(alertAt, eventKey)
}

export function getOneWaySetupHistory(sessionDate?: string): OneWaySetupEvent[] {
  if (sessionDate) {
    return (db.prepare('SELECT * FROM one_way_setup_events WHERE session_date = ? ORDER BY first_seen_at DESC').all(sessionDate) as Array<Record<string, unknown>>).map(mapOneWaySetupEvent)
  }
  const retainedDates = getQuoteSnapshotSessionDates().slice(0, RETAINED_TRADING_SESSIONS)
  if (!retainedDates.length) return []
  return (db.prepare(`SELECT * FROM one_way_setup_events WHERE session_date IN (${retainedDates.map(() => '?').join(', ')}) ORDER BY first_seen_at DESC`).all(...retainedDates) as Array<Record<string, unknown>>).map(mapOneWaySetupEvent)
}

export function getActiveOneWaySetupEvents(sessionDate: string, now = Date.now()): OneWaySetupEvent[] {
  const cutoff = new Date(now - 90_000).toISOString()
  return (db.prepare('SELECT * FROM one_way_setup_events WHERE session_date = ? AND last_seen_at >= ? ORDER BY last_seen_at DESC').all(sessionDate, cutoff) as Array<Record<string, unknown>>).map(mapOneWaySetupEvent)
}

export function clearOneWaySetupEventsForSession(sessionDate: string): void {
  db.prepare('DELETE FROM one_way_setup_events WHERE session_date = ?').run(sessionDate)
}

export function getOneWaySetupBackfilledSessions(): string[] {
  return (db.prepare('SELECT session_date FROM one_way_setup_backfills ORDER BY session_date DESC').all() as Array<{ session_date: string }>).map(({ session_date }) => session_date)
}

export function markOneWaySetupSessionBackfilled(sessionDate: string, snapshotsCount: number, signalCount: number): void {
  db.prepare(`INSERT INTO one_way_setup_backfills (session_date, completed_at, snapshots_count, signal_count)
    VALUES (?, ?, ?, ?) ON CONFLICT(session_date) DO UPDATE SET completed_at = excluded.completed_at,
      snapshots_count = excluded.snapshots_count, signal_count = excluded.signal_count`)
    .run(sessionDate, new Date().toISOString(), snapshotsCount, signalCount)
}

function getRetainedSessionDates(symbol: InstrumentSymbol): string[] {
  return (db.prepare('SELECT DISTINCT session_date FROM quote_snapshots WHERE symbol = ? ORDER BY session_date DESC').all(symbol) as Array<{ session_date: string }>)
    .map(({ session_date }) => session_date)
    .filter((day) => isNseTradingDay(`${day}T12:00:00+05:30`))
    .slice(0, RETAINED_TRADING_SESSIONS)
}

function pruneOldSessions(symbol: InstrumentSymbol): void {
  const retainedDates = getRetainedSessionDates(symbol)
  if (!retainedDates.length) return
  const placeholders = retainedDates.map(() => '?').join(', ')
  db.prepare(`DELETE FROM quote_snapshots WHERE symbol = ? AND session_date NOT IN (${placeholders})`)
    .run(symbol, ...retainedDates)
  db.prepare(`DELETE FROM oi_wall_history_cache WHERE symbol = ? AND session_date NOT IN (${placeholders})`).run(symbol, ...retainedDates)
}

export type CachedOIWallHistory = { revision: number; history: OIWallPoint[]; flow: Array<{ initiatedCr: number; readPct: number } | null> }

export function getCachedOIWallHistory(symbol: InstrumentSymbol, expiry: string, sessionDate: string, ignoreOpeningFive: boolean, expectedRevision: number): CachedOIWallHistory | null {
  const row = db.prepare(`SELECT source_revision, algorithm_version, history_json, flow_json FROM oi_wall_history_cache
    WHERE symbol = ? AND expiry = ? AND session_date = ? AND ignore_opening_five = ?`).get(symbol, expiry, sessionDate, Number(ignoreOpeningFive)) as { source_revision: number; algorithm_version: number; history_json: string; flow_json: string } | undefined
  if (!row || row.source_revision !== expectedRevision || row.algorithm_version !== OI_WALL_HISTORY_CACHE_VERSION) return null
  const history = JSON.parse(row.history_json) as Array<Omit<OIWallPoint, 'initiatedDeltaSinceOpenByStrike'> & { initiatedDeltaSinceOpenByStrike: Array<[number, number]> }>
  return { revision: row.source_revision, history: history.map((point) => ({ ...point, initiatedDeltaSinceOpenByStrike: new Map(point.initiatedDeltaSinceOpenByStrike) })), flow: JSON.parse(row.flow_json) as CachedOIWallHistory['flow'] }
}

export function getQuoteSnapshotRevision(symbol: InstrumentSymbol, sessionDate: string, expiry: string): number {
  return Number((db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM quote_snapshots WHERE symbol = ? AND session_date = ? AND expiry = ?').get(symbol, sessionDate, expiry) as { revision: number }).revision)
}

export function buildAndSaveOIWallHistory(symbol: InstrumentSymbol, expiry: string, sessionDate: string, ignoreOpeningFive: boolean, revision: number): CachedOIWallHistory {
  const frames = getQuoteSnapshotsForSession(symbol, sessionDate, undefined, expiry) as Array<StoredQuoteSnapshot & OIWallFrame>
  const clock = (at: string) => new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
  const flowBaselineIndex = ignoreOpeningFive
    ? frames.findIndex((row) => clock(row.at) >= '09:20')
    : (() => { const index = frames.findIndex((row) => clock(row.at) >= '09:15' && clock(row.at) <= '09:20'); return index >= 0 ? index : frames.length ? 0 : -1 })()
  const history = buildOiWallHistory(frames, flowBaselineIndex, 0, false)
  const flow = buildSinceOpenFlowSeries(frames, flowBaselineIndex).map((reading) => reading ? { initiatedCr: reading.initiatedCr, readPct: reading.readPct } : null)
  const serializedHistory = history.map((point) => ({ ...point, initiatedDeltaSinceOpenByStrike: [...point.initiatedDeltaSinceOpenByStrike] }))
  db.prepare(`INSERT INTO oi_wall_history_cache (symbol, expiry, session_date, ignore_opening_five, source_revision, algorithm_version, history_json, flow_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(symbol, expiry, session_date, ignore_opening_five) DO UPDATE SET
    source_revision = excluded.source_revision, algorithm_version = excluded.algorithm_version, history_json = excluded.history_json, flow_json = excluded.flow_json, updated_at = excluded.updated_at`)
    .run(symbol, expiry, sessionDate, Number(ignoreOpeningFive), revision, OI_WALL_HISTORY_CACHE_VERSION, JSON.stringify(serializedHistory), JSON.stringify(flow), new Date().toISOString())
  return { revision, history, flow }
}

export function importQuoteSnapshots(snapshots: StoredQuoteSnapshot[], fallbackSymbol: InstrumentSymbol = 'NIFTY'): number {
  let imported = 0
  for (const snapshot of snapshots) {
    if (!isValidSnapshot(snapshot)) continue
    saveQuoteSnapshot(snapshot, snapshot.symbol ?? fallbackSymbol)
    imported += 1
  }
  return imported
}

export function seedSampleDataIfEmpty(samplePath = resolve('data/sample_data.json')): number {
  const existing = db.prepare('SELECT COUNT(*) AS count FROM quote_snapshots').get() as { count: number }
  if (existing.count > 0 || !existsSync(samplePath)) return 0
  const parsed = JSON.parse(readFileSync(samplePath, 'utf8')) as unknown
  if (!Array.isArray(parsed)) return 0
  const snapshots: StoredQuoteSnapshot[] = parsed.flatMap((row) => {
    if (!row || typeof row !== 'object') return []
    const item = row as Record<string, unknown>
    return [{
      at: String(item.at ?? ''),
      spot: Number(item.spot),
      futuresPrice: item.futuresPrice != null
        ? Number(item.futuresPrice)
        : item.futures_price != null ? Number(item.futures_price) : null,
      legs: Array.isArray(item.legs) ? item.legs as RawOptionLeg[] : [],
      ...(typeof item.expiry === 'string' && item.expiry ? { expiry: item.expiry } : {}),
      ...(item.source === 'indstocks' || item.source === 'nse_eod' ? { source: item.source } : { source: 'indstocks' as const }),
      ...(isInstrumentSymbol(item.symbol) ? { symbol: item.symbol } : {}),
    }]
  })
  return importQuoteSnapshots(snapshots)
}

export function isValidSnapshot(value: unknown): value is StoredQuoteSnapshot {
  if (!value || typeof value !== 'object') return false
  const snapshot = value as Partial<StoredQuoteSnapshot>
  return typeof snapshot.at === 'string'
    && Number.isFinite(Date.parse(snapshot.at))
    && Number.isFinite(snapshot.spot)
    && (snapshot.expiry === undefined || /^\d{4}-\d{2}-\d{2}$/.test(snapshot.expiry))
    && Array.isArray(snapshot.legs)
    && (snapshot.symbol === undefined || isInstrumentSymbol(snapshot.symbol))
    && snapshot.legs.every((leg) => leg && typeof leg === 'object'
      && Number.isFinite(leg.strike)
      && (leg.optionType === 'CE' || leg.optionType === 'PE')
      && Number.isFinite(leg.oi)
      && Number.isFinite(leg.ltp)
      && Number.isFinite(leg.delta))
}

export function getPaperTrades(): PaperTrade[] {
  const rows = db.prepare('SELECT id, created_at, thesis, side, strike, expiry, entry_premium, quantity, exit_premium, notes, closed_at, spot_at_entry, initiated_delta_cr, read_coverage FROM paper_trades ORDER BY id DESC').all() as Array<Record<string, unknown>>
  return rows.map((row) => ({
    id: Number(row.id), createdAt: String(row.created_at), thesis: row.thesis as PaperThesis,
    side: row.side as PaperSide, strike: Number(row.strike), expiry: String(row.expiry),
    entryPremium: Number(row.entry_premium), quantity: Number(row.quantity),
    exitPremium: row.exit_premium === null ? null : Number(row.exit_premium),
    notes: String(row.notes), closedAt: row.closed_at === null ? null : String(row.closed_at),
    spotAtEntry: Number(row.spot_at_entry), initiatedDeltaCr: Number(row.initiated_delta_cr), readCoverage: Number(row.read_coverage),
  }))
}

export function createPaperTrade(value: Omit<PaperTrade, 'id' | 'createdAt' | 'exitPremium' | 'closedAt'>): number {
  const result = db.prepare(`INSERT INTO paper_trades (created_at, thesis, side, strike, expiry, entry_premium, quantity, notes, spot_at_entry, initiated_delta_cr, read_coverage)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(new Date().toISOString(), value.thesis, value.side, value.strike, value.expiry, value.entryPremium, value.quantity, value.notes, value.spotAtEntry, value.initiatedDeltaCr, value.readCoverage)
  return Number(result.lastInsertRowid)
}

export function closePaperTrade(id: number, exitPremium: number): boolean {
  return db.prepare('UPDATE paper_trades SET exit_premium = ?, closed_at = ? WHERE id = ? AND exit_premium IS NULL')
    .run(exitPremium, new Date().toISOString(), id).changes > 0
}

export function deletePaperTrade(id: number): boolean {
  return db.prepare('DELETE FROM paper_trades WHERE id = ?').run(id).changes > 0
}

export function getIronFlyState(): IronFlyState | null {
  const row = db.prepare('SELECT settings_json, trade_json, history_json FROM ironfly_state WHERE state_id = 1').get() as {
    settings_json: string; trade_json: string | null; history_json: string
  } | undefined
  if (!row) return null
  return {
    settings: JSON.parse(row.settings_json) as IronFlyState['settings'],
    trade: row.trade_json ? JSON.parse(row.trade_json) as IronFlyState['trade'] : null,
    history: JSON.parse(row.history_json) as IronFlyState['history'],
  }
}

export function saveIronFlyState(state: IronFlyState): void {
  db.prepare(`INSERT INTO ironfly_state (state_id, settings_json, trade_json, history_json, updated_at)
    VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(state_id) DO UPDATE SET settings_json = excluded.settings_json,
      trade_json = excluded.trade_json, history_json = excluded.history_json, updated_at = excluded.updated_at`)
    .run(JSON.stringify(state.settings), state.trade ? JSON.stringify(state.trade) : null, JSON.stringify(state.history), new Date().toISOString())
}

/** Import browser state once; an existing backend record always wins. */
export function importIronFlyState(state: IronFlyState): { imported: boolean; state: IronFlyState } {
  const result = db.prepare(`INSERT OR IGNORE INTO ironfly_state (state_id, settings_json, trade_json, history_json, updated_at)
    VALUES (1, ?, ?, ?, ?)`)
    .run(JSON.stringify(state.settings), state.trade ? JSON.stringify(state.trade) : null, JSON.stringify(state.history), new Date().toISOString())
  return { imported: result.changes > 0, state: getIronFlyState() ?? state }
}

export interface AppNotification {
  key: string
  tab: 'positioning' | 'ironfly' | 'flowsurge'
  title: string
  body: string
  instrument?: InstrumentSymbol
  createdAt: string
  dismissedAt?: string
}

export function getAppNotifications(includeDismissed = false): AppNotification[] {
  const rows = includeDismissed
    ? db.prepare(`SELECT alert_key, tab, title, body, instrument, created_at, dismissed_at FROM app_notifications ORDER BY created_at DESC LIMIT 200`).all()
    : db.prepare(`SELECT alert_key, tab, title, body, instrument, created_at, dismissed_at FROM app_notifications WHERE dismissed_at IS NULL ORDER BY created_at DESC LIMIT 100`).all()
  return (rows as Array<Record<string, string | null>>).map((row) => ({
    key: String(row.alert_key), tab: row.tab as AppNotification['tab'], title: String(row.title), body: String(row.body), createdAt: String(row.created_at),
    ...(isInstrumentSymbol(row.instrument) ? { instrument: row.instrument } : {}),
    ...(row.dismissed_at ? { dismissedAt: row.dismissed_at } : {}),
  })).filter((item) => item.key.startsWith('golden-strike:') && item.key.includes(':oi-change:')
    && item.tab === 'positioning' && (item.instrument === 'NIFTY' || item.instrument === 'SENSEX'))
}

export function addAppNotification(value: Omit<AppNotification, 'createdAt'>): boolean {
  if (!value.key.startsWith('golden-strike:') || !value.key.includes(':oi-change:')
    || value.tab !== 'positioning' || (value.instrument !== 'NIFTY' && value.instrument !== 'SENSEX')) return false
  return db.prepare(`INSERT OR IGNORE INTO app_notifications (alert_key, tab, title, body, instrument, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(value.key, value.tab, value.title, value.body, value.instrument ?? null, new Date().toISOString()).changes > 0
}

export function dismissAppNotification(key: string): boolean {
  return db.prepare('UPDATE app_notifications SET dismissed_at = ? WHERE alert_key = ? AND dismissed_at IS NULL')
    .run(new Date().toISOString(), key).changes > 0
}

export interface FlowSurgeEvent {
  eventKey: string
  symbol: InstrumentSymbol
  sessionDate: string
  at: string
  direction: 'bullish' | 'bearish'
  expiry: string
  spot: number
  fiveMinuteCr: number
  priorFiveMinuteCr: number
  fifteenMinuteCr: number
  readPct: number
}

export function recordFlowSurgeEvent(event: FlowSurgeEvent): boolean {
  // The live recorder reevaluates a rolling snapshot window. Its in-memory
  // hysteresis can reset as that window slides, so keep a DB-level guard that
  // matches the detector's 15-minute same-direction episode reset interval.
  const previousSameDirection = db.prepare(`SELECT event_at FROM flow_surge_events
    WHERE symbol = ? AND session_date = ? AND direction = ?
    ORDER BY event_at DESC LIMIT 1`).get(event.symbol, event.sessionDate, event.direction) as { event_at: string } | undefined
  if (previousSameDirection && Math.abs(Date.parse(event.at) - Date.parse(previousSameDirection.event_at)) < 15 * 60_000) return false

  const inserted = db.prepare(`INSERT OR IGNORE INTO flow_surge_events
    (event_key, symbol, session_date, event_at, direction, expiry, spot, five_minute_cr, prior_five_minute_cr, fifteen_minute_cr, read_pct)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(event.eventKey, event.symbol, event.sessionDate, event.at, event.direction, event.expiry,
      event.spot, event.fiveMinuteCr, event.priorFiveMinuteCr, event.fifteenMinuteCr, event.readPct).changes > 0
  if (inserted) {
    const sessions = (db.prepare('SELECT DISTINCT session_date FROM flow_surge_events ORDER BY session_date DESC').all() as Array<{ session_date: string }>)
      .map(({ session_date }) => session_date).filter((day) => isNseTradingDay(`${day}T12:00:00+05:30`)).slice(0, RETAINED_TRADING_SESSIONS)
    if (sessions.length) db.prepare(`DELETE FROM flow_surge_events WHERE session_date NOT IN (${sessions.map(() => '?').join(',')})`).run(...sessions)
  }
  return inserted
}

export function clearFlowSurgeEventsForSession(sessionDate: string): void {
  db.prepare('DELETE FROM flow_surge_events WHERE session_date = ?').run(sessionDate)
}

export function getFlowSurgeEvents(sessionDate: string): FlowSurgeEvent[] {
  const rows = db.prepare(`SELECT event_key, symbol, session_date, event_at, direction, expiry, spot,
    five_minute_cr, prior_five_minute_cr, fifteen_minute_cr, read_pct
    FROM flow_surge_events WHERE session_date = ? ORDER BY event_at DESC`).all(sessionDate) as Array<Record<string, string | number>>
  return rows.flatMap((row) => isInstrumentSymbol(row.symbol) ? [{
    eventKey: String(row.event_key), symbol: row.symbol, sessionDate: String(row.session_date), at: String(row.event_at),
    direction: row.direction as 'bullish' | 'bearish', expiry: String(row.expiry), spot: Number(row.spot),
    fiveMinuteCr: Number(row.five_minute_cr), priorFiveMinuteCr: Number(row.prior_five_minute_cr),
    fifteenMinuteCr: Number(row.fifteen_minute_cr), readPct: Number(row.read_pct),
  }] : [])
}

export function getLatestFlowSurgeEvent(symbol: InstrumentSymbol): FlowSurgeEvent | null {
  const row = db.prepare(`SELECT event_key, symbol, session_date, event_at, direction, expiry, spot,
    five_minute_cr, prior_five_minute_cr, fifteen_minute_cr, read_pct
    FROM flow_surge_events WHERE symbol = ? ORDER BY event_at DESC LIMIT 1`).get(symbol) as Record<string, string | number> | undefined
  if (!row || !isInstrumentSymbol(row.symbol)) return null
  return {
    eventKey: String(row.event_key), symbol: row.symbol, sessionDate: String(row.session_date), at: String(row.event_at),
    direction: row.direction as 'bullish' | 'bearish', expiry: String(row.expiry), spot: Number(row.spot),
    fiveMinuteCr: Number(row.five_minute_cr), priorFiveMinuteCr: Number(row.prior_five_minute_cr),
    fifteenMinuteCr: Number(row.fifteen_minute_cr), readPct: Number(row.read_pct),
  }
}
