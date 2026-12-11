import { describe, expect, it } from 'vitest'
import { buildOiWallHistory, type OIWallFrame } from './oiWalls'
import { buildSinceOpenFlowSeries } from './sinceOpenFlow'
import type { RawOptionLeg } from '../types/options'

function leg(optionType: 'CE' | 'PE', oi = 100_000, ltp = 100, strike = 22_500): RawOptionLeg {
  return { strike, optionType, oi, ltp, delta: optionType === 'CE' ? .5 : -.5, prevOi: 1, prevLtp: 1, comparisonAvailable: false }
}

function frame(time: string, legs: RawOptionLeg[], extra: Partial<OIWallFrame> = {}): OIWallFrame {
  return { at: `2026-10-28T${time}+05:30`, spot: 22_500, expiry: '2026-11-03', legs, ...extra }
}

describe('OI wall history', () => {
  it('keeps the opening strike range visible and adds the current ATM range as spot moves', () => {
    const strikes = [22300, 22350, 22400, 22450, 22500, 22550, 22600, 22650, 22700]
    const legs = strikes.flatMap((strike) => [leg('CE', 100_000, 100, strike), leg('PE', 100_000, 100, strike)])
    const points = buildOiWallHistory([
      frame('09:15:00', legs, { spot: 22513.95 }),
      frame('09:15:30', legs, { spot: 22530 }),
      frame('09:16:00', legs, { spot: 22300 }),
    ])
    expect(points[0].profile.map((row) => row.strike)).toEqual([22350, 22400, 22450, 22500, 22550, 22600, 22650])
    expect(points[1].profile.map((row) => row.strike)).toEqual([22350, 22400, 22450, 22500, 22550, 22600, 22650, 22700])
    expect(points[2].profile.map((row) => row.strike)).toEqual([22300, 22350, 22400, 22450, 22500, 22550, 22600, 22650])
  })

  it('retains the morning strikes through a large upward move and resets the anchor on a new expiry', () => {
    const strikes = Array.from({ length: 21 }, (_, index) => 21_500 + index * 100)
    const legs = (oi = 100_000) => strikes.flatMap((strike) => [leg('CE', oi, 100, strike), leg('PE', oi, 100, strike)])
    const points = buildOiWallHistory([
      frame('09:15:00', legs(), { spot: 22_500 }),
      frame('09:16:00', legs(), { spot: 23_000 }),
      frame('09:17:00', legs(), { spot: 23_000, expiry: '2026-11-10' }),
    ])
    expect(points[0].profile.map((row) => row.strike)).toEqual(Array.from({ length: 19 }, (_, index) => 21_600 + index * 100))
    expect(points[1].profile.map((row) => row.strike)).toEqual(Array.from({ length: 15 }, (_, index) => 22_100 + index * 100))
    expect(points[2].profile.map((row) => row.strike)).toEqual(Array.from({ length: 15 }, (_, index) => 22_100 + index * 100))
  })
  it('distinguishes put OI additions from put writing and does not double count unchanged OI', () => {
    const frames = [
      frame('09:15:00', [leg('CE'), leg('PE')]),
      frame('09:15:30', [leg('CE'), leg('PE', 110_000, 110)]), // Added puts with rising premium.
      frame('09:16:00', [leg('CE'), leg('PE', 120_000, 100)]), // Added puts with falling premium.
      frame('09:16:30', [leg('CE'), leg('PE', 120_000, 90)]), // Price-only move.
      frame('09:17:00', [leg('CE'), leg('PE', 115_000, 80)]), // Unwind does not subtract gross writing.
    ]
    const rows = buildOiWallHistory(frames).map((point) => point.profile[0]!)
    expect(rows[0].putShortBuildCr).toBeNull()
    expect(rows[1].putOiChange).toBe(10_000)
    expect(rows[1].putShortBuildCr).toBe(0)
    expect(rows[2].putShortBuildCr).toBeCloseTo(11.25)
    expect(rows[3].putShortBuildCr).toBeCloseTo(11.25)
    expect(rows[4].putOiChange).toBe(15_000)
    expect(rows[4].putShortBuildCr).toBeCloseTo(11.25)
  })

  it('can baseline OI change at the first capture from 09:20 without changing earlier values into zeros', () => {
    const frames = [
      frame('09:15:00', [leg('CE', 100_000), leg('PE', 100_000)]),
      frame('09:17:30', [leg('CE', 110_000), leg('PE', 120_000)]),
      frame('09:20:30', [leg('CE', 130_000), leg('PE', 150_000)]),
      frame('09:21:00', [leg('CE', 135_000), leg('PE', 160_000)]),
    ]
    const points = buildOiWallHistory(frames, 0, 2)
    expect(points[0]!.profile[0]!.callOiChange).toBeNull()
    expect(points[1]!.profile[0]!.putOiChange).toBeNull()
    expect(points[2]!.oiBaselineAt).toBe(frames[2]!.at)
    expect(points[2]!.profile[0]!.callOiChange).toBe(0)
    expect(points[2]!.profile[0]!.putOiChange).toBe(0)
    expect(points[3]!.profile[0]!.callOiChange).toBe(5_000)
    expect(points[3]!.profile[0]!.putOiChange).toBe(10_000)
  })

  it('matches existing accumulated short-buildup estimates for a complete valid session', () => {
    const frames = [
      frame('09:15:00', [leg('CE'), leg('PE')]),
      frame('09:15:30', [leg('CE', 103_000, 95), leg('PE', 110_000, 110)]),
      frame('09:16:00', [leg('CE', 105_000, 92), leg('PE', 120_000, 100)], { spot: 22_520 }),
      frame('09:16:30', [leg('CE', 102_000, 94), leg('PE', 120_000, 90)]),
    ]
    const existing = buildSinceOpenFlowSeries(frames, 0)
    const walls = buildOiWallHistory(frames)
    for (let index = 1; index < frames.length; index++) {
      const row = walls[index].profile[0]!
      expect(row.callShortBuildCr).toBeCloseTo(existing[index]!.byShortBuildup.get('22500:CE') ?? 0)
      expect(row.putShortBuildCr).toBeCloseTo(existing[index]!.byShortBuildup.get('22500:PE') ?? 0)
    }
  })

  it('keeps earlier points identical when future captures and closer strike spacing arrive', () => {
    const frames = [
      frame('09:15:00', [leg('CE'), leg('PE'), leg('CE', 100_000, 100, 22_600)]),
      frame('09:16:00', [leg('CE'), leg('PE', 120_000, 90), leg('CE', 100_000, 100, 22_600)]),
      frame('09:17:00', [leg('CE'), leg('PE', 150_000, 80), leg('CE', 100_000, 100, 22_550)]),
    ]
    const full = buildOiWallHistory(frames)
    for (let end = 1; end <= frames.length; end++) {
      expect(buildOiWallHistory(frames.slice(0, end))).toEqual(full.slice(0, end))
    }
  })

  it('resets both OI baseline and writing when the expiry changes', () => {
    const frames = [
      frame('09:15:00', [leg('CE'), leg('PE')]),
      frame('09:16:00', [leg('CE'), leg('PE', 120_000, 90)]),
      frame('09:17:00', [leg('CE'), leg('PE', 1_000, 20)], { expiry: '2026-11-10' }),
      frame('09:18:00', [leg('CE'), leg('PE', 11_000, 10)], { expiry: '2026-11-10' }),
    ]
    const points = buildOiWallHistory(frames)
    expect(points[2].baselineAt).toBe(frames[2].at)
    expect(points[2].profile[0].putOiChange).toBe(0)
    expect(points[2].profile[0].putShortBuildCr).toBeNull()
    expect(points[3].profile[0].putShortBuildCr).toBeCloseTo(11.25)
  })

  it('resets the baseline on a new session even for the same expiry', () => {
    const frames = [
      frame('09:15:00', [leg('CE'), leg('PE')]),
      frame('09:16:00', [leg('CE'), leg('PE', 120_000, 90)]),
      frame('09:15:00', [leg('CE'), leg('PE', 200_000, 70)], { at: '2026-10-29T09:15:00+05:30' }),
    ]
    const nextDay = buildOiWallHistory(frames)[2]
    expect(nextDay.profile[0].putOiChange).toBe(0)
    expect(nextDay.profile[0].putShortBuildCr).toBeNull()
    expect(nextDay.skippedIntervals).toBe(0)
  })

  it('excludes unknown activity across gaps but preserves observable OI change', () => {
    const frames = [
      frame('09:15:00', [leg('CE'), leg('PE')]),
      frame('09:16:00', [leg('CE'), leg('PE', 110_000, 90)]),
      frame('09:20:00', [leg('CE'), leg('PE', 300_000, 70)]),
      frame('09:21:00', [leg('CE'), leg('PE', 310_000, 60)]),
    ]
    const points = buildOiWallHistory(frames)
    expect(points[2].skippedIntervals).toBe(1)
    expect(points[2].profile[0].putOiChange).toBe(200_000)
    expect(points[2].profile[0].putShortBuildCr).toBeCloseTo(11.25)
    expect(points[3].profile[0].putShortBuildCr).toBeCloseTo(22.5)
  })

  it('does not invent baseline values or a put wall when a leg is missing', () => {
    const points = buildOiWallHistory([
      frame('09:15:00', [leg('CE')]),
      frame('09:16:00', [leg('CE'), leg('PE', 120_000, 90)]),
      frame('09:17:00', [leg('CE'), leg('PE', 130_000, 80)]),
    ])
    expect(points[0].profile[0].putOi).toBeNull()
    expect(points[0].profile[0].dominantSide).toBeNull()
    expect(points[1].profile[0].putOiChange).toBeNull()
    expect(points[1].profile[0].putShortBuildCr).toBeNull()
    expect(points[2].profile[0].putOiChange).toBeNull()
    expect(points[2].profile[0].putShortBuildCr).toBeCloseTo(11.25)
  })

  it('marks late capture baselines explicitly', () => {
    const [point] = buildOiWallHistory([frame('10:45:00', [leg('CE'), leg('PE')])])
    expect(point.baselineAt).toContain('10:45:00')
    expect(point.hasOpeningBaseline).toBe(false)
    expect(point.profile[0].putOiChange).toBe(0)
  })

  it('hides the known CAS spot artifact and avoids valuing activity at that price', () => {
    const points = buildOiWallHistory([
      frame('15:19:30', [leg('CE'), leg('PE')]),
      frame('15:20:00', [leg('CE'), leg('PE', 120_000, 90)], { spot: 23_000 }),
      frame('15:20:30', [leg('CE'), leg('PE', 130_000, 80)]),
    ])
    expect(points[1].spot).toBeNull()
    expect(points[1].skippedIntervals).toBe(1)
    expect(points[1].profile[0].putShortBuildCr).toBeNull()
    expect(points[2].spot).toBe(22_500)
    expect(points[2].profile[0].putShortBuildCr).toBeCloseTo(11.25)
  })
})
