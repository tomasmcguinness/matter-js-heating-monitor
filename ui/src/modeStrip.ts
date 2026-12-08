import type uPlot from "uplot";
import type { ModeSpan } from "./historyData";

// The heat pump's mode strip drawn under a chart's plot area, shared by the day charts
// (HistoryChart.tsx) and the full-screen timeline (HistoryTimeline.tsx). Kept out of the component
// modules because a module that exports both components and plain functions breaks React Fast
// Refresh.

// The width of each y axis, values and label together. Fixed rather than left to uPlot, so that
// a chart reading "10000" lines up with one reading "2.5".
export const Y_AXIS_PX = 56;
export const Y_LABEL_PX = 20;

// The strip's colours, and its height in CSS pixels. Idle time is left blank; time with no recorded
// mode is grey, so an outage reads differently from the heat pump being off.
export const MODE_COLOURS = {
  heating: "#fd7e14",
  hotWater: "#6f42c1",
  noData: "#adb5bd",
  defrost: "#0dcaf0",
  daylight: "#ffd43b",
  night: "#343a40",
} as const;
export const MODE_LABELS = {
  heating: "Heating",
  hotWater: "Hot water",
  noData: "No data",
  defrost: "Defrost",
  daylight: "Daylight",
  night: "Night",
} as const;
export type StripMode = keyof typeof MODE_COLOURS;
// The order the legends list the strip's kinds in.
export const STRIP_MODES: readonly StripMode[] = ["heating", "hotWater", "noData", "defrost", "daylight", "night"];
export const MODE_BAR_PX = 8;
// Clear space above and below the strip, between the plot's bottom edge and the time labels.
export const MODE_BAR_MARGIN_PX = 3;
// Defrost has a thinner row of its own, just under the mode strip. It overlaps a heating or hot
// water run rather than replacing it, so sharing the strip would hide whichever was drawn first --
// on its own row a defrost in the middle of a hot water run shows as both.
export const DEFROST_BAR_PX = 4;
export const DEFROST_GAP_PX = 1;
// Daylight and night have the bottom row, so sunrise and sunset read straight down from a run above.
export const SUN_BAR_PX = 4;
export const SUN_GAP_PX = 1;

const isRunMode = (mode: ModeSpan["mode"]) => mode === "heating" || mode === "hotWater" || mode === "noData";
const isSunMode = (mode: ModeSpan["mode"]) => mode === "daylight" || mode === "night";

// Whether the spans include a heating or hot water run, rather than only defrosts or the sun. A
// chart given defrosts alone (the heat balance charts) draws just the defrost row, with no empty
// strip above it.
export const hasRunModes = (modes: ModeSpan[] | undefined) => !!modes?.some((span) => isRunMode(span.mode));

// The height of a kind's row, for its legend swatch too.
export const rowPx = (mode: StripMode) => (mode === "defrost" ? DEFROST_BAR_PX : isSunMode(mode) ? SUN_BAR_PX : MODE_BAR_PX);

// The rows the spans need, top to bottom: the mode strip, a defrost row, the daylight row. Each is
// there only when some span is drawn on it.
function rows(modes: ModeSpan[] | undefined) {
  return {
    run: hasRunModes(modes),
    defrost: !!modes?.some((span) => span.mode === "defrost"),
    sun: !!modes?.some((span) => isSunMode(span.mode)),
  };
}

// The axis height the strip takes: its rows, the gaps between them and a margin above and below.
export function stripHeightPx(modes: ModeSpan[] | undefined) {
  const r = rows(modes);
  const heights = [r.run && MODE_BAR_PX, r.defrost && DEFROST_BAR_PX, r.sun && SUN_BAR_PX].filter((h): h is number => !!h);

  if (heights.length === 0) {
    return 0;
  }

  return 2 * MODE_BAR_MARGIN_PX + heights.reduce((a, b) => a + b, 0) + (heights.length - 1) * DEFROST_GAP_PX;
}

const clock = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// A legend entry's text. Over a single day, daylight carries that day's sunrise and sunset.
export function stripLabel(mode: StripMode, modes: ModeSpan[]) {
  if (mode === "daylight") {
    const days = modes.filter((span) => span.mode === "daylight");
    const nights = modes.filter((span) => span.mode === "night");

    if (days.length === 1 && nights.length > 0) {
      const rise = nights.some((n) => n.to === days[0].from) ? clock(days[0].from) : null;
      const set = nights.some((n) => n.from === days[0].to) ? clock(days[0].to) : null;

      if (rise && set) {
        return `Daylight ${rise}–${set}`;
      }
    }
  }

  return MODE_LABELS[mode];
}

// The kinds a legend lists: heating and hot water whenever the strip is drawn, the rest only when
// they occur.
export function legendModes(modes: ModeSpan[] | undefined): StripMode[] {
  if (!modes || modes.length === 0) {
    return [];
  }

  return STRIP_MODES.filter(
    (mode) => ((mode === "heating" || mode === "hotWater") && hasRunModes(modes)) || modes.some((span) => span.mode === mode)
  );
}

// Fills each span just under the plot area, in the x axis's tick zone, so the strip never covers a
// line running along the bottom of the plot. Positions come from the x scale, so the strip stays
// aligned with the lines and the synced cursor whatever the chart's own points are.
export function drawModes(u: uPlot, modes: ModeSpan[]) {
  const { ctx, bbox } = u;
  const r = rows(modes);
  const px = devicePixelRatio;
  const barHeight = MODE_BAR_PX * px;
  const top = bbox.top + bbox.height + MODE_BAR_MARGIN_PX * px;
  const defrostTop = r.run ? top + barHeight + DEFROST_GAP_PX * px : top;
  const defrostHeight = DEFROST_BAR_PX * px;
  const sunTop = r.defrost ? defrostTop + defrostHeight + SUN_GAP_PX * px : r.run ? top + barHeight + SUN_GAP_PX * px : top;
  const sunHeight = SUN_BAR_PX * px;
  const right = bbox.left + bbox.width;

  ctx.save();

  for (const span of modes) {
    const x0 = Math.max(bbox.left, u.valToPos(span.from, "x", true));
    const x1 = Math.min(right, u.valToPos(span.to, "x", true));

    if (x1 > x0) {
      ctx.fillStyle = MODE_COLOURS[span.mode];

      if (span.mode === "defrost") {
        ctx.fillRect(x0, defrostTop, x1 - x0, defrostHeight);
      } else if (isSunMode(span.mode)) {
        ctx.fillRect(x0, sunTop, x1 - x0, sunHeight);
      } else {
        ctx.fillRect(x0, top, x1 - x0, barHeight);
      }
    }
  }

  ctx.restore();
}
