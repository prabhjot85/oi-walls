import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RawOptionLeg } from '../src/types/options.js'
import type { PaperTrade, PaperSide, PaperThesis } from '../src/types/paperTrade.js'
import type { IronFlyState } from '../src/types/ironfly.js'
import { isNseTradingDay } from '../src/utils/nseCalendar.js'
import { isInstrumentSymbol, MULTI_INDEX_CAPTURE_START_DATE, type InstrumentSymbol } from '../src/types/market.js'

const RETAINED_TRADING_SESSIONS = 5

export interface StoredQuoteSnapshot {
  at: string
  spot: number
  legs: RawOptionLeg[]
  expiry?: string
  source?: 'indstocks' | 'nse_eod'
  symbol?: InstrumentSymbol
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
    expiry TEXT,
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
`)
const snapshotColumns = db.prepare('PRAGMA table_info(quote_snapshots)').all() as Array<{ name: string }>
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
      symbol TEXT NOT NULL DEFAULT 'NIFTY', PRIMARY KEY (symbol, at)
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
db.exec('CREATE INDEX IF NOT EXISTS quote_snapshots_session_at ON quote_snapshots(symbol, session_date, at)')
const paperColumns = db.prepare('PRAGMA table_info(paper_trades)').all() as Array<{ name: string }>
if (!paperColumns.some(({ name }) => name === 'spot_at_entry')) db.exec('ALTER TABLE paper_trades ADD COLUMN spot_at_entry REAL NOT NULL DEFAULT 0')
if (!paperColumns.some(({ name }) => name === 'initiated_delta_cr')) db.exec('ALTER TABLE paper_trades ADD COLUMN initiated_delta_cr REAL NOT NULL DEFAULT 0')
if (!paperColumns.some(({ name }) => name === 'read_coverage')) db.exec('ALTER TABLE paper_trades ADD COLUMN read_coverage REAL NOT NULL DEFAULT 0')

function indiaDate(at: string): string {
  return new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

export function saveQuoteSnapshot(snapshot: StoredQuoteSnapshot, symbol: InstrumentSymbol = snapshot.symbol ?? 'NIFTY'): void {
  const halfMinute = Math.floor(Date.parse(snapshot.at) / 30_000)
  const existing = db.prepare("SELECT at FROM quote_snapshots WHERE symbol = ? AND CAST(strftime('%s', at) AS INTEGER) / 30 = ?").get(symbol, halfMinute) as { at: string } | undefined
  const at = existing?.at ?? snapshot.at
  db.prepare(`
    INSERT INTO quote_snapshots (at, session_date, spot, legs_json, source, symbol, expiry)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, at) DO UPDATE SET
      session_date = excluded.session_date,
      spot = excluded.spot,
      legs_json = excluded.legs_json,
      source = excluded.source,
      expiry = excluded.expiry
  `).run(at, indiaDate(at), snapshot.spot, JSON.stringify(snapshot.legs), snapshot.source ?? 'indstocks', symbol, snapshot.expiry ?? null)
  pruneOldSessions(symbol)
}

export function getQuoteSnapshots(symbol: InstrumentSymbol = 'NIFTY'): StoredQuoteSnapshot[] {
  const sessionDates = getRetainedSessionDates(symbol)
  if (!sessionDates.length) return []
  const placeholders = sessionDates.map(() => '?').join(', ')
  const rows = db.prepare(`
    SELECT at, spot, legs_json, source, symbol, expiry FROM quote_snapshots
    WHERE symbol = ? AND session_date IN (${placeholders})
    ORDER BY at ASC
  `).all(symbol, ...sessionDates) as Array<{ at: string; spot: number; legs_json: string; source: 'indstocks' | 'nse_eod'; symbol: InstrumentSymbol; expiry: string | null }>
  return rows.map((row) => ({
    at: row.at,
    spot: row.spot,
    legs: JSON.parse(row.legs_json) as RawOptionLeg[],
    ...(row.expiry ? { expiry: row.expiry } : {}),
    source: row.source, symbol: row.symbol,
  }))
}

export function getQuoteSnapshotsSince(symbol: InstrumentSymbol, since: string): StoredQuoteSnapshot[] {
  const sessionDates = getRetainedSessionDates(symbol)
  if (!sessionDates.length) return []
  const placeholders = sessionDates.map(() => '?').join(', ')
  const rows = db.prepare(`
    SELECT at, spot, legs_json, source, symbol, expiry FROM quote_snapshots
    WHERE symbol = ? AND at >= ? AND session_date IN (${placeholders})
    ORDER BY at ASC
  `).all(symbol, since, ...sessionDates) as Array<{ at: string; spot: number; legs_json: string; source: 'indstocks' | 'nse_eod'; symbol: InstrumentSymbol; expiry: string | null }>
  return rows.map((row) => ({
    at: row.at,
    spot: row.spot,
    legs: JSON.parse(row.legs_json) as RawOptionLeg[],
    ...(row.expiry ? { expiry: row.expiry } : {}),
    source: row.source,
    symbol: row.symbol,
  }))
}

export function getQuoteSnapshotsForSession(symbol: InstrumentSymbol, sessionDate: string): StoredQuoteSnapshot[] {
  const rows = db.prepare(`SELECT at, spot, legs_json, source, symbol, expiry FROM quote_snapshots
    WHERE symbol = ? AND session_date = ? ORDER BY at ASC`).all(symbol, sessionDate) as Array<{
      at: string; spot: number; legs_json: string; source: 'indstocks' | 'nse_eod'; symbol: InstrumentSymbol; expiry: string | null
    }>
  return rows.map((row) => ({
    at: row.at, spot: row.spot, legs: JSON.parse(row.legs_json) as RawOptionLeg[],
    ...(row.expiry ? { expiry: row.expiry } : {}), source: row.source, symbol: row.symbol,
  }))
}

export function getQuoteSnapshotSessionDates(): string[] {
  return (db.prepare('SELECT DISTINCT session_date FROM quote_snapshots ORDER BY session_date DESC').all() as Array<{ session_date: string }>)
    .map(({ session_date }) => session_date).filter((day) => isNseTradingDay(`${day}T12:00:00+05:30`))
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
  }))
}

export function addAppNotification(value: Omit<AppNotification, 'createdAt'>): boolean {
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
