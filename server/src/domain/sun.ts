// The sun's position, sunrise and sunset, worked out locally from NOAA's
// solar calculator equations (no firmware counterpart). Accurate to about a
// minute at mid latitudes, which is plenty for relating heat loss to daylight.

import { addDays, dayStart } from '../util/time.js'

const RAD = Math.PI / 180
const DEG = 180 / Math.PI
/** The sun's centre this far below the horizon is sunrise or sunset: refraction plus its radius. */
export const SUNRISE_ELEVATION = -0.833

/** Declination (degrees) and equation of time (minutes) at unix second `ts`. */
function solar(ts: number): { decl: number; eqTime: number } {
  const jd = ts / 86400 + 2440587.5
  const t = (jd - 2451545) / 36525
  const l0 = (((280.46646 + t * (36000.76983 + t * 0.0003032)) % 360) + 360) % 360
  const m = 357.52911 + t * (35999.05029 - 0.0001537 * t)
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t)
  const c =
    Math.sin(m * RAD) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * m * RAD) * (0.019993 - 0.000101 * t) +
    Math.sin(3 * m * RAD) * 0.000289
  const omega = 125.04 - 1934.136 * t
  const lambda = l0 + c - 0.00569 - 0.00478 * Math.sin(omega * RAD)
  const eps0 = 23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60
  const eps = eps0 + 0.00256 * Math.cos(omega * RAD)
  const decl = Math.asin(Math.sin(eps * RAD) * Math.sin(lambda * RAD)) * DEG
  const y = Math.tan((eps / 2) * RAD) ** 2
  const eqTime =
    4 *
    DEG *
    (y * Math.sin(2 * l0 * RAD) -
      2 * e * Math.sin(m * RAD) +
      4 * e * y * Math.sin(m * RAD) * Math.cos(2 * l0 * RAD) -
      0.5 * y * y * Math.sin(4 * l0 * RAD) -
      1.25 * e * e * Math.sin(2 * m * RAD))
  return { decl, eqTime }
}

/** Elevation above the horizon and azimuth clockwise from north, in degrees, without refraction. */
export function sunPosition(ts: number, latitude: number, longitude: number): { elevation: number; azimuth: number } {
  const { decl, eqTime } = solar(ts)
  const utcMinutes = (((ts % 86400) + 86400) % 86400) / 60
  const trueSolar = (((utcMinutes + eqTime + 4 * longitude) % 1440) + 1440) % 1440
  const hourAngle = (trueSolar / 4 - 180) * RAD
  const lat = latitude * RAD
  const d = decl * RAD
  const cosZenith = Math.min(1, Math.max(-1, Math.sin(lat) * Math.sin(d) + Math.cos(lat) * Math.cos(d) * Math.cos(hourAngle)))
  const elevation = 90 - Math.acos(cosZenith) * DEG
  const azimuth = (Math.atan2(Math.sin(hourAngle), Math.cos(hourAngle) * Math.sin(lat) - Math.tan(d) * Math.cos(lat)) * DEG + 540) % 360
  return { elevation, azimuth }
}

export interface SunTimes {
  /** Unix seconds; null when the sun does not rise or does not set that day. */
  sunrise: number | null
  sunset: number | null
  /** Seconds between them: 86400 in polar day, 0 in polar night. */
  daylightS: number
}

/**
 * The event's time, starting from `guess` and refined at each estimate.
 * `sign` is -1 for sunrise, +1 for sunset. 'up' or 'down' when the sun stays up or down all day.
 */
function event(guess: number, latitude: number, longitude: number, sign: -1 | 1): number | 'up' | 'down' {
  let ts = guess
  for (let i = 0; i < 3; i++) {
    const { decl, eqTime } = solar(ts)
    const lat = latitude * RAD
    const d = decl * RAD
    const cosH = Math.cos((90 - SUNRISE_ELEVATION) * RAD) / (Math.cos(lat) * Math.cos(d)) - Math.tan(lat) * Math.tan(d)
    if (cosH > 1) return 'down'
    if (cosH < -1) return 'up'
    const h = Math.acos(cosH) * DEG
    // Minutes after the UTC midnight of the day containing ts.
    const utcMidnight = Math.floor(ts / 86400) * 86400
    let next = utcMidnight + Math.round((720 - 4 * longitude - eqTime + sign * 4 * h) * 60)
    // The event nearest the guess, whichever UTC day that falls on.
    while (next - guess > 43200) next -= 86400
    while (guess - next > 43200) next += 86400
    ts = next
  }
  return ts
}

/** Sunrise and sunset on a local date. */
export function sunTimes(date: string, latitude: number, longitude: number): SunTimes {
  const start = dayStart(date)
  const end = dayStart(addDays(date, 1))
  const noon = Math.round((start + end) / 2)
  const rise = event(noon - 6 * 3600, latitude, longitude, -1)
  const set = event(noon + 6 * 3600, latitude, longitude, 1)
  if (typeof rise !== 'number' || typeof set !== 'number') {
    const up = rise === 'up' || set === 'up'
    return { sunrise: null, sunset: null, daylightS: up ? end - start : 0 }
  }
  return { sunrise: rise, sunset: set, daylightS: Math.max(0, set - rise) }
}
