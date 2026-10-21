import { describe, it, expect, vi } from 'vitest'
import type { RawOptionLeg } from '../src/types/options'
import type { PaperTrade, PaperSide, PaperThesis } from '../src/types/paperTrade'
import {
  isValidSnapshot,
  type StoredQuoteSnapshot,
} from './positioningDb.js'

vi.mock('../src/utils/nseCalendar.js', () => ({
  isNseTradingDay: vi.fn(() => true),
}))

describe('positioningDb - isValidSnapshot', () => {
  it('should return true for valid snapshot', () => {
    const snapshot: StoredQuoteSnapshot = {
      at: '2024-01-01T09:15:00Z',
      spot: 20000,
      legs: [
        {
          strike: 20000,
          optionType: 'CE',
          oi: 1000,
          prevOi: 800,
          ltp: 50,
          prevLtp: 40,
          delta: 0.5,
          comparisonAvailable: true,
        },
      ],
    }
    expect(isValidSnapshot(snapshot)).toBe(true)
  })

  it('should return false for null or undefined', () => {
    expect(isValidSnapshot(null)).toBe(false)
    expect(isValidSnapshot(undefined)).toBe(false)
  })

  it('should return false for non-object', () => {
    expect(isValidSnapshot('string')).toBe(false)
    expect(isValidSnapshot(123)).toBe(false)
    expect(isValidSnapshot([])).toBe(false)
  })

  it('should return false when at is missing or invalid', () => {
    expect(isValidSnapshot({})).toBe(false)
    expect(isValidSnapshot({ at: 123, spot: 20000, legs: [] })).toBe(false)
    expect(isValidSnapshot({ at: 'invalid-date', spot: 20000, legs: [] })).toBe(false)
  })

  it('should return false when spot is missing or invalid', () => {
    expect(isValidSnapshot({ at: '2024-01-01T09:15:00Z', legs: [] })).toBe(false)
    expect(isValidSnapshot({ at: '2024-01-01T09:15:00Z', spot: 'invalid', legs: [] })).toBe(false)
    expect(isValidSnapshot({ at: '2024-01-01T09:15:00Z', spot: NaN, legs: [] })).toBe(false)
  })

  it('should return false when legs is missing or not an array', () => {
    expect(isValidSnapshot({ at: '2024-01-01T09:15:00Z', spot: 20000 })).toBe(false)
    expect(isValidSnapshot({ at: '2024-01-01T09:15:00Z', spot: 20000, legs: 'not-array' })).toBe(false)
  })

  it('should return false when leg has invalid strike', () => {
    const snapshot = {
      at: '2024-01-01T09:15:00Z',
      spot: 20000,
      legs: [{ strike: 'invalid', optionType: 'CE', oi: 1000, ltp: 50, delta: 0.5 }],
    }
    expect(isValidSnapshot(snapshot)).toBe(false)
  })

  it('should return false when leg has invalid optionType', () => {
    const snapshot = {
      at: '2024-01-01T09:15:00Z',
      spot: 20000,
      legs: [{ strike: 20000, optionType: 'INVALID', oi: 1000, ltp: 50, delta: 0.5 }],
    }
    expect(isValidSnapshot(snapshot)).toBe(false)
  })

  it('should return false when leg has invalid oi', () => {
    const snapshot = {
      at: '2024-01-01T09:15:00Z',
      spot: 20000,
      legs: [{ strike: 20000, optionType: 'CE', oi: 'invalid', ltp: 50, delta: 0.5 }],
    }
    expect(isValidSnapshot(snapshot)).toBe(false)
  })

  it('should return false when leg has invalid ltp', () => {
    const snapshot = {
      at: '2024-01-01T09:15:00Z',
      spot: 20000,
      legs: [{ strike: 20000, optionType: 'CE', oi: 1000, ltp: 'invalid', delta: 0.5 }],
    }
    expect(isValidSnapshot(snapshot)).toBe(false)
  })

  it('should return false when leg has invalid delta', () => {
    const snapshot = {
      at: '2024-01-01T09:15:00Z',
      spot: 20000,
      legs: [{ strike: 20000, optionType: 'CE', oi: 1000, ltp: 50, delta: 'invalid' }],
    }
    expect(isValidSnapshot(snapshot)).toBe(false)
  })

  it('should return true for valid leg with all required fields', () => {
    const snapshot = {
      at: '2024-01-01T09:15:00Z',
      spot: 20000,
      legs: [
        {
          strike: 20000,
          optionType: 'CE',
          oi: 1000,
          prevOi: 800,
          ltp: 50,
          prevLtp: 40,
          delta: 0.5,
          gamma: 0.1,
          iv: 20,
          volume: 1000,
          bid: 49,
          ask: 51,
          comparisonAvailable: true,
        },
      ],
    }
    expect(isValidSnapshot(snapshot)).toBe(true)
  })
})
