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
export const MODE_COLOURS = { heating: "#fd7e14", hotWater: "#6f42c1", noData: "#adb5bd", defrost: "#0dcaf0" } as const;
export const MODE_LABELS = { heating: "Heating", hotWater: "Hot water", noData: "No data", defrost: "Defrost" } as const;
export const MODE_BAR_PX = 8;
// Clear space above and below the strip, between the plot's bottom edge and the time labels.
export const MODE_BAR_MARGIN_PX = 3;
// Defrost has a thinner row of its own, just under the mode strip. It overlaps a heating or hot
// water run rather than replacing it, so sharing the strip would hide whichever was drawn first --
// on its own row a defrost in the middle of a hot water run shows as both.
export const DEFROST_BAR_PX = 4;
export const DEFROST_GAP_PX = 1;

// Whether the spans include a heating or hot water run, rather than only defrosts. A chart given
// defrosts alone (the heat balance charts) draws just the defrost row, with no empty strip above it.
export const hasRunModes = (modes: ModeSpan[] | undefined) => !!modes?.some((span) => span.mode !== "defrost");

// The axis height the strip takes: the mode strip, plus a defrost row under it when the day has one.
export function stripHeightPx(modes: ModeSpan[] | undefined) {
  const hasDefrost = !!modes?.some((span) => span.mode === "defrost");

  if (!hasRunModes(modes)) {
    return hasDefrost ? DEFROST_BAR_PX + 2 * MODE_BAR_MARGIN_PX : 0;
  }

  return MODE_BAR_PX + 2 * MODE_BAR_MARGIN_PX + (hasDefrost ? DEFROST_GAP_PX + DEFROST_BAR_PX : 0);
}

// Fills each span just under the plot area, in the x axis's tick zone, so the strip never covers a
// line running along the bottom of the plot. Positions come from the x scale, so the strip stays
// aligned with the lines and the synced cursor whatever the chart's own points are.
export function drawModes(u: uPlot, modes: ModeSpan[]) {
  const { ctx, bbox } = u;
  const barHeight = MODE_BAR_PX * devicePixelRatio;
  const top = bbox.top + bbox.height + MODE_BAR_MARGIN_PX * devicePixelRatio;
  const defrostTop = hasRunModes(modes) ? top + barHeight + DEFROST_GAP_PX * devicePixelRatio : top;
  const defrostHeight = DEFROST_BAR_PX * devicePixelRatio;
  const right = bbox.left + bbox.width;

  ctx.save();

  for (const span of modes) {
    const x0 = Math.max(bbox.left, u.valToPos(span.from, "x", true));
    const x1 = Math.min(right, u.valToPos(span.to, "x", true));

    if (x1 > x0) {
      ctx.fillStyle = MODE_COLOURS[span.mode];

      if (span.mode === "defrost") {
        ctx.fillRect(x0, defrostTop, x1 - x0, defrostHeight);
      } else {
        ctx.fillRect(x0, top, x1 - x0, barHeight);
      }
    }
  }

  ctx.restore();
}
