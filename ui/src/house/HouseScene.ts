// The three.js scene for the 3D house page. Plain three.js rather than react-three-fiber, so the
// page adds only three to the bundle. React owns the data; this owns the GPU objects, and is told
// what changed through setModel / setRooms / setRadiators.

import {
  AmbientLight,
  BoxGeometry,
  BufferGeometry,
  CircleGeometry,
  Color,
  DirectionalLight,
  Group,
  HemisphereLight,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector2,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { CSS2DObject, CSS2DRenderer } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { groundColour, radiatorColour } from "./colour";
import type { HouseModel, HouseRoom, Rect } from "./model";
import type { PlacedRadiator } from "./radiators";

export interface RoomLook {
  colour: string;
  /** The label's lines: name first. */
  lines: string[];
  mapped: boolean;
  /** Under-floor heating running in the room: the floor glows. */
  ufhOn?: boolean;
}

export interface RadiatorLook {
  /** Output as a share of the dT50 rating; null when unknown. */
  fraction: number | null;
  title: string;
}

const FLOOR_THICKNESS = 0.06;
const WALL_THICKNESS = 0.1;
const DOOR_THICKNESS = 0.05;
const RADIATOR_HEIGHT = 0.6;
const RADIATOR_DEPTH = 0.08;
const RADIATOR_BOTTOM = 0.15;

interface RoomObjects {
  floor: Mesh<BufferGeometry, MeshStandardMaterial>;
  air: Mesh<BufferGeometry, MeshStandardMaterial>;
  label: CSS2DObject;
}

/** A box along a→b on the plan, from y0 to y1 above the storey's floor. */
function slab(a: [number, number], b: [number, number], y0: number, y1: number, thickness: number): BufferGeometry {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const g = new BoxGeometry(Math.max(len, 0.01), Math.max(y1 - y0, 0.01), thickness);
  g.rotateY(-Math.atan2(b[1] - a[1], b[0] - a[0]));
  g.translate((a[0] + b[0]) / 2, (y0 + y1) / 2, (a[1] + b[1]) / 2);
  return g;
}

function boxesOf(rects: Rect[], y: number, height: number, inset = 0): BufferGeometry | null {
  const boxes = rects
    .filter(([, , w, d]) => w > 2 * inset && d > 2 * inset)
    .map(([x, z, w, d]) => {
      const g = new BoxGeometry(w - 2 * inset, height, d - 2 * inset);
      g.translate(x + w / 2, y + height / 2, z + d / 2);
      return g;
    });
  if (!boxes.length) return null;
  const merged = mergeGeometries(boxes, false);
  boxes.forEach((b) => b.dispose());
  return merged;
}

export class HouseScene {
  private renderer: WebGLRenderer;
  private labels: CSS2DRenderer;
  private scene = new Scene();
  private camera = new PerspectiveCamera(45, 1, 0.1, 500);
  private controls: OrbitControls;
  private house = new Group();
  private storeyGroups = new Map<number, { group: Group; index: number }>();
  private rooms = new Map<string, RoomObjects>();
  private radiators = new Map<number, Mesh<BufferGeometry, MeshStandardMaterial>>();
  private radiatorGroup = new Group();
  private ground: Mesh<CircleGeometry, MeshStandardMaterial>;
  private model: HouseModel | null = null;
  private explode = 0;
  private hidden = new Set<number>();
  private frame = 0;
  private resize: ResizeObserver;
  private raycaster = new Raycaster();
  private pointerDown: [number, number] | null = null;

  private container: HTMLElement;
  private onSelect: (roomId: string | null) => void;

  constructor(container: HTMLElement, onSelect: (roomId: string | null) => void) {
    this.container = container;
    this.onSelect = onSelect;
    this.renderer = new WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.domElement.style.display = "block";
    container.appendChild(this.renderer.domElement);

    this.labels = new CSS2DRenderer();
    Object.assign(this.labels.domElement.style, { position: "absolute", top: "0", left: "0", pointerEvents: "none" });
    container.appendChild(this.labels.domElement);

    this.scene.background = new Color("#f4f6f8");
    this.scene.add(new HemisphereLight("#ffffff", "#b0b4b8", 1.2));
    this.scene.add(new AmbientLight("#ffffff", 0.4));
    const sun = new DirectionalLight("#ffffff", 1.4);
    sun.position.set(10, 20, 8);
    this.scene.add(sun);

    this.ground = new Mesh(new CircleGeometry(1, 64), new MeshStandardMaterial({ color: groundColour(null), roughness: 1, transparent: true, opacity: 0.6 }));
    this.ground.rotation.x = -Math.PI / 2;
    this.scene.add(this.ground);
    this.scene.add(this.house);
    this.house.add(this.radiatorGroup);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.05;

    this.renderer.domElement.addEventListener("pointerdown", this.handleDown);
    this.renderer.domElement.addEventListener("pointerup", this.handleUp);

    this.resize = new ResizeObserver(() => this.fit());
    this.resize.observe(container);
    this.fit();

    const tick = () => {
      this.frame = requestAnimationFrame(tick);
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      this.labels.render(this.scene, this.camera);
    };
    tick();
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.controls.dispose();
    this.clear();
    this.ground.geometry.dispose();
    this.ground.material.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.labels.domElement.remove();
  }

  private fit(): void {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private clear(): void {
    for (const { group } of this.storeyGroups.values()) {
      group.traverse((o) => {
        if (o instanceof Mesh) {
          o.geometry.dispose();
          (o.material as MeshStandardMaterial).dispose();
        }
      });
      this.house.remove(group);
    }
    for (const room of this.rooms.values()) room.label.element.remove();
    this.storeyGroups.clear();
    this.rooms.clear();
    this.clearRadiators();
  }

  private clearRadiators(): void {
    for (const mesh of this.radiators.values()) {
      mesh.geometry.dispose();
      mesh.material.dispose();
      mesh.removeFromParent();
    }
    this.radiators.clear();
  }

  setModel(model: HouseModel | null): void {
    this.clear();
    this.model = model;
    if (!model) return;

    model.storeys.forEach((storey, index) => {
      const group = new Group();
      group.userData.story = storey.story;
      this.storeyGroups.set(storey.story, { group, index });
      this.house.add(group);

      const h = storey.wallHeight;
      // heatlossdb's wall pieces stop either side of every window, door and opening, so the wall
      // below a sill and above a head is put back here.
      const fills = [...storey.windows, ...storey.doors, ...storey.openings].flatMap((hole) => [
        ...(hole.sill > 0.02 ? [slab(hole.a, hole.b, 0, hole.sill, WALL_THICKNESS)] : []),
        ...(hole.head < h - 0.02 ? [slab(hole.a, hole.b, hole.head, h, WALL_THICKNESS)] : []),
      ]);
      const pieces = [...storey.walls.flatMap((wall) => wall.pieces.map((p) => slab(p.a, p.b, 0, h, WALL_THICKNESS))), ...fills];
      this.addMerged(group, pieces, new MeshStandardMaterial({ color: "#e8e6e1", transparent: true, opacity: 0.35, depthWrite: false }), 2);

      this.addMerged(
        group,
        storey.windows.map((w) => slab(w.a, w.b, w.sill, Math.max(w.sill + 0.2, w.head), WALL_THICKNESS * 1.2)),
        new MeshStandardMaterial({ color: "#8ec5ff", transparent: true, opacity: 0.55, depthWrite: false }),
        3,
      );

      this.addMerged(
        group,
        storey.doors.map((d) => slab(d.a, d.b, 0, Math.min(h, Math.max(1.8, d.head)), DOOR_THICKNESS)),
        new MeshStandardMaterial({ color: "#a0703f", roughness: 0.7, transparent: true, opacity: 0.85 }),
        3,
      );

      for (const room of storey.rooms) this.addRoom(group, room, storey.wallHeight);
    });

    const radius = model.size * 0.85;
    this.ground.scale.setScalar(radius);
    this.ground.position.set(model.centre[0], (model.storeys[0]?.floorY ?? 0) - 0.01, model.centre[1]);
    this.layout();
    this.resetView();
  }

  private addMerged(group: Group, parts: BufferGeometry[], material: MeshStandardMaterial, renderOrder: number): void {
    if (!parts.length) {
      material.dispose();
      return;
    }
    const mesh = new Mesh(mergeGeometries(parts, false), material);
    mesh.renderOrder = renderOrder;
    group.add(mesh);
    parts.forEach((g) => g.dispose());
  }

  private addRoom(group: Group, room: HouseRoom, wallHeight: number): void {
    const floorGeometry = boxesOf(room.rects, 0, FLOOR_THICKNESS) ?? new BufferGeometry();
    const floor = new Mesh(floorGeometry, new MeshStandardMaterial({ color: "#cccccc", roughness: 0.8 }));
    floor.userData.roomId = room.id;
    group.add(floor);

    // The room's air: a faint tint of the same colour, inset from the walls.
    const airGeometry = boxesOf(room.rects, FLOOR_THICKNESS, wallHeight - FLOOR_THICKNESS - 0.05, 0.02) ?? new BufferGeometry();
    const air = new Mesh(airGeometry, new MeshStandardMaterial({ color: "#cccccc", transparent: true, opacity: 0.16, depthWrite: false }));
    air.userData.roomId = room.id;
    air.renderOrder = 1;
    group.add(air);

    const div = document.createElement("div");
    div.className = "house-label";
    const label = new CSS2DObject(div);
    label.position.set(room.centre[0], wallHeight * 0.55, room.centre[1]);
    group.add(label);

    this.rooms.set(room.id, { floor, air, label });
  }

  /** Spreads the storeys apart by this many metres, so the lower ones can be seen. */
  setExplode(metres: number): void {
    this.explode = metres;
    this.layout();
  }

  /** Hides the storeys listed. */
  setHidden(stories: number[]): void {
    this.hidden = new Set(stories);
    this.layout();
  }

  private layout(): void {
    if (!this.model) return;
    for (const storey of this.model.storeys) {
      const entry = this.storeyGroups.get(storey.story);
      if (!entry) continue;
      entry.group.position.y = storey.floorY + entry.index * this.explode;
      entry.group.visible = !this.hidden.has(storey.story);
    }
    for (const mesh of this.radiators.values()) {
      const story = mesh.userData.story as number;
      const entry = this.storeyGroups.get(story);
      const storey = this.model.storeys.find((s) => s.story === story);
      mesh.position.y = (storey?.floorY ?? 0) + (entry?.index ?? 0) * this.explode + RADIATOR_BOTTOM + RADIATOR_HEIGHT / 2;
      mesh.visible = !this.hidden.has(story);
    }
  }

  resetView(): void {
    if (!this.model) return;
    const [cx, cz] = this.model.centre;
    const bottom = Math.min(...this.model.storeys.map((s) => s.floorY));
    const top = Math.max(...this.model.storeys.map((s) => s.floorY + s.wallHeight));
    this.controls.target.set(cx, (bottom + top) / 2, cz);
    const d = this.model.size * 0.95;
    this.camera.position.set(cx + d * 0.5, top + d * 0.75, cz + d * 0.85);
    this.controls.update();
  }

  setRooms(looks: Map<string, RoomLook>, selected: string | null): void {
    for (const [id, room] of this.rooms) {
      const look = looks.get(id);
      const colour = look?.colour ?? "#cccccc";
      room.floor.material.color.set(colour);
      room.floor.material.emissive.set(look?.ufhOn ? "#ff7a1a" : id === selected ? "#3355ff" : "#000000");
      room.floor.material.emissiveIntensity = look?.ufhOn ? 0.35 : 0.25;
      room.air.material.color.set(colour);
      room.air.material.opacity = id === selected ? 0.32 : look?.mapped ? 0.2 : 0.06;

      const div = room.label.element;
      div.replaceChildren(
        ...(look?.lines ?? []).map((text, k) => {
          const line = document.createElement(k === 0 ? "strong" : "div");
          line.textContent = text;
          return line;
        }),
      );
      Object.assign(div.style, {
        background: id === selected ? "rgba(255,255,255,0.95)" : "rgba(255,255,255,0.8)",
        border: id === selected ? "1px solid #3355ff" : "1px solid rgba(0,0,0,0.15)",
        borderRadius: "4px",
        padding: "1px 5px",
        fontSize: "11px",
        lineHeight: "1.25",
        textAlign: "center",
        whiteSpace: "nowrap",
        opacity: look?.mapped ? "1" : "0.6",
      });
    }
  }

  setRadiators(placed: PlacedRadiator[], looks: Map<number, RadiatorLook>): void {
    const wanted = new Set(placed.map((p) => p.radiatorId));
    for (const [id, mesh] of this.radiators) {
      if (!wanted.has(id)) {
        mesh.geometry.dispose();
        mesh.material.dispose();
        mesh.removeFromParent();
        this.radiators.delete(id);
      }
    }
    for (const p of placed) {
      let mesh = this.radiators.get(p.radiatorId);
      if (!mesh || mesh.userData.width !== p.width) {
        if (mesh) {
          mesh.geometry.dispose();
          mesh.material.dispose();
          mesh.removeFromParent();
        }
        mesh = new Mesh(new BoxGeometry(p.width, RADIATOR_HEIGHT, RADIATOR_DEPTH), new MeshStandardMaterial({ roughness: 0.4 }));
        mesh.userData.width = p.width;
        this.radiatorGroup.add(mesh);
        this.radiators.set(p.radiatorId, mesh);
      }
      mesh.userData.story = p.story;
      mesh.position.x = p.x;
      mesh.position.z = p.z;
      mesh.rotation.y = p.rotY;
      const { colour, glow } = radiatorColour(looks.get(p.radiatorId)?.fraction ?? null);
      mesh.material.color.set(colour);
      mesh.material.emissive.set(colour);
      mesh.material.emissiveIntensity = glow;
    }
    this.layout();
  }

  setOutdoor(temperature: number | null): void {
    this.ground.material.color.set(groundColour(temperature));
  }

  private handleDown = (e: PointerEvent) => {
    this.pointerDown = [e.clientX, e.clientY];
  };

  // A click (not a drag) picks the room under the pointer, or clears the pick.
  private handleUp = (e: PointerEvent) => {
    const down = this.pointerDown;
    this.pointerDown = null;
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const floors = [...this.rooms.values()].filter((r) => r.floor.parent?.visible).map((r) => r.floor);
    const hit = this.raycaster.intersectObjects(floors, false)[0];
    this.onSelect((hit?.object.userData.roomId as string | undefined) ?? null);
  };
}
