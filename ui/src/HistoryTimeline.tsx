import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import {
  HOME_COL,
  HOME_FIELDS,
  fieldsMatch,
  localMidnight,
  mergeDays,
  shiftDate,
  toPlotData,
  todayISO,
  type HistoryResponse,
  type ModeSpan,
} from "./historyData";
import {
  DEFROST_BAR_PX,
  DEFROST_GAP_PX,
  MODE_BAR_MARGIN_PX,
  MODE_BAR_PX,
  MODE_COLOURS,
  MODE_LABELS,
  Y_AXIS_PX,
  Y_LABEL_PX,
  drawModes,
} from "./modeStrip";

// The home's history as one continuous timeline, full screen. It opens on the last 24 hours with a
// few earlier days already loaded off to the left, and loads older days as the view nears the left
// end of what is loaded. It uses only the per-day GET /api/history and GET /api/history/dates, so it
// works against the firmware as well.
//
// The scroller holds a spacer as wide as the loaded span at one screen per day, and the charts sit
// in a stage that sticks to its left edge. Scrolling moves the x scale of every pane rather than
// the canvases, so a canvas is only ever one screen wide however much history is loaded.

// The width of the view.
const WINDOW_SEC = 24 * 3600;
// Days loaded on opening, today included, and how many more each time the view nears the left end.
const INITIAL_DAYS = 4;
const MORE_DAYS = 2;
// Buckets asked for per day: two minutes each at the default 5 s interval.
const DAY_POINTS = 720;
// How far back to go when the device could not say where its history starts.
const MAX_DAYS_BACK = 400;
const REFRESH_MS = 60_000;
// Room under each pane's plot for uPlot's legend row.
const LEGEND_PX = 30;
// The bottom pane's strip of heat pump modes, with room for a defrost row.
const STRIP_PX = MODE_BAR_PX + 2 * MODE_BAR_MARGIN_PX + DEFROST_GAP_PX + DEFROST_BAR_PX;
const STORAGE_KEY = "historyTimeline.series";

type SeriesDef = { key: string; label: string; stroke: string; col: number; scale: number };
type Group = { id: string; title: string; unit: string; decimals: number; series: SeriesDef[] };

const GROUPS: Group[] = [
  {
    id: "power",
    title: "Power",
    unit: "W",
    decimals: 0,
    series: [
      { key: "heatPower", label: "Heat out", stroke: "#d9534f", col: HOME_COL.heatPower, scale: 1 },
      { key: "elecPower", label: "Electricity in", stroke: "#0275d8", col: HOME_COL.elecPower, scale: 1 },
    ],
  },
  {
    id: "temperature",
    title: "Temperature",
    unit: "°C",
    decimals: 1,
    series: [
      { key: "flowTemp", label: "Flow", stroke: "#d9534f", col: HOME_COL.flowTemp, scale: 0.01 },
      { key: "returnTemp", label: "Return", stroke: "#5bc0de", col: HOME_COL.returnTemp, scale: 0.01 },
      { key: "outdoorTemp", label: "Outdoor", stroke: "#5cb85c", col: HOME_COL.outdoorTemp, scale: 0.01 },
      { key: "indoorTemp", label: "Average indoor", stroke: "#f0ad4e", col: HOME_COL.averageInternalTemp, scale: 0.01 },
    ],
  },
  {
    id: "humidity",
    title: "Humidity",
    unit: "%",
    decimals: 0,
    series: [
      { key: "outdoorHumidity", label: "Outdoor humidity", stroke: "#20c997", col: HOME_COL.outdoorHumidity, scale: 0.01 },
    ],
  },
  {
    id: "cop",
    title: "COP",
    unit: "",
    decimals: 2,
    series: [{ key: "cop", label: "COP", stroke: "#9354d9", col: HOME_COL.cop, scale: 0.01 }],
  },
];

const DEFAULT_SHOWN = ["heatPower", "elecPower", "flowTemp", "returnTemp", "outdoorTemp", "indoorTemp"];

function loadShown(): Set<string> {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (Array.isArray(saved)) {
      return new Set(saved.filter((k): k is string => typeof k === "string"));
    }
  } catch {
    /* fall back to the defaults */
  }
  return new Set(DEFAULT_SHOWN);
}

async function fetchDay(date: string): Promise<HistoryResponse> {
  const response = await fetch(`/api/history?date=${date}&points=${DAY_POINTS}`);
  if (!response.ok) {
    throw new Error(`Request failed: ${response.status}`);
  }
  return response.json();
}

