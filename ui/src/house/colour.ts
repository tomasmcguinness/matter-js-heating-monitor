// Colours for the 3D house: rooms by temperature, radiators by output.

export type ColourMode = "target" | "absolute";

export const NO_DATA = "#9aa0a6";

type Rgb = [number, number, number];

const hex = ([r, g, b]: Rgb) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (t: number) => Math.min(1, Math.max(0, t));

function ramp(stops: Rgb[], t: number): string {
  const x = clamp01(t) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  return hex(mix(stops[i], stops[i + 1], x - i));
}

// Diverging: too cold is blue, at target is near white, too warm is red.
const DIVERGING: Rgb[] = [[33, 102, 172], [146, 197, 222], [247, 247, 247], [244, 165, 130], [178, 24, 43]];
// Sequential: cool to warm.
const SEQUENTIAL: Rgb[] = [[49, 54, 149], [116, 173, 209], [224, 243, 248], [254, 224, 144], [244, 109, 67], [165, 0, 38]];

/** How far either side of target the diverging scale reaches (°C). */
export const TARGET_SPAN = 2;
export const ABSOLUTE_RANGE: [number, number] = [15, 25];

/** A room's colour; temperatures in °C. */
export function roomColour(mode: ColourMode, temperature: number | null, target: number | null): string {
  if (temperature === null) return NO_DATA;
  if (mode === "target") {
    if (target === null) return NO_DATA;
    return ramp(DIVERGING, (temperature - target + TARGET_SPAN) / (2 * TARGET_SPAN));
  }
  return ramp(SEQUENTIAL, (temperature - ABSOLUTE_RANGE[0]) / (ABSOLUTE_RANGE[1] - ABSOLUTE_RANGE[0]));
}

/** The legend's gradient, as CSS. */
export function legendGradient(mode: ColourMode): string {
  const stops = mode === "target" ? DIVERGING : SEQUENTIAL;
  return `linear-gradient(to right, ${stops.map(hex).join(", ")})`;
}

const RAD_OFF: Rgb = [200, 200, 200];
const RAD_WARM: Rgb = [253, 174, 97];
const RAD_HOT: Rgb = [215, 48, 39];

/** A radiator by its output as a share of its dT50 rating: 0 is off; a heat pump at 35-45 °C flow
 *  runs them at roughly 0.1-0.35, so that range gets most of the scale. */
export function radiatorColour(fraction: number | null): { colour: string; glow: number } {
  if (fraction === null || fraction <= 0) return { colour: hex(RAD_OFF), glow: 0 };
  const t = clamp01(fraction / 0.35);
  return { colour: hex(t < 0.5 ? mix(RAD_OFF, RAD_WARM, t * 2) : mix(RAD_WARM, RAD_HOT, (t - 0.5) * 2)), glow: 0.15 + 0.6 * t };
}

/** The ground's tint by outdoor temperature (°C). */
export function groundColour(outdoor: number | null): string {
  if (outdoor === null) return "#d9dcd6";
  return ramp([[200, 220, 240], [220, 225, 215], [215, 220, 190]], (outdoor + 5) / 25);
}
