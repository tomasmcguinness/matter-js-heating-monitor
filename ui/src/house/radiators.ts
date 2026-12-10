// MOCK radiator placement. heatlossdb doesn't record where emitters are yet, so each of a room's
// radiators is put on a guess: under its widest external window, then along its longest outside
// walls, else in the middle of the room. A place saved in the floorplan map wins.
//
// When heatlossdb records emitters on its plan, this is replaced by reading them from the export.

import type { HouseModel, HouseRoom, HouseStorey } from "./model";
import type { Point2 } from "./scan/outline";

export const EMITTER_TYPE_UFH_MANIFOLD = 100;

/** Where a radiator sits on the plan, with the box's long side along `rotY`. */
export interface RadiatorPlace {
  x: number;
  z: number;
  /** three.js rotation about y, radians. */
  rotY: number;
}

export interface PlacedRadiator extends RadiatorPlace {
  radiatorId: number;
  roomId: string;
  story: number;
  width: number;
  /** True when it came from the saved map, not the guess. */
  saved: boolean;
}

export interface RadiatorInfo {
  radiatorId: number;
  /** Rated output at dT50 (W). */
  output: number;
  type: number;
}

/** A radiator's width (m) from its rating: about 1.5 kW a metre for a double panel. */
export function radiatorWidth(outputW: number): number {
  return Math.min(1.8, Math.max(0.4, outputW / 1500));
}

/** Clear of the wall, so the box doesn't sink into it. */
const WALL_GAP = 0.12;

interface Spot {
  a: Point2;
  b: Point2;
  /** Unit normal pointing into the room. */
  inward: Point2;
}

const length = (s: { a: Point2; b: Point2 }) => Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]);

function inwardTowards(a: Point2, b: Point2, centre: Point2): Point2 {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const n: Point2 = [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
  const mid: Point2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const towards = (centre[0] - mid[0]) * n[0] + (centre[1] - mid[1]) * n[1];
  return towards >= 0 ? n : [-n[0], -n[1]];
}

/** The places a radiator could go in a room, best first. */
export function spotsFor(room: HouseRoom, storey: HouseStorey): Spot[] {
  const windows = storey.windows
    .filter((w) => room.windowIds.includes(w.id))
    .sort((p, q) => length(q) - length(p))
    .map((w): Spot => ({ a: w.a, b: w.b, inward: inwardTowards(w.a, w.b, room.centre) }));

  const walls: Spot[] = [];
  for (const wall of storey.walls) {
    const dx = wall.b[0] - wall.a[0];
    const dz = wall.b[1] - wall.a[1];
    const len = Math.hypot(dx, dz) || 1;
    for (const s of wall.outside) {
      if (s.room !== room.id) continue;
      const a: Point2 = [wall.a[0] + s.t0 * dx, wall.a[1] + s.t0 * dz];
      const b: Point2 = [wall.a[0] + s.t1 * dx, wall.a[1] + s.t1 * dz];
      walls.push({ a, b, inward: [(s.inside * -dz) / len, (s.inside * dx) / len] });
    }
  }
  walls.sort((p, q) => length(q) - length(p));
  return [...windows, ...walls.filter((s) => length(s) >= 0.5)];
}

function placeOn(spot: Spot, along: number): RadiatorPlace {
  const x = spot.a[0] + along * (spot.b[0] - spot.a[0]) + spot.inward[0] * WALL_GAP;
  const z = spot.a[1] + along * (spot.b[1] - spot.a[1]) + spot.inward[1] * WALL_GAP;
  // rotation.y = θ turns local +x to (cos θ, −sin θ) in x/z.
  return { x, z, rotY: -Math.atan2(spot.b[1] - spot.a[1], spot.b[0] - spot.a[0]) };
}

/**
 * Places every radiator of every mapped room. `radiatorsOf` lists a heatlossdb room's radiators
 * (from the monitor room it is mapped to); UFH manifolds are drawn on the floor instead, so leave
 * them out.
 */
export function placeRadiators(
  house: HouseModel,
  radiatorsOf: (roomId: string) => RadiatorInfo[],
  saved: Record<string, Partial<RadiatorPlace> & { scanRoomId?: string }> = {},
): PlacedRadiator[] {
  const placed: PlacedRadiator[] = [];
  for (const storey of house.storeys) {
    for (const room of storey.rooms) {
      const radiators = radiatorsOf(room.id).filter((r) => r.type !== EMITTER_TYPE_UFH_MANIFOLD);
      if (!radiators.length) continue;
      const spots = spotsFor(room, storey);
      radiators.forEach((radiator, k) => {
        const width = radiatorWidth(radiator.output);
        const own = saved[String(radiator.radiatorId)];
        let place: RadiatorPlace;
        if (own && typeof own.x === "number" && typeof own.z === "number") {
          place = { x: own.x, z: own.z, rotY: own.rotY ?? 0 };
        } else if (spots.length) {
          // More radiators than spots share the best ones, spread along them.
          const spot = spots[k % spots.length];
          const round = Math.floor(k / spots.length);
          const share = Math.ceil(radiators.length / spots.length);
          place = placeOn(spot, share > 1 ? (round + 0.5) / share : 0.5);
        } else {
          place = { x: room.centre[0] + k * (width + 0.2), z: room.centre[1], rotY: 0 };
        }
        placed.push({ ...place, radiatorId: radiator.radiatorId, roomId: room.id, story: storey.story, width, saved: !!own && typeof own.x === "number" });
      });
    }
  }
  return placed;
}