type View = { min: number; max: number };

const formatTime = (ts: number) =>
  new Date(ts * 1000).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

// A faint line at each local midnight in view, and on the top pane the date beside it, so the day
// stays clear while scrolling. Stepped by calendar day, so a clock change does not skew it.
function drawMidnights(u: uPlot, labelled: boolean) {
  const { ctx, bbox } = u;
  const min = u.scales.x.min;
  const max = u.scales.x.max;

  if (min == null || max == null) {
    return;
  }

  const day = new Date(min * 1000);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() + 1);

  ctx.save();
  ctx.strokeStyle = "rgba(108, 117, 125, 0.5)";
  ctx.fillStyle = "#6c757d";
  ctx.lineWidth = devicePixelRatio;
  ctx.font = `${11 * devicePixelRatio}px system-ui, sans-serif`;
  ctx.textBaseline = "top";

  for (; day.getTime() / 1000 <= max; day.setDate(day.getDate() + 1)) {
    const x = Math.round(u.valToPos(day.getTime() / 1000, "x", true));

    ctx.beginPath();
    ctx.setLineDash([4 * devicePixelRatio, 4 * devicePixelRatio]);
    ctx.moveTo(x, bbox.top);
    ctx.lineTo(x, bbox.top + bbox.height);
    ctx.stroke();

    if (labelled) {
      const label = day.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
      ctx.fillText(label, x + 4 * devicePixelRatio, bbox.top + 2 * devicePixelRatio);
    }
  }

  ctx.restore();
}

type PaneProps = {
  group: Group;
  shown: SeriesDef[];
  data: uPlot.AlignedData;
  modes: ModeSpan[];
  isTop: boolean;
  isBottom: boolean;
  width: number;
  height: number;
  getView: () => View;
  register: (id: string, plot: uPlot | null) => void;
};

