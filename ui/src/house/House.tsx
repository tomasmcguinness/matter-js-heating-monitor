import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { WebSocketContext } from "../WSContext.jsx";
import { useHome } from "../HomeContext";
import PageHeader from "../PageHeader";
import { HouseScene, type RadiatorLook, type RoomLook } from "./HouseScene";
import { loadHouse, type HouseModel } from "./model";
import { placeRadiators, EMITTER_TYPE_UFH_MANIFOLD, type RadiatorInfo, type RadiatorPlace } from "./radiators";
import { legendGradient, roomColour, ABSOLUTE_RANGE, TARGET_SPAN, type ColourMode } from "./colour";
import { fetchDates, fetchDay, field, rowAt, type DayHistory } from "./history";

// The house in 3D: the floorplan scanned with heatlossdb, each room coloured by its temperature
// from this monitor, live or replayed from a day's history. Radiators are drawn where they are
// guessed to be (see radiators.ts) until heatlossdb records where they are.

type MonitorRadiator = {
  radiatorId: number;
  name: string;
  type: number;
  flowTemp: number | null;
  returnTemp: number | null;
  currentOutput: number | null;
};

type MonitorRoom = {
  roomId: number;
  name: string;
  targetTemperature: number;
  currentTemperature: number | null;
  radiators: MonitorRadiator[];
  ufhInput?: number | null;
  heatInput?: number | null;
  measuredHeatLoss?: number | null;
  predictedHeatLoss?: number | null;
};

type RadiatorRecord = { radiatorId: number; name: string; type: number; output: number };

type FloorplanMap = {
  /** heatlossdb room id -> this monitor's room id. */
  rooms: Record<string, number>;
  /** Radiator id -> a heatlossdb room it is drawn in instead, and/or a place on the plan. */
  radiators: Record<string, Partial<RadiatorPlace> & { scanRoomId?: string }>;
};

const EMPTY_MAP: FloorplanMap = { rooms: {}, radiators: {} };
const LOCAL_PLAN = "house.floorplan";
const LOCAL_MAP = "house.floorplan-map";

const c = (v: number | null | undefined) => (v === null || v === undefined ? null : v / 100);
const fmtC = (v: number | null) => (v === null ? "–" : `${v.toFixed(1)}°`);
const fmtW = (v: number | null | undefined) => (v === null || v === undefined ? "–" : v >= 1000 ? `${(v / 1000).toFixed(2)} kW` : `${Math.round(v)} W`);

function readLocal<T>(key: string): T | null {
  try {
    const text = localStorage.getItem(key);
    return text ? (JSON.parse(text) as T) : null;
  } catch {
    return null;
  }
}

// The heat pump runs radiators at well under their dT50 rating; output from a day's flow/return
// is worked out the same way as the server's radiatorOutput().
function historicOutput(rated: number, flow: number | null, ret: number | null, room: number | null, heating: boolean): number | null {
  if (flow === null || ret === null || room === null) return null;
  if (!heating) return 0;
  const deltaT = Math.abs(Math.trunc((flow + ret) / 2) / 100 - room / 100);
  const out = rated / Math.pow(50 / deltaT, 1.3);
  return Number.isFinite(out) ? Math.trunc(out) : 0;
}

