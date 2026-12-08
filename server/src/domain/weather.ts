// The weather record (no firmware counterpart): built from Open-Meteo values
// plus the sun's position, stored in the history as KIND_WEATHER, and read
// back in plain units by GET /api/weather and the InfluxDB export.

import { KIND_WEATHER, W, fieldCount } from '../storage/index.js'
import { SUNRISE_ELEVATION, sunPosition } from './sun.js'

/** Open-Meteo readings in its own units (wind_speed_unit=ms); null or absent when missing. */
export interface WeatherValues {
  temperature_2m?: number | null
  relative_humidity_2m?: number | null
  wind_speed_10m?: number | null
  wind_gusts_10m?: number | null
  wind_direction_10m?: number | null
  cloud_cover?: number | null
  shortwave_radiation?: number | null
  direct_radiation?: number | null
  diffuse_radiation?: number | null
  precipitation?: number | null
  pressure_msl?: number | null
}

export interface WeatherFieldDef {
  field: number
  /** The name in /api/weather and InfluxDB. */
  name: string
  /** stored value / divisor = value in the field's unit. */
  divisor: number
  flag?: boolean
}

export const WEATHER_FIELDS: readonly WeatherFieldDef[] = [
  { field: W.tempC100, name: 'temperature_c', divisor: 100 },
  { field: W.humidityC100, name: 'humidity_pct', divisor: 100 },
  { field: W.windSpeedDms, name: 'wind_speed_ms', divisor: 10 },
  { field: W.windGustDms, name: 'wind_gust_ms', divisor: 10 },
  { field: W.windDirDeg, name: 'wind_direction_deg', divisor: 1 },
  { field: W.cloudCoverPct, name: 'cloud_cover_pct', divisor: 1 },
  { field: W.shortwaveWm2, name: 'solar_radiation_wm2', divisor: 1 },
  { field: W.directWm2, name: 'direct_radiation_wm2', divisor: 1 },
  { field: W.diffuseWm2, name: 'diffuse_radiation_wm2', divisor: 1 },
  { field: W.precipDmm, name: 'precipitation_mm', divisor: 10 },
  { field: W.pressureDhPa, name: 'pressure_hpa', divisor: 10 },
  { field: W.sunElevationC100, name: 'sun_elevation_deg', divisor: 100 },
  { field: W.sunAzimuthC100, name: 'sun_azimuth_deg', divisor: 100 },
  { field: W.isDay, name: 'is_day', divisor: 1, flag: true },
]

const scaled = (v: number | null | undefined, k: number): number | null =>
  v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * k)

/** A weather record at unix second `ts` for a location. The sun's columns are always filled. */
export function weatherRow(ts: number, v: WeatherValues, latitude: number, longitude: number): (number | null)[] {
  const r: (number | null)[] = new Array(fieldCount(KIND_WEATHER)).fill(null)
  r[W.tempC100] = scaled(v.temperature_2m, 100)
  r[W.humidityC100] = scaled(v.relative_humidity_2m, 100)
  r[W.windSpeedDms] = scaled(v.wind_speed_10m, 10)
  r[W.windGustDms] = scaled(v.wind_gusts_10m, 10)
  r[W.windDirDeg] = scaled(v.wind_direction_10m, 1)
  r[W.cloudCoverPct] = scaled(v.cloud_cover, 1)
  r[W.shortwaveWm2] = scaled(v.shortwave_radiation, 1)
  r[W.directWm2] = scaled(v.direct_radiation, 1)
  r[W.diffuseWm2] = scaled(v.diffuse_radiation, 1)
  r[W.precipDmm] = scaled(v.precipitation, 10)
  r[W.pressureDhPa] = scaled(v.pressure_msl, 10)
  const sun = sunPosition(ts, latitude, longitude)
  r[W.sunElevationC100] = Math.round(sun.elevation * 100)
  r[W.sunAzimuthC100] = Math.round(sun.azimuth * 100)
  r[W.isDay] = sun.elevation > SUNRISE_ELEVATION ? 1 : 0
  return r
}

/** True when a record holds any Open-Meteo reading, not only the sun's position. */
export function hasWeather(row: (number | null)[]): boolean {
  return row.slice(0, W.pressureDhPa + 1).some(v => v !== null)
}

/** A record in plain units, keyed by field name; missing readings are null. */
export function weatherJson(row: (number | null)[]): Record<string, number | null> {
  const out: Record<string, number | null> = {}
  for (const d of WEATHER_FIELDS) {
    const v = row[d.field]
    out[d.name] = v === null || v === undefined ? null : v / d.divisor
  }
  return out
}
