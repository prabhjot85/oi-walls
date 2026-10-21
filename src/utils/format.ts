/**
 * Format a Cr value to 2 decimal places with sign handling
 */
export function formatCr(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 1000) {
    return `${(value / 1000).toFixed(1)}K`
  }
  return value.toFixed(0)
}

/**
 * Format shares into lakh/crore notation
 */
export function formatShares(shares: number): string {
  const abs = Math.abs(shares)
  const sign = shares < 0 ? '-' : '+'
  if (abs === 0) return '—'
  if (abs >= 1e7) return `${sign}${(abs / 1e7).toFixed(2)} Cr`
  if (abs >= 1e5) return `${sign}${(abs / 1e5).toFixed(2)} L`
  return `${sign}${abs.toLocaleString('en-IN')}`
}