// One unit's worth of series on its own plot. Rebuilt when the series shown or its place in the
// stack change; new data, new modes and a new size are applied to the plot it has.
function TimelinePane({ group, shown, data, modes, isTop, isBottom, width, height, getView, register }: PaneProps) {
  const holder = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const dataRef = useRef(data);
  const modesRef = useRef(modes);
  const sizeRef = useRef({ width, height });
  // Read by the build and draw hook below, which outlive the render that made them.
  useLayoutEffect(() => {
    dataRef.current = data;
    modesRef.current = modes;
    sizeRef.current = { width, height };
  });

  const shownKey = shown.map((s) => s.key).join(",");

  useEffect(() => {
    if (!holder.current) {
      return;
    }

    const valueOf = (_u: uPlot, v: number | null) =>
      v === null || v === undefined ? "--" : `${v.toFixed(group.decimals)} ${group.unit}`.trim();

    const u = new uPlot(
      {
        width: sizeRef.current.width,
        height: Math.max(sizeRef.current.height - LEGEND_PX, 50),
        // Dragging pans the timeline (see HistoryTimeline), so uPlot's drag-to-zoom is off.
        cursor: { sync: { key: "history", setSeries: false }, drag: { x: false, y: false } },
        scales: {
          x: {
            time: true,
            range: (): uPlot.Range.MinMax => {
              const view = getView();
              return [view.min, view.max];
            },
          },
        },
        series: [
          { label: "Time", value: (_u, v) => (v == null ? "--" : formatTime(v)) },
          ...shown.map((s) => ({
            label: s.label,
            stroke: s.stroke,
            width: 1.5,
            spanGaps: false,
            value: valueOf,
          })),
        ],
        hooks: {
          draw: [
            (u: uPlot) => {
              drawMidnights(u, isTop);
              if (isBottom && modesRef.current.length > 0) {
                drawModes(u, modesRef.current);
              }
            },
          ],
        },
        axes: [
          // Only the bottom pane carries the time axis, with its ticks lengthened over the mode strip.
          isBottom ? { ticks: { size: STRIP_PX }, size: 50 + STRIP_PX - 10 } : { show: false },
          // The same fixed space on both sides of every pane, so their plot areas line up.
          { label: group.unit || " ", size: Y_AXIS_PX, labelSize: Y_LABEL_PX },
          { label: " ", scale: "y", side: 1, grid: { show: false }, ticks: { show: false }, values: () => [], size: Y_AXIS_PX, labelSize: Y_LABEL_PX },
        ],
      },
      dataRef.current,
      holder.current
    );

    plot.current = u;
    register(group.id, u);

    return () => {
      register(group.id, null);
      u.destroy();
      plot.current = null;
    };
    // `shown` is keyed by shownKey; getView and register are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group, shownKey, isTop, isBottom]);

  useEffect(() => {
    const u = plot.current;
    if (u && u.data !== data) {
      u.setData(data, false);
      u.setScale("x", getView());
    }
  }, [data, getView]);

  useEffect(() => {
    plot.current?.redraw(false);
  }, [modes]);

  useEffect(() => {
    plot.current?.setSize({ width, height: Math.max(height - LEGEND_PX, 50) });
  }, [width, height]);

  return <div ref={holder} style={{ height }} />;
}

function HistoryTimeline() {
  const navigate = useNavigate();

  const [shownKeys, setShownKeys] = useState<Set<string>>(loadShown);
  const [days, setDays] = useState<Map<string, HistoryResponse>>(new Map());
  // The oldest day asked for. The spacer reaches back to its midnight as soon as it is requested, so
  // the view can be scrolled there while it loads.
  const [oldest, setOldest] = useState<string>(todayISO());
  // The right-hand end of the timeline: now, moved on at each refresh.
  const [end, setEnd] = useState<number>(() => Date.now() / 1000);
  const [busy, setBusy] = useState(false);
  const [atStart, setAtStart] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [size, setSize] = useState({ width: 0, height: 0 });

  const scroller = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const rangeLabel = useRef<HTMLSpanElement>(null);
  const plots = useRef(new Map<string, uPlot>());

  // The view's right-hand edge in unix seconds, and whether it is held at `end`. Kept in refs and
  // applied straight to the plots, so scrolling does not re-render.
  const viewMax = useRef(end);
  const pinned = useRef(true);
  // Where history starts: undefined until /api/history/dates answers, null if it could not say.
  const earliest = useRef<string | null | undefined>(undefined);
  const oldestRef = useRef(oldest);
  const inFlight = useRef(0);
  const geometry = useRef({ spacerW: 0, viewportPx: 0, end });
  // applyView, for the loaders to call once days land: a view left at the edge of what was loaded
  // asks for more then, without waiting for the next scroll.
  const applyRef = useRef<() => void>(() => {});

  const getView = useCallback((): View => ({ min: viewMax.current - WINDOW_SEC, max: viewMax.current }), []);

  const register = useCallback((id: string, plot: uPlot | null) => {
    if (plot) {
      plots.current.set(id, plot);
      plot.setScale("x", getView());
    } else {
      plots.current.delete(id);
    }
  }, [getView]);

  const close = useCallback(() => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {
        /* already left */
      });
    }
    navigate("/history");
  }, [navigate]);

  // Loads days one at a time, to be gentle on the ESP32, adding each as it lands.
  const loadDates = useCallback(async (dates: string[]) => {
    inFlight.current++;
    setBusy(true);

    try {
      for (const date of dates) {
        try {
          const body = await fetchDay(date);

          if (body.storage === "unavailable") {
            setUnavailable(true);
            continue;
          }
          if (!fieldsMatch(body, HOME_FIELDS)) {
            setError(`Unexpected field order from the device: ${body.fields?.join(", ")}`);
            continue;
          }
          // A day still in the old format, or not recorded, is a gap on the timeline.
          setDays((prev) => new Map(prev).set(date, body.storage === "ok" ? body : { storage: body.storage }));
        } catch (e) {
          setError(`Couldn't load ${date}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      inFlight.current--;
      setBusy(inFlight.current > 0);
    }
  }, []);

  const canLoadOlder = useCallback(() => {
    const first = earliest.current;
    if (first === undefined) {
      return false;
    }
    const before = shiftDate(oldestRef.current, -1);
    return first === null ? before >= shiftDate(todayISO(), -MAX_DAYS_BACK) : before >= first;
  }, []);

  const loadOlder = useCallback(() => {
    if (inFlight.current > 0 || !canLoadOlder()) {
      return;
    }

    const first = earliest.current;
    const next: string[] = [];

    for (let i = 1; i <= MORE_DAYS; i++) {
      const date = shiftDate(oldestRef.current, -i);
      if (first && date < first) {
        break;
      }
      next.push(date);
    }

    oldestRef.current = next[next.length - 1];
    setOldest(oldestRef.current);
    setAtStart(!canLoadOlder());
    loadDates(next).then(() => applyRef.current());
  }, [canLoadOlder, loadDates]);

  // Puts the view on every pane, writes the range into the toolbar, and asks for older days when
  // the view is within a screen of the left end of what is loaded.
  const applyView = useCallback(() => {
    const view = getView();

    for (const plot of plots.current.values()) {
      plot.setScale("x", view);
    }
    if (rangeLabel.current) {
      rangeLabel.current.textContent = `${formatTime(view.min)} – ${formatTime(view.max)}`;
    }
    if (view.min - localMidnight(oldestRef.current) < WINDOW_SEC) {
      loadOlder();
    }
  }, [getView, loadOlder]);
  useLayoutEffect(() => {
    applyRef.current = applyView;
  }, [applyView]);

  // On opening: where history starts, then today and the days before it.
  useEffect(() => {
    let cancelled = false;

    (async () => {
      const today = todayISO();

      try {
        const response = await fetch("/api/history/dates");
        const body: { dates?: string[] } = response.ok ? await response.json() : {};
        earliest.current = body.dates ? body.dates[0] ?? today : null;
      } catch {
        earliest.current = null;
      }

      if (cancelled) {
        return;
      }

      const initial = [today];
      for (let i = 1; i < INITIAL_DAYS; i++) {
        const date = shiftDate(today, -i);
        if (earliest.current && date < earliest.current) {
          break;
        }
        initial.push(date);
      }

      oldestRef.current = initial[initial.length - 1];
      setOldest(oldestRef.current);
      setAtStart(!canLoadOlder());
      await loadDates(initial);
      applyRef.current();
    })();

    return () => {
      cancelled = true;
    };
  }, [canLoadOlder, loadDates]);

  // Today again every minute, as the device writes it out. Past midnight the day before is fetched
  // once more too, to pick up its last minutes.
  useEffect(() => {
    let lastToday = todayISO();

    const timer = setInterval(() => {
      const today = todayISO();
      const dates = today === lastToday ? [today] : [lastToday, today];
      lastToday = today;
      loadDates(dates).then(() => setEnd(Date.now() / 1000));
    }, REFRESH_MS);

    return () => clearInterval(timer);
  }, [loadDates]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  // The scroller's size, which is the stage's.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) {
      return;
    }
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const loadedStart = localMidnight(oldest);
  const pxPerSec = size.width / WINDOW_SEC;
  const spacerW = Math.max(Math.round((end - loadedStart) * pxPerSec), size.width);

  // Whenever the spacer changes -- older days added on the left, `end` moved on, the window
  // resized -- the scroll position is set so the same moment stays at the right-hand edge, or the
  // view stays at the end when it was there.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || size.width === 0) {
      return;
    }

    if (pinned.current) {
      viewMax.current = end;
    }
    geometry.current = { spacerW, viewportPx: size.width, end };
    el.scrollLeft = spacerW - size.width - (end - viewMax.current) * pxPerSec;
    applyView();
  }, [spacerW, size.width, end, pxPerSec, applyView]);

  const onScroll = useRef<number | null>(null);
  const handleScroll = useCallback(() => {
    if (onScroll.current !== null) {
      return;
    }
    onScroll.current = requestAnimationFrame(() => {
      onScroll.current = null;
      const el = scroller.current;
      const { spacerW, viewportPx, end } = geometry.current;
      if (!el || viewportPx === 0) {
        return;
      }
      const fromRight = spacerW - el.scrollLeft - viewportPx;
      pinned.current = fromRight < 2;
      viewMax.current = end - fromRight / (viewportPx / WINDOW_SEC);
      applyView();
    });
  }, [applyView]);

  useEffect(() => () => {
    if (onScroll.current !== null) {
      cancelAnimationFrame(onScroll.current);
    }
  }, []);

  // A mouse wheel scrolls up and down, which this page has no use for, so it scrolls through time.
  // Registered natively because React's wheel listener is passive and cannot prevent the default.
  useEffect(() => {
    const el = scroller.current;
    if (!el) {
      return;
    }
    const onWheel = (e: WheelEvent) => {
      if (e.shiftKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) {
        return;
      }
      e.preventDefault();
      el.scrollLeft += e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * 16 : e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Dragging with the mouse pans. Touch already scrolls natively.
  const drag = useRef<{ x: number; scrollLeft: number } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse" || e.button !== 0 || !scroller.current) {
      return;
    }
    drag.current = { x: e.clientX, scrollLeft: scroller.current.scrollLeft };
    stage.current?.setPointerCapture(e.pointerId);
    stage.current?.classList.add("dragging");
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (drag.current && scroller.current) {
      scroller.current.scrollLeft = drag.current.scrollLeft - (e.clientX - drag.current.x);
    }
  };
  const onPointerUp = (e: React.PointerEvent) => {
    if (drag.current) {
      drag.current = null;
      stage.current?.releasePointerCapture(e.pointerId);
      stage.current?.classList.remove("dragging");
    }
  };

  const toNow = () => {
    scroller.current?.scrollTo({ left: scroller.current.scrollWidth, behavior: "smooth" });
  };

  const toggle = (key: string) => {
    setShownKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
      return next;
    });
  };

  const merged = useMemo(() => mergeDays([...days.values()]), [days]);

  // With nothing loaded yet, two empty rows spanning the loaded range, so the panes still draw
  // their axes rather than uPlot being handed no data.
  const points = useMemo(() => {
    if (merged.points.length > 0) {
      return merged.points;
    }
    const empty = new Array<null>(HOME_FIELDS.length).fill(null);
    return [[loadedStart, ...empty], [end, ...empty]];
  }, [merged, loadedStart, end]);

  const panes = useMemo(
    () =>
      GROUPS.map((group) => {
        const shown = group.series.filter((s) => shownKeys.has(s.key));
        const data = toPlotData(points, shown.map((s) => s.col), shown.map((s) => s.scale));
        return { group, shown, data };
      }).filter((pane) => pane.shown.length > 0),
    [points, shownKeys]
  );

  const paneHeight = panes.length > 0 ? Math.floor(size.height / panes.length) : 0;
  const modeKinds = (["heating", "hotWater", "noData", "defrost"] as const).filter((mode) =>
    merged.modes.some((span) => span.mode === mode)
  );

  return (
    <div className="timeline-overlay">
      <div className="timeline-toolbar small">
        {GROUPS.map((group) => (
          <div key={group.id} className="timeline-group">
            <strong>{group.title}</strong>
            {group.series.map((s) => (
              <label key={s.key} className="form-check form-check-inline mb-0 me-0">
                <input
                  type="checkbox"
                  className="form-check-input"
                  checked={shownKeys.has(s.key)}
                  onChange={() => toggle(s.key)}
                />
                <span className="form-check-label">
                  <span className="timeline-swatch" style={{ background: s.stroke }} />
                  {s.label}
                </span>
              </label>
            ))}
          </div>
        ))}

        {modeKinds.length > 0 && (
          <div className="timeline-group text-muted">
            {modeKinds.map((mode) => (
              <span key={mode}>
                <span
                  className="timeline-swatch"
                  style={{ background: MODE_COLOURS[mode], height: `${mode === "defrost" ? DEFROST_BAR_PX : MODE_BAR_PX}px` }}
                />
                {MODE_LABELS[mode]}
              </span>
            ))}
          </div>
        )}

        <div className="timeline-group ms-auto">
          <span ref={rangeLabel} className="text-muted" />
          {busy ? <span className="text-muted">Loading&hellip;</span> : atStart && <span className="text-muted">Start of history</span>}
          <button className="btn btn-sm btn-outline-secondary" onClick={toNow}>
            Now
          </button>
          <button className="btn btn-sm btn-outline-secondary" onClick={close} aria-label="Close full screen timeline">
            Close
          </button>
        </div>
      </div>

      {unavailable && (
        <div className="alert alert-warning m-2">
          No SD card is fitted, so nothing is being recorded. Fit a FAT32-formatted card and restart the device.
        </div>
      )}
      {error && (
        <div className="alert alert-danger m-2 py-1 small" role="alert">
          {error}
        </div>
      )}

      <div ref={scroller} className="timeline-scroller" onScroll={handleScroll}>
        <div className="timeline-spacer" style={{ width: spacerW }}>
          <div
            ref={stage}
            className="timeline-stage"
            style={{ width: size.width }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            {size.width > 0 &&
              panes.map((pane, i) => (
                <TimelinePane
                  key={pane.group.id}
                  group={pane.group}
                  shown={pane.shown}
                  data={pane.data}
                  modes={merged.modes}
                  isTop={i === 0}
                  isBottom={i === panes.length - 1}
                  width={size.width}
                  height={paneHeight}
                  getView={getView}
                  register={register}
                />
              ))}
            {panes.length === 0 && (
              <p className="text-muted text-center mt-5">Tick something in the bar above to draw it.</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default HistoryTimeline;