function House() {
  const home = useHome();
  const { subscribe, unsubscribe } = useContext(WebSocketContext);

  // Whether this server keeps the floorplan (the matter.js port does; the firmware doesn't, so the
  // browser keeps it instead).
  const [serverBacked, setServerBacked] = useState<boolean | null>(null);
  const [planJson, setPlanJson] = useState<unknown>(null);
  const [map, setMap] = useState<FloorplanMap>(EMPTY_MAP);
  const [error, setError] = useState<string | null>(null);
  const [monitorRooms, setMonitorRooms] = useState<MonitorRoom[]>([]);
  const [radiatorRecords, setRadiatorRecords] = useState<RadiatorRecord[]>([]);

  // ?mode=history&date=YYYY-MM-DD opens a day's playback directly.
  const params = new URLSearchParams(window.location.search);
  const [mode, setMode] = useState<"live" | "history">(params.get("mode") === "history" ? "history" : "live");
  const [colourMode, setColourMode] = useState<ColourMode>("target");
  const [explode, setExplode] = useState(1.2);
  const [hidden, setHidden] = useState<number[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [showMap, setShowMap] = useState(false);

  const [dates, setDates] = useState<string[]>([]);
  const [date, setDate] = useState<string>(params.get("date") ?? "");
  const [day, setDay] = useState<DayHistory | null>(null);
  const [t, setT] = useState(0);
  // ?at=HH:MM starts playback there.
  const startAt = params.get("at");
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(600);

  // ---- loading ----------------------------------------------------------------------------

  useEffect(() => {
    (async () => {
      let backed = false;
      try {
        const r = await fetch("/api/floorplan/map");
        if (r.ok) {
          backed = true;
          setMap({ ...EMPTY_MAP, ...(await r.json()) });
          const p = await fetch("/api/floorplan");
          if (p.ok) setPlanJson(await p.json());
        }
      } catch {
        // Not reachable: fall through to the browser's copy.
      }
      if (!backed) {
        setPlanJson(readLocal(LOCAL_PLAN));
        setMap({ ...EMPTY_MAP, ...readLocal<FloorplanMap>(LOCAL_MAP) });
      }
      setServerBacked(backed);
    })();
  }, []);

  const loadMonitor = useCallback(async () => {
    try {
      const [rooms, radiators] = await Promise.all([fetch("/api/rooms"), fetch("/api/radiators")]);
      if (rooms.ok) setMonitorRooms(await rooms.json());
      if (radiators.ok) setRadiatorRecords(await radiators.json());
    } catch {
      // Kept as it was; the next refresh tries again.
    }
  }, []);

  // Rooms carry heat inputs and UFH shares that the deltas below don't, so they are re-read now
  // and then as well.
  useEffect(() => {
    const first = setTimeout(loadMonitor, 0);
    const timer = setInterval(loadMonitor, 60_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [loadMonitor]);

  useEffect(() => {
    subscribe("room", (m: { roomId: number; temperature?: number | null }) => {
      setMonitorRooms((rooms) => rooms.map((r) => (r.roomId === m.roomId ? { ...r, currentTemperature: m.temperature ?? null } : r)));
    });
    subscribe("radiator", (m: Partial<MonitorRadiator> & { radiatorId: number }) => {
      setMonitorRooms((rooms) =>
        rooms.map((r) =>
          r.radiators.some((x) => x.radiatorId === m.radiatorId)
            ? { ...r, radiators: r.radiators.map((x) => (x.radiatorId === m.radiatorId ? { ...x, ...m } : x)) }
            : r,
        ),
      );
      setRadiatorRecords((list) => list.map((x) => (x.radiatorId === m.radiatorId ? { ...x, ...m } : x)));
    });
    return () => {
      unsubscribe("room");
      unsubscribe("radiator");
    };
  }, [subscribe, unsubscribe]);

  const { model, modelError } = useMemo((): { model: HouseModel | null; modelError: string | null } => {
    if (!planJson) return { model: null, modelError: null };
    try {
      return { model: loadHouse(planJson), modelError: null };
    } catch (e) {
      return { model: null, modelError: e instanceof Error ? e.message : "Couldn't read the saved floorplan." };
    }
  }, [planJson]);

  const saveMap = useCallback(
    async (next: FloorplanMap) => {
      setMap(next);
      if (serverBacked) {
        await fetch("/api/floorplan/map", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(next) });
      } else {
        localStorage.setItem(LOCAL_MAP, JSON.stringify(next));
      }
    },
    [serverBacked],
  );

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    let json: unknown;
    let house: HouseModel;
    try {
      json = JSON.parse(await file.text());
      house = loadHouse(json);
    } catch (err) {
      setError(err instanceof Error ? `${file.name}: ${err.message}` : `${file.name} isn't a heatlossdb home.`);
      return;
    }
    if (serverBacked) {
      const r = await fetch("/api/floorplan", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(json) });
      if (!r.ok) {
        setError(`Couldn't save the floorplan: ${await r.text()}`);
        return;
      }
    } else {
      try {
        localStorage.setItem(LOCAL_PLAN, JSON.stringify(json));
      } catch {
        setError("The floorplan is too big to keep in this browser; it will be gone after a reload.");
      }
    }
    // Link rooms whose names match, keeping any links already made.
    const rooms = { ...map.rooms };
    for (const room of house.rooms) {
      if (rooms[room.id] !== undefined) continue;
      const match = monitorRooms.find((m) => m.name.trim().toLowerCase() === room.name.trim().toLowerCase());
      if (match) rooms[room.id] = match.roomId;
    }
    await saveMap({ ...map, rooms });
    setPlanJson(json);
    setSelected(null);
  };

  // ---- history ----------------------------------------------------------------------------

  useEffect(() => {
    if (mode !== "history" || dates.length) return;
    fetchDates().then((d) => {
      setDates(d);
      if (d.length && !date) setDate(d[0]);
    });
  }, [mode, dates.length, date]);

  const mappedRoomIds = useMemo(() => [...new Set(Object.values(map.rooms))], [map.rooms]);
  const radiatorRoom = useMemo(() => {
    const byRadiator = new Map<number, MonitorRoom>();
    for (const room of monitorRooms) for (const r of room.radiators) byRadiator.set(r.radiatorId, room);
    return byRadiator;
  }, [monitorRooms]);

  useEffect(() => {
    if (mode !== "history" || !date) return;
    let cancelled = false;
    const radiatorIds = radiatorRecords.filter((r) => r.type !== EMITTER_TYPE_UFH_MANIFOLD).map((r) => r.radiatorId);
    fetchDay(date, mappedRoomIds, radiatorIds).then((d) => {
      if (cancelled) return;
      setDay(d);
      const [hh, mm] = (startAt ?? "").split(":").map(Number);
      const [y, mo, dd] = d.date.split("-").map(Number);
      const at = startAt ? new Date(y, mo - 1, dd, hh, mm || 0).getTime() / 1000 : d.start;
      setT(Math.min(d.end, Math.max(d.start, at)));
      setPlaying(false);
    });
    return () => {
      cancelled = true;
    };
    // Radiator records are refreshed every minute; only their ids matter here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, date, mappedRoomIds, radiatorRecords.length]);

  useEffect(() => {
    if (!playing || !day) return;
    let last = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const dt = ((now - last) / 1000) * speed;
      last = now;
      setT((prev) => {
        const next = prev + dt;
        if (next >= day.end) {
          setPlaying(false);
          return day.end;
        }
        return next;
      });
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing, day, speed]);

  // ---- what is shown ----------------------------------------------------------------------

  type RoomNow = { temperature: number | null; target: number | null; ufhOn: boolean; heatInput: number | null };
  type HomeNow = {
    outdoor: number | null;
    humidity: number | null;
    flow: number | null;
    ret: number | null;
    heatW: number | null;
    elecW: number | null;
    cop: number | null;
    heating: boolean;
    dhw: boolean;
    defrost: boolean;
  };

  const loadingDay = mode === "history" && !!date && day?.date !== date;
  const homeRow = day && mode === "history" ? rowAt(day.home, t) : null;
  const homeNow: HomeNow =
    mode === "history"
      ? {
          outdoor: c(field(day?.home, homeRow, "outdoorTempC100")),
          humidity: c(field(day?.home, homeRow, "outdoorHumidityC100")),
          flow: c(field(day?.home, homeRow, "flowTempC100")),
          ret: c(field(day?.home, homeRow, "returnTempC100")),
          heatW: field(day?.home, homeRow, "heatPowerW"),
          elecW: field(day?.home, homeRow, "elecPowerW"),
          cop: c(field(day?.home, homeRow, "copX100")),
          heating: (field(day?.home, homeRow, "heatingRunning") ?? 0) >= 0.5,
          dhw: (field(day?.home, homeRow, "dhwRunning") ?? 0) >= 0.5,
          defrost: (field(day?.home, homeRow, "defrosting") ?? 0) >= 0.5,
        }
      : {
          outdoor: c(home?.outdoorTemperature),
          humidity: c(home?.outdoorHumidity),
          flow: c(home?.heatMeterFlowTemperature),
          ret: c(home?.heatMeterReturnTemperature),
          heatW: home?.heatMeterPower === null || home?.heatMeterPower === undefined ? null : home.heatMeterPower / 1000,
          elecW: home?.electricalPower === null || home?.electricalPower === undefined ? null : home.electricalPower / 1000,
          cop: c(home?.cop),
          heating: !!home?.heatingRunning,
          dhw: !!home?.dhwRunning,
          defrost: !!home?.defrosting,
        };

  const roomNow = (roomId: number): RoomNow => {
    const room = monitorRooms.find((r) => r.roomId === roomId);
    if (mode === "history") {
      const series = day?.rooms.get(roomId);
      const row = rowAt(series, t);
      return {
        temperature: c(field(series, row, "currentTempC100")),
        target: c(field(series, row, "targetTempC100")) ?? c(room?.targetTemperature),
        ufhOn: false,
        heatInput: null,
      };
    }
    return {
      temperature: c(room?.currentTemperature),
      target: c(room?.targetTemperature),
      ufhOn: (room?.ufhInput ?? 0) > 0,
      heatInput: room?.heatInput ?? null,
    };
  };

  const radiatorOutputNow = (radiatorId: number): number | null => {
    if (mode === "history") {
      const rated = radiatorRecords.find((r) => r.radiatorId === radiatorId)?.output ?? 0;
      const series = day?.radiators.get(radiatorId);
      const row = rowAt(series, t);
      const owner = radiatorRoom.get(radiatorId);
      const roomSeries = owner ? day?.rooms.get(owner.roomId) : undefined;
      return historicOutput(
        rated,
        field(series, row, "flowTempC100"),
        field(series, row, "returnTempC100"),
        field(roomSeries, rowAt(roomSeries, t), "currentTempC100"),
        homeNow.heating && !homeNow.defrost,
      );
    }
    return radiatorRoom.get(radiatorId)?.radiators.find((r) => r.radiatorId === radiatorId)?.currentOutput ?? null;
  };

  // A heatlossdb room's radiators: its monitor room's, less any drawn elsewhere, plus any moved in.
  const radiatorsOf = useCallback(
    (scanRoomId: string): RadiatorInfo[] => {
      const monitorId = map.rooms[scanRoomId];
      const own = monitorRooms.find((r) => r.roomId === monitorId)?.radiators.map((r) => r.radiatorId) ?? [];
      const ids = [
        ...own.filter((id) => !map.radiators[id]?.scanRoomId || map.radiators[id]?.scanRoomId === scanRoomId),
        ...Object.entries(map.radiators)
          .filter(([id, p]) => p.scanRoomId === scanRoomId && !own.includes(Number(id)))
          .map(([id]) => Number(id)),
      ];
      return ids.flatMap((id) => {
        const r = radiatorRecords.find((x) => x.radiatorId === id);
        return r ? [{ radiatorId: id, output: r.output, type: r.type }] : [];
      });
    },
    [map, monitorRooms, radiatorRecords],
  );

  const placed = useMemo(() => (model ? placeRadiators(model, radiatorsOf, map.radiators) : []), [model, radiatorsOf, map.radiators]);

  // ---- the scene --------------------------------------------------------------------------

  const holder = useRef<HTMLDivElement>(null);
  const scene = useRef<HouseScene | null>(null);

  useEffect(() => {
    if (!holder.current) return;
    scene.current = new HouseScene(holder.current, setSelected);
    return () => {
      scene.current?.dispose();
      scene.current = null;
    };
  }, []);

  useEffect(() => {
    scene.current?.setModel(model);
  }, [model]);
  useEffect(() => scene.current?.setExplode(explode), [explode, model]);
  useEffect(() => scene.current?.setHidden(hidden), [hidden, model]);

  const roomLooks = new Map<string, RoomLook>();
  for (const room of model?.rooms ?? []) {
    const monitorId = map.rooms[room.id];
    if (monitorId === undefined) {
      roomLooks.set(room.id, { colour: "#d0d0d0", lines: [room.name || "Room", "not linked"], mapped: false });
      continue;
    }
    const now = roomNow(monitorId);
    roomLooks.set(room.id, {
      colour: roomColour(colourMode, now.temperature, now.target),
      lines: [room.name || "Room", `${fmtC(now.temperature)} / ${fmtC(now.target)}`],
      mapped: true,
      ufhOn: now.ufhOn,
    });
  }
  const radiatorLooks = new Map<number, RadiatorLook>();
  for (const p of placed) {
    const rated = radiatorRecords.find((r) => r.radiatorId === p.radiatorId)?.output ?? 0;
    const out = radiatorOutputNow(p.radiatorId);
    radiatorLooks.set(p.radiatorId, { fraction: out === null || !rated ? null : out / rated, title: fmtW(out) });
  }
  // Signatures, so the scene is touched only when something it shows has changed.
  const roomKey = JSON.stringify([...roomLooks], null) + selected;
  const radiatorKey = JSON.stringify([placed, [...radiatorLooks]]);

  useEffect(() => {
    scene.current?.setRooms(roomLooks, selected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomKey, model]);
  useEffect(() => {
    scene.current?.setRadiators(placed, radiatorLooks);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [radiatorKey, model]);
  useEffect(() => scene.current?.setOutdoor(homeNow.outdoor), [homeNow.outdoor]);

  // ---- rendering --------------------------------------------------------------------------

  const selectedRoom = model?.rooms.find((r) => r.id === selected) ?? null;
  const selectedMonitor = selectedRoom ? monitorRooms.find((r) => r.roomId === map.rooms[selectedRoom.id]) : undefined;
  const fmtTime = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  const linkRoom = (scanRoomId: string, value: string) => {
    const rooms = { ...map.rooms };
    if (value === "") delete rooms[scanRoomId];
    else rooms[scanRoomId] = Number(value);
    saveMap({ ...map, rooms });
  };

  const moveRadiator = (radiatorId: number, scanRoomId: string) => {
    const radiators = { ...map.radiators };
    if (scanRoomId === "") delete radiators[radiatorId];
    else radiators[radiatorId] = { scanRoomId };
    saveMap({ ...map, radiators });
  };

  return (
    <>
      <PageHeader title="House">
        <label className="btn btn-sm btn-outline-primary mb-0">
          {model ? "Replace floorplan" : "Load floorplan"}
          <input type="file" accept=".json,application/json" hidden onChange={onFile} />
        </label>
      </PageHeader>

      {error && (
        <div className="alert alert-danger alert-dismissible">
          {error}
          <button type="button" className="btn-close" onClick={() => setError(null)} />
        </div>
      )}
      {modelError && <div className="alert alert-warning">The saved floorplan couldn't be read: {modelError}</div>}
      {serverBacked === false && (
        <div className="alert alert-secondary py-1 small">This monitor can't store the floorplan, so it is kept in this browser only.</div>
      )}

      <div className="row g-3">
        <div className="col-lg-9">
          <div ref={holder} style={{ position: "relative", height: "68vh", minHeight: 380, borderRadius: 6, overflow: "hidden", border: "1px solid #dee2e6" }}>
            {!model && serverBacked !== null && (
              <div className="position-absolute top-50 start-50 translate-middle text-center text-muted" style={{ zIndex: 1, maxWidth: 420 }}>
                <p className="mb-2">No floorplan yet.</p>
                <p className="small">
                  In heatlossdb, open your home and use <strong>Download home</strong>, then load the <code>home-….json</code> file here.
                </p>
              </div>
            )}
            {model && (
              <button className="btn btn-sm btn-light position-absolute" style={{ top: 8, right: 8, zIndex: 1 }} onClick={() => scene.current?.resetView()}>
                Reset view
              </button>
            )}
          </div>

          {mode === "history" && (
            <div className="d-flex flex-wrap align-items-center gap-2 mt-2">
              <select className="form-select form-select-sm" style={{ width: "auto" }} value={date} onChange={(e) => setDate(e.target.value)}>
                {dates.length === 0 && <option value="">No history</option>}
                {dates.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
              <button className="btn btn-sm btn-outline-secondary" disabled={!day || loadingDay} onClick={() => setPlaying((p) => !p)}>
                {playing ? "❚❚ Pause" : "▶ Play"}
              </button>
              <select className="form-select form-select-sm" style={{ width: "auto" }} value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
                <option value={60}>1 min/s</option>
                <option value={600}>10 min/s</option>
                <option value={3600}>1 h/s</option>
              </select>
              <input
                type="range"
                className="form-range flex-grow-1"
                style={{ minWidth: 200, width: "auto" }}
                min={day?.start ?? 0}
                max={day?.end ?? 1}
                step={60}
                value={t}
                disabled={!day}
                onChange={(e) => setT(Number(e.target.value))}
              />
              <span className="font-monospace">{loadingDay ? "loading…" : day ? fmtTime(t) : ""}</span>
            </div>
          )}
        </div>

        <div className="col-lg-3 small">
          <div className="btn-group btn-group-sm w-100 mb-2">
            <button className={`btn ${mode === "live" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setMode("live")}>
              Live
            </button>
            <button className={`btn ${mode === "history" ? "btn-primary" : "btn-outline-primary"}`} onClick={() => setMode("history")}>
              History
            </button>
          </div>

          <div className="btn-group btn-group-sm w-100 mb-1">
            <button className={`btn ${colourMode === "target" ? "btn-secondary" : "btn-outline-secondary"}`} onClick={() => setColourMode("target")}>
              vs target
            </button>
            <button className={`btn ${colourMode === "absolute" ? "btn-secondary" : "btn-outline-secondary"}`} onClick={() => setColourMode("absolute")}>
              Temperature
            </button>
          </div>
          <div style={{ height: 10, borderRadius: 3, background: legendGradient(colourMode) }} />
          <div className="d-flex justify-content-between text-muted mb-3">
            {colourMode === "target" ? (
              <>
                <span>−{TARGET_SPAN}°</span>
                <span>at target</span>
                <span>+{TARGET_SPAN}°</span>
              </>
            ) : (
              <>
                <span>{ABSOLUTE_RANGE[0]}°</span>
                <span>{ABSOLUTE_RANGE[1]}°</span>
              </>
            )}
          </div>

          <table className="table table-sm mb-3">
            <tbody>
              <tr>
                <th>Outdoor</th>
                <td>
                  {fmtC(homeNow.outdoor)}
                  {homeNow.humidity !== null && <span className="text-muted"> · {Math.round(homeNow.humidity)}%</span>}
                </td>
              </tr>
              <tr>
                <th>Flow / return</th>
                <td>
                  {fmtC(homeNow.flow)} / {fmtC(homeNow.ret)}
                </td>
              </tr>
              <tr>
                <th>Heat / electric</th>
                <td>
                  {fmtW(homeNow.heatW)} / {fmtW(homeNow.elecW)}
                </td>
              </tr>
              <tr>
                <th>COP</th>
                <td>{homeNow.cop === null ? "–" : homeNow.cop.toFixed(2)}</td>
              </tr>
              <tr>
                <th>Mode</th>
                <td>{homeNow.defrost ? "Defrost" : homeNow.dhw ? "Hot water" : homeNow.heating ? "Heating" : "Idle"}</td>
              </tr>
            </tbody>
          </table>

          {model && (
            <div className="mb-3">
              <div className="d-flex flex-wrap gap-2 mb-1">
                {model.storeys.map((s) => (
                  <label key={s.story} className="form-check-label">
                    <input
                      type="checkbox"
                      className="form-check-input me-1"
                      checked={!hidden.includes(s.story)}
                      onChange={(e) => setHidden((h) => (e.target.checked ? h.filter((x) => x !== s.story) : [...h, s.story]))}
                    />
                    {s.name}
                  </label>
                ))}
              </div>
              {model.storeys.length > 1 && (
                <label className="w-100">
                  Spread floors
                  <input type="range" className="form-range" min={0} max={4} step={0.1} value={explode} onChange={(e) => setExplode(Number(e.target.value))} />
                </label>
              )}
            </div>
          )}

          {selectedRoom && (
            <div className="card mb-3">
              <div className="card-body p-2">
                <h6 className="card-title mb-2">{selectedRoom.name || "Room"}</h6>
                <label className="w-100 mb-2">
                  Monitor room
                  <select className="form-select form-select-sm" value={map.rooms[selectedRoom.id] ?? ""} onChange={(e) => linkRoom(selectedRoom.id, e.target.value)}>
                    <option value="">Not linked</option>
                    {monitorRooms.map((r) => (
                      <option key={r.roomId} value={r.roomId}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedMonitor && mode === "live" && (
                  <div className="text-muted mb-2">
                    Heat in {fmtW(selectedMonitor.heatInput)} · loss {selectedMonitor.measuredHeatLoss ?? "–"} W/°C measured,{" "}
                    {selectedMonitor.predictedHeatLoss ?? "–"} predicted
                  </div>
                )}
                {radiatorsOf(selectedRoom.id).map((r) => {
                  const rec = radiatorRecords.find((x) => x.radiatorId === r.radiatorId);
                  return (
                    <div key={r.radiatorId} className="d-flex justify-content-between">
                      <span>{rec?.name}</span>
                      <span>
                        {fmtW(radiatorOutputNow(r.radiatorId))} <span className="text-muted">of {fmtW(r.output)}</span>
                      </span>
                    </div>
                  );
                })}
                <div className="text-muted mt-1 fst-italic">Radiator positions are guesses until heatlossdb records them.</div>
              </div>
            </div>
          )}

          {model && (
            <>
              <button className="btn btn-sm btn-link px-0" onClick={() => setShowMap((s) => !s)}>
                {showMap ? "Hide" : "Link"} rooms and radiators
              </button>
              {showMap && (
                <div>
                  {model.storeys.map((s) => (
                    <div key={s.story} className="mb-2">
                      <div className="fw-semibold">{s.name}</div>
                      {s.rooms.map((room) => (
                        <div key={room.id} className="d-flex align-items-center gap-1 mb-1">
                          <span className="text-truncate" style={{ width: "45%" }} title={room.id}>
                            {room.name || room.id}
                          </span>
                          <select className="form-select form-select-sm" value={map.rooms[room.id] ?? ""} onChange={(e) => linkRoom(room.id, e.target.value)}>
                            <option value="">–</option>
                            {monitorRooms.map((r) => (
                              <option key={r.roomId} value={r.roomId}>
                                {r.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      ))}
                    </div>
                  ))}
                  <div className="fw-semibold mt-2">Draw a radiator in another room</div>
                  {radiatorRecords
                    .filter((r) => r.type !== EMITTER_TYPE_UFH_MANIFOLD)
                    .map((r) => (
                      <div key={r.radiatorId} className="d-flex align-items-center gap-1 mb-1">
                        <span className="text-truncate" style={{ width: "45%" }}>
                          {r.name}
                        </span>
                        <select
                          className="form-select form-select-sm"
                          value={map.radiators[r.radiatorId]?.scanRoomId ?? ""}
                          onChange={(e) => moveRadiator(r.radiatorId, e.target.value)}
                        >
                          <option value="">Its room</option>
                          {model.rooms.map((room) => (
                            <option key={room.id} value={room.id}>
                              {room.name || room.id}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}

export default House;
