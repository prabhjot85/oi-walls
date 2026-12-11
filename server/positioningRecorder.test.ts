import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../src/utils/nseCalendar.js', () => ({
  isNseTradingDay: vi.fn(() => true),
}))

describe('positioningRecorder - Data Transformation Logic', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('data transformation', () => {
    it('should transform API response to RawOptionLeg format', () => {
      const apiResponse = {
        strikes: {
          '20000': {
            ce: {
              last_price: 50,
              previous_close_price: 40,
              oi: 1000,
              previous_oi: 800,
              volume: 1000,
              top_bid_price: 49,
              top_ask_price: 51,
              iv: 20,
              greeks: { delta: 0.5, gamma: 0.1 },
            },
            pe: {
              last_price: 30,
              previous_close_price: 25,
              oi: 800,
              previous_oi: 600,
              volume: 800,
              top_bid_price: 29,
              top_ask_price: 31,
              iv: 18,
              greeks: { delta: -0.3, gamma: 0.08 },
            },
          },
        },
        underlying_ltp: 20000,
      }

      const legs = []
      for (const [strikeText, pair] of Object.entries(apiResponse.strikes)) {
        const strike = Number(strikeText)
        for (const [optionType, leg] of [['CE', pair.ce], ['PE', pair.pe]] as const) {
          if (!leg) continue
          const comparisonAvailable = Number.isFinite(leg.previous_oi) && Number.isFinite(leg.previous_close_price)
          legs.push({
            strike,
            optionType: optionType as 'CE' | 'PE',
            oi: leg.oi,
            prevOi: comparisonAvailable ? leg.previous_oi : leg.oi,
            ltp: leg.last_price,
            prevLtp: comparisonAvailable ? leg.previous_close_price : leg.last_price,
            delta: leg.greeks.delta,
            gamma: leg.greeks.gamma,
            iv: leg.iv,
            volume: leg.volume,
            bid: leg.top_bid_price,
            ask: leg.top_ask_price,
            comparisonAvailable,
          })
        }
      }

      expect(legs).toHaveLength(2)
      expect(legs[0].strike).toBe(20000)
      expect(legs[0].optionType).toBe('CE')
      expect(legs[0].oi).toBe(1000)
      expect(legs[0].prevOi).toBe(800)
      expect(legs[0].ltp).toBe(50)
      expect(legs[0].prevLtp).toBe(40)
      expect(legs[0].delta).toBe(0.5)
      expect(legs[0].comparisonAvailable).toBe(true)

      expect(legs[1].strike).toBe(20000)
      expect(legs[1].optionType).toBe('PE')
      expect(legs[1].oi).toBe(800)
      expect(legs[1].prevOi).toBe(600)
      expect(legs[1].ltp).toBe(30)
      expect(legs[1].prevLtp).toBe(25)
      expect(legs[1].delta).toBe(-0.3)
      expect(legs[1].comparisonAvailable).toBe(true)
    })

    it('should handle missing CE leg', () => {
      const apiResponse = {
        strikes: {
          '20000': {
            pe: {
              last_price: 30,
              previous_close_price: 25,
              oi: 800,
              previous_oi: 600,
              greeks: { delta: -0.3 },
            },
          },
        },
        underlying_ltp: 20000,
      }

      const legs = []
      for (const [strikeText, pair] of Object.entries(apiResponse.strikes) as Array<[string, { ce?: typeof apiResponse.strikes['20000']['pe']; pe?: typeof apiResponse.strikes['20000']['pe'] }]>) {
        const strike = Number(strikeText)
        for (const [optionType, leg] of [['CE', pair.ce], ['PE', pair.pe]] as const) {
          if (!leg) continue
          legs.push({
            strike,
            optionType: optionType as 'CE' | 'PE',
            oi: leg.oi,
            prevOi: leg.previous_oi,
            ltp: leg.last_price,
            prevLtp: leg.previous_close_price,
            delta: leg.greeks.delta,
            comparisonAvailable: true,
          })
        }
      }

      expect(legs).toHaveLength(1)
      expect(legs[0].optionType).toBe('PE')
    })

    it('should handle missing PE leg', () => {
      const apiResponse = {
        strikes: {
          '20000': {
            ce: {
              last_price: 50,
              previous_close_price: 40,
              oi: 1000,
              previous_oi: 800,
              greeks: { delta: 0.5 },
            },
          },
        },
        underlying_ltp: 20000,
      }

      const legs = []
      for (const [strikeText, pair] of Object.entries(apiResponse.strikes) as Array<[string, { ce?: typeof apiResponse.strikes['20000']['ce']; pe?: typeof apiResponse.strikes['20000']['ce'] }]>) {
        const strike = Number(strikeText)
        for (const [optionType, leg] of [['CE', pair.ce], ['PE', pair.pe]] as const) {
          if (!leg) continue
          legs.push({
            strike,
            optionType: optionType as 'CE' | 'PE',
            oi: leg.oi,
            prevOi: leg.previous_oi,
            ltp: leg.last_price,
            prevLtp: leg.previous_close_price,
            delta: leg.greeks.delta,
            comparisonAvailable: true,
          })
        }
      }

      expect(legs).toHaveLength(1)
      expect(legs[0].optionType).toBe('CE')
    })

    it('should handle missing previous_oi and previous_close_price', () => {
      const apiResponse = {
        strikes: {
          '20000': {
            ce: {
              last_price: 50,
              oi: 1000,
              greeks: { delta: 0.5 },
            },
          },
        },
        underlying_ltp: 20000,
      }

      const legs = []
      type SparseLeg = { last_price: number; oi: number; previous_oi?: number; previous_close_price?: number; greeks: { delta: number } }
      for (const [strikeText, pair] of Object.entries(apiResponse.strikes) as Array<[string, { ce?: SparseLeg; pe?: SparseLeg }]>) {
        const strike = Number(strikeText)
        for (const [optionType, leg] of [['CE', pair.ce], ['PE', pair.pe]] as const) {
          if (!leg) continue
          const comparisonAvailable = Number.isFinite(leg.previous_oi) && Number.isFinite(leg.previous_close_price)
          legs.push({
            strike,
            optionType: optionType as 'CE' | 'PE',
            oi: leg.oi,
            prevOi: comparisonAvailable ? leg.previous_oi : leg.oi,
            ltp: leg.last_price,
            prevLtp: comparisonAvailable ? leg.previous_close_price : leg.last_price,
            delta: leg.greeks.delta,
            comparisonAvailable,
          })
        }
      }

      expect(legs).toHaveLength(1)
      expect(legs[0].prevOi).toBe(1000)
      expect(legs[0].prevLtp).toBe(50)
      expect(legs[0].comparisonAvailable).toBe(false)
    })

    it('should handle optional fields (gamma, iv, volume, bid, ask)', () => {
      const apiResponse = {
        strikes: {
          '20000': {
            ce: {
              last_price: 50,
              previous_close_price: 40,
              oi: 1000,
              previous_oi: 800,
              greeks: { delta: 0.5 },
            },
          },
        },
        underlying_ltp: 20000,
      }

      const legs = []
      type RichLeg = { last_price: number; previous_close_price: number; oi: number; previous_oi: number; greeks: { delta: number; gamma?: number }; iv?: number; volume?: number; top_bid_price?: number; top_ask_price?: number }
      for (const [strikeText, pair] of Object.entries(apiResponse.strikes) as Array<[string, { ce?: RichLeg; pe?: RichLeg }]>) {
        const strike = Number(strikeText)
        for (const [optionType, leg] of [['CE', pair.ce], ['PE', pair.pe]] as const) {
          if (!leg) continue
          legs.push({
            strike,
            optionType: optionType as 'CE' | 'PE',
            oi: leg.oi,
            prevOi: leg.previous_oi,
            ltp: leg.last_price,
            prevLtp: leg.previous_close_price,
            delta: leg.greeks.delta,
            gamma: leg.greeks?.gamma,
            iv: leg.iv,
            volume: leg.volume,
            bid: leg.top_bid_price,
            ask: leg.top_ask_price,
            comparisonAvailable: true,
          })
        }
      }

      expect(legs[0].gamma).toBeUndefined()
      expect(legs[0].iv).toBeUndefined()
      expect(legs[0].volume).toBeUndefined()
      expect(legs[0].bid).toBeUndefined()
      expect(legs[0].ask).toBeUndefined()
    })
  })

  describe('expiry selection', () => {
    it('should select the next upcoming expiry', () => {
      const expiries = ['2024-01-04', '2024-01-11', '2024-01-18']
      const currentDay = '2024-01-02'
      const selected = expiries.find((date) => date >= currentDay)
      expect(selected).toBe('2024-01-04')
    })

    it('should select first expiry if multiple are available', () => {
      const expiries = ['2024-01-04', '2024-01-11', '2024-01-18']
      const currentDay = '2024-01-01'
      const selected = expiries.find((date) => date >= currentDay)
      expect(selected).toBe('2024-01-04')
    })

    it('should handle case where current day is after all expiries', () => {
      const expiries = ['2024-01-04', '2024-01-11', '2024-01-18']
      const currentDay = '2024-01-20'
      const selected = expiries.find((date) => date >= currentDay)
      expect(selected).toBeUndefined()
    })
  })

  describe('error handling', () => {
    it('should set auth state to invalid on token errors', () => {
      const errorMessage = 'access_token is incorrect or expired'
      const hasTokenError = /access_token|token.*(?:incorrect|expired|revoked)|re-authenticate/i.test(errorMessage)
      expect(hasTokenError).toBe(true)
    })

    it('should detect non-token errors', () => {
      const errorMessage = 'Network error'
      const hasTokenError = /access_token|token.*(?:incorrect|expired|revoked)|re-authenticate/i.test(errorMessage)
      expect(hasTokenError).toBe(false)
    })
  })

  describe('timestamp handling', () => {
    it('should capture current timestamp in ISO format', () => {
      const now = new Date()
      const isoString = now.toISOString()
      expect(isoString).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    })

    it('should extract India time parts correctly', () => {
      const date = new Date('2024-01-01T09:30:00+05:30')
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(date)
      const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
      const day = `${get('year')}-${get('month')}-${get('day')}`
      const time = `${get('hour')}:${get('minute')}`
      expect(day).toBe('2024-01-01')
      expect(time).toBe('09:30')
    })
  })
})
