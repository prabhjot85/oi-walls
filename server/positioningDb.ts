import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RawOptionLeg } from '../src/types/options.js'
import type { PaperTrade, PaperSide, PaperThesis } from '../src/types/paperTrade.js'
import { isNseTradingDay } from '../src/utils/nseCalendar.js'

export interface StoredQuoteSnapshot {
  at: string
  spot: number
  legs: RawOptionLeg[]
  source?: 'indstocks' | 'nse_eod'
}

const dbPath = resolve(process.env.POSITIONING_DB_PATH ?? 'data/positioning.sqlite')
mkdirSync(dirname(dbPath), { recursive: true })
const db = new DatabaseSync(dbPath)
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS quote_snapshots (
    at TEXT PRIMARY KEY,
    session_date TEXT NOT NULL,
    spot REAL NOT NULL,
    legs_json TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'indstocks'
  );
  CREATE INDEX IF NOT EXISTS quote_snapshots_session_at
    ON quote_snapshots(session_date, at);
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
`)
const snapshotColumns = db.prepare('PRAGMA table_info(quote_snapshots)').all() as Array<{ name: string }>
if (!snapshotColumns.some(({ name }) => name === 'source')) {
  db.exec("ALTER TABLE quote_snapshots ADD COLUMN source TEXT NOT NULL DEFAULT 'indstocks'")
}
const paperColumns = db.prepare('PRAGMA table_info(paper_trades)').all() as Array<{ name: string }>
if (!paperColumns.some(({ name }) => name === 'spot_at_entry')) db.exec('ALTER TABLE paper_trades ADD COLUMN spot_at_entry REAL NOT NULL DEFAULT 0')
if (!paperColumns.some(({ name }) => name === 'initiated_delta_cr')) db.exec('ALTER TABLE paper_trades ADD COLUMN initiated_delta_cr REAL NOT NULL DEFAULT 0')
if (!paperColumns.some(({ name }) => name === 'read_coverage')) db.exec('ALTER TABLE paper_trades ADD COLUMN read_coverage REAL NOT NULL DEFAULT 0')

function indiaDate(at: string): string {
  return new Date(at).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

export function saveQuoteSnapshot(snapshot: StoredQuoteSnapshot): void {
  const minute = snapshot.at.slice(0, 16)
  const existing = db.prepare("SELECT at FROM quote_snapshots WHERE substr(at, 1, 16) = ?").get(minute) as { at: string } | undefined
  const at = existing?.at ?? snapshot.at
  db.prepare(`
    INSERT INTO quote_snapshots (at, session_date, spot, legs_json, source)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(at) DO UPDATE SET
      session_date = excluded.session_date,
      spot = excluded.spot,
      legs_json = excluded.legs_json,
      source = excluded.source
  `).run(at, indiaDate(at), snapshot.spot, JSON.stringify(snapshot.legs), snapshot.source ?? 'indstocks')
  pruneOldSessions()
}

export function getQuoteSnapshots(): StoredQuoteSnapshot[] {
  const rows = db.prepare(`
    SELECT at, spot, legs_json, source FROM quote_snapshots
    WHERE (source = 'nse_eod' AND session_date >= date('now', '-90 days'))
       OR source != 'nse_eod'
    ORDER BY at ASC
  `).all() as Array<{ at: string; spot: number; legs_json: string; source: 'indstocks' | 'nse_eod' }>
  const liveDays = [...new Set(rows
    .filter((row) => row.source !== 'nse_eod' && isNseTradingDay(row.at))
    .map((row) => row.at.slice(0, 10)))].slice(-2)
  return rows.filter((row) => row.source === 'nse_eod' || (isNseTradingDay(row.at) && liveDays.includes(row.at.slice(0, 10)))).map((row) => ({
    at: row.at,
    spot: row.spot,
    legs: JSON.parse(row.legs_json) as RawOptionLeg[],
    source: row.source,
  }))
}

function pruneOldSessions(): void {
  const liveDates = (db.prepare(`
    SELECT DISTINCT session_date FROM quote_snapshots
    WHERE source != 'nse_eod' ORDER BY session_date DESC
  `).all() as Array<{ session_date: string }>).map(({ session_date }) => session_date)
    .filter((day) => isNseTradingDay(`${day}T12:00:00+05:30`))
    .slice(0, 2)
  const obsoleteLiveDates = liveDates.length
    ? (db.prepare(`SELECT DISTINCT session_date FROM quote_snapshots WHERE source != 'nse_eod'`).all() as Array<{ session_date: string }>)
      .map(({ session_date }) => session_date).filter((day) => !liveDates.includes(day))
    : []
  db.prepare("DELETE FROM quote_snapshots WHERE source = 'nse_eod' AND session_date < date('now', '-90 days')").run()
  for (const day of obsoleteLiveDates) {
    db.prepare('DELETE FROM quote_snapshots WHERE source != ? AND session_date = ?').run('nse_eod', day)
  }
}

export function importQuoteSnapshots(snapshots: StoredQuoteSnapshot[]): number {
  let imported = 0
  for (const snapshot of snapshots) {
    if (!isValidSnapshot(snapshot)) continue
    saveQuoteSnapshot(snapshot)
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
    && Array.isArray(snapshot.legs)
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
