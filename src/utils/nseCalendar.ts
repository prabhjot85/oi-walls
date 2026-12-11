const NSE_HOLIDAYS_2026 = new Set([
  '2026-01-15', '2026-01-26', '2026-03-03', '2026-03-26',
  '2026-03-31', '2026-04-03', '2026-04-14', '2026-05-01',
  '2026-05-28', '2026-06-26', '2026-09-14', '2026-10-02',
  '2026-10-20', '2026-11-10', '2026-11-24',
  '2026-12-25',
])

// NSE/BSE announce a live Muhurat session on this otherwise non-trading Sunday.
const NSE_SPECIAL_TRADING_DAYS = new Set(['2026-11-08'])

export function isNseTradingDay(at: string | Date): boolean {
  const date = at instanceof Date ? at : new Date(at)
  const day = date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const weekday = date.toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' })
  return NSE_SPECIAL_TRADING_DAYS.has(day)
    || (weekday !== 'Sat' && weekday !== 'Sun' && !NSE_HOLIDAYS_2026.has(day))
}
