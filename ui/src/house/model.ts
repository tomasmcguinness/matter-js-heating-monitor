// Turns a heatlossdb home export (the RoomPlan scan with heatlossdb's edits) into what the 3D
// house view draws: per storey, its height, walls, windows and rooms, all in heatlossdb's plan
// coordinates (metres, x/z, y up). The heavy lifting is heatlossdb's own code, vendored in scan/.

import { autoAlign, IDENTITY, type StoreyAlignment } from "./scan/align";
import { matrixOf } from "./scan/geometry";
import { parseScan } from "./scan/parse";
import { floorPlans, type FloorPlan, type PlanLine, type PlanWall } from "./scan/plan";
import type { Point2 } from "./scan/outline";
import type { Scan } from "./scan/types";

/** An axis-aligned piece of a room's floor: x, z, width (x), depth (z). */
export type Rect = [number, number, number, number];

export interface HouseRoom {
  /** heatlossdb's id: `scanroom-N`, stable for a scan, which is what the edits key on. */
  id: string;
  story: number;
  name: string;
  centre: Point2;
  area: number | null;
  rects: Rect[];
  /** Ids of the room's external windows, from heatlossdb. */
  windowIds: string[];
}

/** A gap cut in a wall: a window, door or opening. */
export interface HouseHole extends PlanLine {
  /** Bottom and top above the storey's floor (m). */
  sill: number;
  head: number;
}

export type HouseWindow = HouseHole;

export interface HouseStorey {
  story: number;
  name: string;
  floorY: number;
  wallHeight: number;
  walls: PlanWall[];
  windows: HouseHole[];
  doors: HouseHole[];
  /** Openings without a door (archways), which only need the wall above them. */
  openings: HouseHole[];
  rooms: HouseRoom[];
}

export interface HouseModel {
  storeys: HouseStorey[];
  rooms: HouseRoom[];
  /** The middle of the plan, and how big it is, to aim the camera. */
  centre: Point2;
  size: number;
}

/** The parts of heatlossdb's FabricDocument the view uses. */
interface Edits {
  alignment?: Record<string, StoreyAlignment>;
  rooms?: Record<string, { name?: string; heated?: boolean }>;
  elements?: Record<string, { role?: "external" | "party" | "internal" }>;
}

const STOREY_NAMES = ["Ground floor", "First floor", "Second floor", "Third floor"];

function storeyName(stories: number[], story: number): string {
  const sorted = [...new Set(stories)].sort((a, b) => a - b);
  return STOREY_NAMES[sorted.indexOf(story)] ?? `Floor ${story}`;
}

// heatlossdb's roomShape(): one `M x z h w v d h -w z` run per row of 5 cm cells.
const RUN = /M(-?[\d.]+) (-?[\d.]+)h(-?[\d.]+)v(-?[\d.]+)h-?[\d.]+z/g;

export function rectsOf(shape: string): Rect[] {
  const rects: Rect[] = [];
  for (const m of shape.matchAll(RUN)) {
    rects.push([Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]);
  }
  return mergeRows(rects);
}

// Stacks runs with the same x and width from consecutive rows into one rectangle, so a plain
// room is a handful of boxes rather than a hundred strips.
function mergeRows(rects: Rect[]): Rect[] {
  const out: Rect[] = [];
  const open = new Map<string, Rect>();
  for (const r of rects) {
    const key = `${r[0].toFixed(2)}:${r[2].toFixed(2)}`;
    const prev = open.get(key);
    if (prev && Math.abs(prev[1] + prev[3] - r[1]) < 1e-3) {
      prev[3] += r[3];
    } else {
      const copy: Rect = [...r];
      out.push(copy);
      open.set(key, copy);
    }
  }
  return out;
}

export function loadHouse(json: unknown): HouseModel {
  const scan: Scan = parseScan(json);
  const edits: Edits = ((json as { edits?: Edits }).edits ?? {}) as Edits;

  const alignment: Record<number, StoreyAlignment> = { ...autoAlign(scan) };
  for (const [story, a] of Object.entries(edits.alignment ?? {})) alignment[Number(story)] = a;
  // Without heatlossdb's automatic roles, treat a window as external unless the user said otherwise.
  const role = (id: string) => edits.elements?.[id]?.role;
  const plans: FloorPlan[] = floorPlans(
    scan,
    (story) => alignment[story] ?? IDENTITY,
    (id) => role(id) === undefined || role(id) === "external",
  );

  const byId = new Map(scan.elements.map((e) => [e.id, e]));
  const stories = scan.outlines.map((o) => o.story);

  const storeys: HouseStorey[] = plans.map((plan) => {
    const outline = scan.outlines.find((o) => o.story === plan.story);
    const floorY = outline?.floorY ?? 0;
    // The scan places each window, door and opening by its centre.
    const hole = (line: PlanLine, fallbackSill: number, fallbackHeight: number): HouseHole => {
      const element = byId.get(line.id);
      const height = element?.height ?? fallbackHeight;
      const centreY = element ? matrixOf(element).elements[13] - floorY : fallbackSill + height / 2;
      return { ...line, sill: Math.max(0, centreY - height / 2), head: centreY + height / 2 };
    };
    const windows = plan.windows.map((w) => hole(w, 0.9, 1.2));
    // A door stands on the floor, whatever small offset the scan gave it.
    const doors = plan.doors.map((d) => ({ ...hole(d, 0, 2.0), sill: 0 }));
    const openings = plan.openings.map((o) => ({ ...hole(o, 0, 2.0), sill: 0 }));
    const rooms: HouseRoom[] = plan.rooms.map((room) => ({
      id: room.id,
      story: room.story,
      name: edits.rooms?.[room.id]?.name?.trim() || room.name,
      centre: room.centre,
      area: room.area,
      rects: rectsOf(room.shape),
      windowIds: room.elements.filter((e) => e.kind === "window").map((e) => e.id),
    }));
    return {
      story: plan.story,
      name: storeyName(stories, plan.story),
      floorY,
      wallHeight: plan.wallHeight,
      walls: plan.walls,
      windows,
      doors,
      openings,
      rooms,
    };
  });

  const points = storeys.flatMap((s) => s.walls.flatMap((w) => [w.a, w.b]));
  const xs = points.map((p) => p[0]);
  const zs = points.map((p) => p[1]);
  const [minX, maxX, minZ, maxZ] = points.length ? [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)] : [0, 0, 0, 0];

  return {
    storeys,
    rooms: storeys.flatMap((s) => s.rooms),
    centre: [(minX + maxX) / 2, (minZ + maxZ) / 2],
    size: Math.max(maxX - minX, maxZ - minZ, 5),
  };
}
