// The sun's position and daily times (domain/sun.ts), against NOAA's solar
// calculator for London, and the polar cases.

import { describe, expect, it } from 'vitest'
import { sunPosition, sunTimes } from '../src/domain/sun.js'
import { at } from './helpers.js'

const LONDON = [51.5074, -0.1278] as const
const TROMSO = [69.6492, 18.9553] as const

/** Within two minutes. */
const near = (actual: number | null, expected: number) => {
  expect(actual).not.toBeNull()
  expect(Math.abs(actual! - expected)).toBeLessThanOrEqual(120)
}

describe('sun', () => {
  it('gives London sunrise and sunset in local time', () => {
    const june = sunTimes('2026-06-21', ...LONDON)
    near(june.sunrise, at('2026-06-21', 4, 43))
    near(june.sunset, at('2026-06-21', 21, 21))
    expect(june.daylightS).toBeGreaterThan(16.5 * 3600)

    const december = sunTimes('2026-12-21', ...LONDON)
    near(december.sunrise, at('2026-12-21', 8, 4))
    near(december.sunset, at('2026-12-21', 15, 53))
    expect(december.daylightS).toBeLessThan(8 * 3600)

    // The clocks go forward at 01:00, and `at` counts from midnight: 06:43 BST. Nine
    // days past the equinox, the day is about 12 h 46 m.
    const dst = sunTimes('2026-03-29', ...LONDON)
    near(dst.sunrise, at('2026-03-29', 5, 43))
    expect(Math.abs(dst.daylightS - (12 * 3600 + 46 * 60))).toBeLessThan(180)
  })

  it('gives the elevation and azimuth', () => {
    // Solar noon at midsummer: 90 - 51.51 + 23.44.
    const noon = sunPosition(at('2026-06-21', 13, 2), ...LONDON)
    expect(noon.elevation).toBeCloseTo(61.93, 0)
    expect(Math.abs(noon.azimuth - 180)).toBeLessThan(2)
    const morning = sunPosition(at('2026-06-21', 8), ...LONDON)
    expect(morning.azimuth).toBeGreaterThan(80)
    expect(morning.azimuth).toBeLessThan(110)
    expect(sunPosition(at('2026-12-21', 0), ...LONDON).elevation).toBeLessThan(-50)
  })

  it('reports polar day and polar night', () => {
    expect(sunTimes('2026-06-21', ...TROMSO)).toEqual({ sunrise: null, sunset: null, daylightS: 86400 })
    expect(sunTimes('2026-12-21', ...TROMSO)).toEqual({ sunrise: null, sunset: null, daylightS: 0 })
  })
})
