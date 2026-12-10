// A day of history for the 3D house's playback: the home's series, and each mapped room's and
// radiator's, fetched once and sampled at the slider's time.

import type { HistoryResponse } from "../historyData";

/** Points per series: 5-minute buckets over a day. */
const POINTS = 288;

export interface Series {
  fields: string[];
  points: (number | null)[][];
  /** Seconds each point covers. */
  width: number;
}

export interface DayHistory {
  date: string;
  start: number;
  end: number;
  home: Series | null;
  rooms: Map<number, Series>;
  radiators: Map<number, Series>;
}

async function fetchSeries(url: string): Promise<Series | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const body = (await response.json()) as HistoryResponse;
    if (body.storage !== "ok" || !body.fields || !body.points?.length) return null;
    return { fields: body.fields, points: body.points, width: (body.interval ?? 5) * (body.stride ?? 1) };
  } catch {
    return null;
  }
}

export async function fetchDates(): Promise<string[]> {
  try {
    const response = await fetch("/api/history/dates");
    if (!response.ok) return [];
    const body = (await response.json()) as { dates?: string[] };
    return [...(body.dates ?? [])].sort().reverse();
  } catch {
    return [];
  }
}

export async function fetchDay(date: string, roomIds: number[], radiatorIds: number[]): Promise<DayHistory> {
  const q = `date=${date}&points=${POINTS}`;
  const [home, rooms, radiators] = await Promise.all([
    fetchSeries(`/api/history?${q}`),
    Promise.all(roomIds.map((id) => fetchSeries(`/api/history/room?id=${id}&${q}`))),
    Promise.all(radiatorIds.map((id) => fetchSeries(`/api/history/radiator?id=${id}&${q}`))),
  ]);
  const all = [home, ...rooms, ...radiators].filter((s): s is Series => s !== null);
  const times = all.flatMap((s) => [s.points[0][0] as number, (s.points[s.points.length - 1][0] as number) + s.width]);
  const [y, m, d] = date.split("-").map(Number);
  const midnight = new Date(y, m - 1, d).getTime() / 1000;
  return {
    date,
    start: times.length ? Math.min(...times) : midnight,
    end: times.length ? Math.max(...times) : midnight + 86400,
    home,
    rooms: new Map(roomIds.flatMap((id, k) => (rooms[k] ? [[id, rooms[k]!] as const] : []))),
    radiators: new Map(radiatorIds.flatMap((id, k) => (radiators[k] ? [[id, radiators[k]!] as const] : []))),
  };
}

/** The series' row covering time `t`, or null if nothing was recorded near it. */
export function rowAt(series: Series | null | undefined, t: number): (number | null)[] | null {
  if (!series) return null;
  const pts = series.points;
  let lo = 0;
  let hi = pts.length - 1;
  if (t < (pts[0][0] as number)) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((pts[mid][0] as number) <= t) lo = mid;
    else hi = mid - 1;
  }
  return t - (pts[lo][0] as number) <= series.width * 2 ? pts[lo] : null;
}

/** A field's value in a row, by the field's name; null if absent. */
export function field(series: Series | null | undefined, row: (number | null)[] | null, name: string): number | null {
  if (!series || !row) return null;
  const col = series.fields.indexOf(name);
  if (col < 0) return null;
  const v = row[col + 1];
  return v === undefined ? null : v;
}
