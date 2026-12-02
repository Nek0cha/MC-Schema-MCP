/**
 * Browser entry of the 3D preview. Polls the preview server for changed chunks,
 * meshes them in Web Workers and draws them with three.js.
 *
 * Palette handling: the server numbers display blocks per project. When the
 * assets become ready it re-bakes those entries and bumps `paletteVersion`;
 * the viewer then drops its palette, refetches it in full, rebuilds the
 * texture set and re-meshes every chunk. Chunk cells keep their ids.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { decodeChunks } from '../chunk-codec.js';
import { Atlas, MISSING_TEXTURE } from './atlas.js';
import { presetPose, VIEW_PRESETS, type ViewPreset } from './camera-presets.js';
import type { ClipBox, MeshBuffers } from './mesher.js';
import { walkDelta, walkKeyOf, walkSpeed, type WalkKeys } from './walk.js';
import type { MeshedMessage, PaletteEntryMessage, ToWorker } from './worker-protocol.js';

declare global {
  interface Window {
    __previewReady?: boolean;
    __previewError?: string;
    __previewStats?: { chunks: number; meshes: number; palette: number; textures: boolean; assets: string };
  }
}

type Vec = { x: number; y: number; z: number };
interface Bounds {
  min: Vec;
  max: Vec;
}
interface Status {
  project: string;
  revision: number;
  bounds: Bounds | null;
  paletteVersion: number;
  assets: { state: string; version: string; error?: string };
}
type MeshType = 'opaque' | 'cutout' | 'translucent';
const MESH_TYPES: MeshType[] = ['opaque', 'cutout', 'translucent'];

const params = new URLSearchParams(location.search);
const projectParam = params.get('project');
const showUi = params.get('ui') !== '0';
const focusParam = params.get('focus');
const marginParam = params.get('margin');
const initialView = (VIEW_PRESETS as readonly string[]).includes(params.get('view') ?? '')
  ? (params.get('view') as ViewPreset)
  : 'iso_se';
const clipParam = params.get('clipY');
const clipMinParam = params.get('clipMinY');
/** cut=1: draw only the blocks inside the focus box, so its sides become cross-sections. */
const cutParam = params.get('cut') === '1';
const markersParam = params.get('markers') !== '0';
const gridParam = params.get('grid') === '1';
const aoParam = params.get('ao') !== '0';
const highlightParams = params.getAll('highlight').filter((h) => h.trim() !== '');

function intParam(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

if (!showUi) document.body.classList.add('no-ui');

function el<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function fail(message: string): void {
  window.__previewError = message;
  const box = el('message');
  box.style.display = 'block';
  box.textContent = message;
}

function apiUrl(path: string, extra: Record<string, string | number> = {}): string {
  const q = new URLSearchParams();
  if (projectParam) q.set('project', projectParam);
  for (const [k, v] of Object.entries(extra)) q.set(k, String(v));
  return `${path}?${q.toString()}`;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-store' });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `Request failed: ${url} (${res.status})`);
  return body as T;
}

// ---------------------------------------------------------------- scene

THREE.ColorManagement.enabled = false;

let renderer: THREE.WebGLRenderer | undefined;
try {
  renderer = new THREE.WebGLRenderer({ canvas: el<HTMLCanvasElement>('canvas'), antialias: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // vertex colors and textures are used as-is, like the game
} catch (err) {
  fail(`WebGL is not available: ${err instanceof Error ? err.message : String(err)}`);
}

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x8fb4d9);
const chunkGroup = new THREE.Group();
/** Raid map markers (see the markers section). */
const overlayGroup = new THREE.Group();
/** Highlighted blocks, the selection box, and the grid/labels. */
const highlightGroup = new THREE.Group();
const selectionGroup = new THREE.Group();
const guideGroup = new THREE.Group();
scene.add(chunkGroup, overlayGroup, highlightGroup, selectionGroup, guideGroup);

const atlas = new Atlas();
const atlasTexture = new THREE.CanvasTexture(atlas.canvas);
atlasTexture.colorSpace = THREE.NoColorSpace;
atlasTexture.magFilter = THREE.NearestFilter;
atlasTexture.minFilter = THREE.NearestFilter;
atlasTexture.generateMipmaps = false;
atlasTexture.flipY = false;

const materials: Record<MeshType, THREE.Material> = {
  // alphaTest: overlay quads (grass block sides) have transparent texels but live in the opaque pass.
  opaque: new THREE.MeshBasicMaterial({ map: atlasTexture, vertexColors: true, alphaTest: 0.5 }),
  cutout: new THREE.MeshBasicMaterial({ map: atlasTexture, vertexColors: true, alphaTest: 0.5, side: THREE.DoubleSide }),
  translucent: new THREE.MeshBasicMaterial({
    map: atlasTexture,
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide
  })
};

let camera: THREE.PerspectiveCamera | THREE.OrthographicCamera = new THREE.PerspectiveCamera(50, 1, 0.1, 5000);
let controls: OrbitControls | undefined;
let ortho = params.get('ortho') === '1';
let currentView: ViewPreset = initialView;
let needsRender = true;

// ---------------------------------------------------------------- state

let status: Status | null = null;
let revision = 0;
let paletteVersion = -1;
let paletteSize = 0;
const entries: (PaletteEntryMessage | undefined)[] = [];
const chunks = new Map<string, Uint16Array>();
const dirty = new Set<string>();
/** Blocks above this Y are hidden. */
let clipY: number | undefined = intParam(clipParam);
/** Blocks below this Y are hidden. */
let clipMinY: number | undefined = intParam(clipMinParam);
let aoOn = aoParam;
let texturesOn = false;

const chunkKey = (cx: number, cy: number, cz: number) => `${cx},${cy},${cz}`;
const parseKey = (key: string) => {
  const [cx, cy, cz] = key.split(',').map(Number);
  return { cx, cy, cz };
};

// ---------------------------------------------------------------- workers

interface Pooled {
  worker: Worker;
  busy: boolean;
}
const poolSize = Math.max(1, Math.min(8, navigator.hardwareConcurrency || 4));
const pool: Pooled[] = [];
const pending = new Set<string>();
const latestSeq = new Map<string, number>();
const inFlight = new Map<number, { key: string; built: string }>();
let seqCounter = 0;
const idleWaiters: (() => void)[] = [];

interface ChunkMeshes {
  built: string;
  meshes: Partial<Record<MeshType, THREE.Mesh>>;
}
const meshes = new Map<string, ChunkMeshes>();

function broadcast(msg: ToWorker): void {
  for (const p of pool) p.worker.postMessage(msg);
}

function startWorkers(): void {
  for (let i = 0; i < poolSize; i++) {
    const worker = new Worker('/client/mesh-worker.js', { type: 'module' });
    const pooled: Pooled = { worker, busy: false };
    worker.onmessage = (event: MessageEvent<MeshedMessage>) => {
      pooled.busy = false;
      applyMesh(event.data);
      dispatch();
    };
    worker.onerror = (event) => fail(`Mesh worker failed: ${event.message}`);
    pool.push(pooled);
  }
}

/** The box of blocks to draw (height cuts plus the focus box when cut=1), or undefined to draw everything. */
function clipBox(): ClipBox | undefined {
  const min: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const max: [number, number, number] = [Infinity, Infinity, Infinity];
  if (cutParam) {
    const f = parseFocusParam();
    if (f) {
      min[0] = f.min.x;
      min[1] = f.min.y;
      min[2] = f.min.z;
      max[0] = f.max.x;
      max[1] = f.max.y;
      max[2] = f.max.z;
    }
  }
  if (clipY !== undefined) max[1] = Math.min(max[1], clipY);
  if (clipMinY !== undefined) min[1] = Math.max(min[1], clipMinY);
  if (min.every((v) => v === -Infinity) && max.every((v) => v === Infinity)) return undefined;
  return { min, max };
}

/**
 * What a chunk's mesh depends on besides its cells: 'none' when the clip box
 * misses the chunk, otherwise the clip box limited to the chunk plus the one
 * block around it (cut faces and occlusion look one block outward), and the AO switch.
 */
function clipClass(cx: number, cy: number, cz: number): string {
  const box = clipBox();
  const ao = aoOn ? '' : '|noao';
  if (!box) return 'full' + ao;
  const lo = [cx * 16, cy * 16, cz * 16];
  const parts: number[] = [];
  let full = true;
  for (let i = 0; i < 3; i++) {
    if (box.max![i] < lo[i] || box.min![i] > lo[i] + 15) return 'none';
    const a = Math.max(box.min![i], lo[i] - 1);
    const b = Math.min(box.max![i], lo[i] + 16);
    if (a !== lo[i] - 1 || b !== lo[i] + 16) full = false;
    parts.push(a, b);
  }
  return (full ? 'full' : parts.join(',')) + ao;
}

function clipClassOf(key: string): string {
  const { cx, cy, cz } = parseKey(key);
  return clipClass(cx, cy, cz);
}

/** Re-meshes every chunk whose clip class or AO switch changed. */
function remeshForClip(): void {
  for (const key of chunks.keys()) {
    const entry = meshes.get(key);
    if (!entry || entry.built !== clipClassOf(key)) queueMesh(key);
  }
  dispatch();
}

function removeMeshes(key: string): void {
  const entry = meshes.get(key);
  if (!entry) return;
  for (const mesh of Object.values(entry.meshes)) {
    chunkGroup.remove(mesh);
    mesh.geometry.dispose();
  }
  meshes.delete(key);
  needsRender = true;
}

function queueMesh(key: string): void {
  pending.add(key);
}

function dispatch(): void {
  for (const p of pool) {
    if (p.busy) continue;
    let key: string | undefined;
    for (const k of pending) {
      key = k;
      break;
    }
    while (key !== undefined) {
      pending.delete(key);
      const cells = chunks.get(key);
      const { cx, cy, cz } = parseKey(key);
      if (!cells) {
        removeMeshes(key);
      } else if (clipClass(cx, cy, cz) === 'none') {
        removeMeshes(key);
        latestSeq.delete(key);
        meshes.set(key, { built: 'none', meshes: {} });
      } else {
        const around: Record<string, Uint16Array> = {};
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dz = -1; dz <= 1; dz++) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const n = chunks.get(chunkKey(cx + dx, cy + dy, cz + dz));
              if (n) around[`${dx},${dy},${dz}`] = n;
            }
          }
        }
        const seq = ++seqCounter;
        latestSeq.set(key, seq);
        inFlight.set(seq, { key, built: clipClass(cx, cy, cz) });
        p.busy = true;
        p.worker.postMessage({
          type: 'mesh',
          key,
          seq,
          cx,
          cy,
          cz,
          cells,
          neighbors: {},
          around,
          clip: clipBox(),
          ao: aoOn
        } satisfies ToWorker);
        break;
      }
      key = undefined;
      for (const k of pending) {
        key = k;
        break;
      }
    }
  }
  if (pending.size === 0 && pool.every((p) => !p.busy)) {
    for (const resolve of idleWaiters.splice(0)) resolve();
  }
}

function meshesIdle(): Promise<void> {
  dispatch();
  if (pending.size === 0 && pool.every((p) => !p.busy)) return Promise.resolve();
  return new Promise((resolve) => idleWaiters.push(resolve));
}

function toGeometry(b: MeshBuffers): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(b.positions, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(b.uvs, 2));
  g.setAttribute('color', new THREE.BufferAttribute(b.colors, 3));
  g.setIndex(new THREE.BufferAttribute(b.indices, 1));
  g.computeBoundingSphere();
  return g;
}

function applyMesh(msg: MeshedMessage): void {
  const job = inFlight.get(msg.seq);
  inFlight.delete(msg.seq);
  if (!job || latestSeq.get(msg.key) !== msg.seq || !chunks.has(msg.key)) return;
  removeMeshes(msg.key);
  const entry: ChunkMeshes = { built: job.built, meshes: {} };
  for (const type of MESH_TYPES) {
    const buffers = msg[type];
    if (buffers.indices.length === 0) continue;
    const mesh = new THREE.Mesh(toGeometry(buffers), materials[type]);
    mesh.position.set(...msg.center);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    chunkGroup.add(mesh);
    entry.meshes[type] = mesh;
  }
  meshes.set(msg.key, entry);
  needsRender = true;
}

// ---------------------------------------------------------------- markers

type Pos3 = [number, number, number];
type MarkerData =
  | { kind: 'player_spawn'; markerId: string; pos: Pos3; facing: number }
  | { kind: 'extract'; markerId: string; id: string; pos: Pos3; radius: number }
  | { kind: 'loot'; markerId: string; pos: Pos3; type: string; tier: number }
  | { kind: 'enemy_spawn'; markerId: string; pos: Pos3; squadSize: [number, number]; tier: number }
  | { kind: 'patrol_route'; markerId: string; id: string; points: Pos3[] };

// Same colors as the preview.png plan view.
const MARKER_COLOR = {
  player_spawn: 0x28c83c,
  extract: 0x00c8ff,
  enemy_spawn: 0xe61e1e,
  patrol_route: 0xff8c00,
  loot: [0xffeb82, 0xffcd00, 0xb48c00]
};

let markersVisible = markersParam;
let markersSignature = '';
const markerTargets: THREE.Object3D[] = [];

function describeMarker(m: MarkerData): string {
  const at = (p: Pos3) => `(${p[0]}, ${p[1]}, ${p[2]})`;
  switch (m.kind) {
    case 'player_spawn':
      return `player spawn ${m.markerId} ${at(m.pos)} facing ${m.facing}`;
    case 'extract':
      return `extract "${m.id}" ${m.markerId} ${at(m.pos)} radius ${m.radius}`;
    case 'loot':
      return `loot ${m.markerId} ${at(m.pos)} ${m.type} tier ${m.tier}`;
    case 'enemy_spawn':
      return `enemy spawn ${m.markerId} ${at(m.pos)} squad ${m.squadSize[0]}-${m.squadSize[1]} tier ${m.tier}`;
    case 'patrol_route':
      return `patrol route "${m.id}" ${m.markerId}, ${m.points.length} points`;
  }
}

function clearMarkerObjects(): void {
  for (const child of [...overlayGroup.children]) {
    overlayGroup.remove(child);
    child.traverse((o) => {
      const mesh = o as THREE.Mesh;
      mesh.geometry?.dispose();
      (mesh.material as THREE.Material | undefined)?.dispose();
    });
  }
  markerTargets.length = 0;
}

function pillar(pos: Pos3, color: number, label: string): THREE.Mesh {
  // pos is the cell the feet occupy: the column covers that cell and the one above it.
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.6, 2, 0.6),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.6, depthWrite: false })
  );
  mesh.position.set(pos[0] + 0.5, pos[1] + 1, pos[2] + 0.5);
  mesh.userData.label = label;
  markerTargets.push(mesh);
  return mesh;
}

function lineObject(points: THREE.Vector3[], color: number, loop = false): THREE.Line {
  const material = new THREE.LineBasicMaterial({ color, depthTest: false });
  const geometry = new THREE.BufferGeometry().setFromPoints(points);
  const line = loop ? new THREE.LineLoop(geometry, material) : new THREE.Line(geometry, material);
  line.renderOrder = 10;
  return line;
}

function buildMarkerObjects(markers: MarkerData[]): void {
  clearMarkerObjects();
  for (const m of markers) {
    const label = describeMarker(m);
    if (m.kind === 'player_spawn') {
      overlayGroup.add(pillar(m.pos, MARKER_COLOR.player_spawn, label));
      // Minecraft yaw: 0 = south (+z), 90 = west (-x).
      const yaw = (m.facing * Math.PI) / 180;
      const from = new THREE.Vector3(m.pos[0] + 0.5, m.pos[1] + 1, m.pos[2] + 0.5);
      const to = from.clone().add(new THREE.Vector3(-Math.sin(yaw) * 2, 0, Math.cos(yaw) * 2));
      overlayGroup.add(lineObject([from, to], MARKER_COLOR.player_spawn));
    } else if (m.kind === 'extract') {
      overlayGroup.add(pillar(m.pos, MARKER_COLOR.extract, label));
      const ring: THREE.Vector3[] = [];
      for (let i = 0; i < 64; i++) {
        const a = (i / 64) * Math.PI * 2;
        ring.push(new THREE.Vector3(m.pos[0] + 0.5 + Math.cos(a) * m.radius, m.pos[1] + 0.05, m.pos[2] + 0.5 + Math.sin(a) * m.radius));
      }
      overlayGroup.add(lineObject(ring, MARKER_COLOR.extract, true));
    } else if (m.kind === 'enemy_spawn') {
      overlayGroup.add(pillar(m.pos, MARKER_COLOR.enemy_spawn, label));
    } else if (m.kind === 'loot') {
      const color = MARKER_COLOR.loot[Math.min(2, Math.max(0, m.tier - 1))];
      const box = new THREE.Mesh(
        new THREE.BoxGeometry(1.04, 1.04, 1.04),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.25, depthWrite: false })
      );
      box.position.set(m.pos[0] + 0.5, m.pos[1] + 0.5, m.pos[2] + 0.5);
      box.userData.label = label;
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(box.geometry), new THREE.LineBasicMaterial({ color, depthTest: false }));
      edges.renderOrder = 10;
      box.add(edges);
      markerTargets.push(box);
      overlayGroup.add(box);
    } else {
      const points = m.points.map((p) => new THREE.Vector3(p[0] + 0.5, p[1] + 0.5, p[2] + 0.5));
      overlayGroup.add(lineObject(points, MARKER_COLOR.patrol_route));
      // Thin lines are hard to hover; a small column at each point carries the label.
      for (const p of m.points) overlayGroup.add(pillar(p, MARKER_COLOR.patrol_route, label));
    }
  }
  overlayGroup.visible = markersVisible;
  needsRender = true;
}

async function syncMarkers(): Promise<void> {
  if (!markersParam) return;
  const data = await getJson<{ markers: MarkerData[] }>(apiUrl('/api/markers'));
  const signature = JSON.stringify(data.markers);
  if (signature === markersSignature) return;
  markersSignature = signature;
  buildMarkerObjects(data.markers);
}

function pickMarker(clientX: number, clientY: number): string | null {
  if (!markersVisible || markerTargets.length === 0) return null;
  const { w, h } = viewportSize();
  const ray = new THREE.Raycaster();
  ray.setFromCamera(new THREE.Vector2((clientX / w) * 2 - 1, -(clientY / h) * 2 + 1), camera);
  const hit = ray.intersectObjects(markerTargets, false)[0];
  return hit ? (hit.object.userData.label as string) : null;
}

function setupMarkerToggle(): void {
  const box = el<HTMLInputElement>('markersToggle');
  box.checked = markersVisible;
  if (!markersParam) box.disabled = true;
  box.addEventListener('change', () => {
    markersVisible = box.checked;
    overlayGroup.visible = markersVisible;
    needsRender = true;
  });
}

// ---------------------------------------------------------------- data sync

function resetPalette(): void {
  entries.length = 0;
  paletteSize = 0;
  broadcast({ type: 'reset' });
}

function textureUrl(name: string): string {
  return `/assets/${status?.assets.version}/textures/${name}.png`;
}

async function syncPaletteAndTextures(): Promise<void> {
  if (!status) return;
  const resp = await getJson<{ version: number; entries: PaletteEntryMessage[] }>(
    apiUrl('/api/palette', { since: paletteSize, version: paletteVersion })
  );
  if (resp.version !== paletteVersion) {
    resetPalette();
    paletteVersion = resp.version;
    for (const key of chunks.keys()) queueMesh(key);
  }
  const fresh = resp.entries;
  for (const e of fresh) entries[e.id] = e;
  if (fresh.length > 0) paletteSize = Math.max(paletteSize, fresh[fresh.length - 1].id);

  const wasOn = texturesOn;
  texturesOn = status.assets.state === 'ready';
  if (texturesOn) {
    atlas.addMissing();
    const names = new Set<string>();
    for (const e of fresh) for (const q of e.model?.quads ?? []) names.add(q.texture);
    await atlas.add(names, textureUrl);
  }
  if (fresh.length > 0) broadcast({ type: 'palette', entries: fresh });
  broadcast({ type: 'atlas', rects: texturesOn ? atlas.rects(true) : {}, white: atlas.white });
  atlasTexture.needsUpdate = true;
  if (wasOn !== texturesOn) for (const key of chunks.keys()) queueMesh(key);
  updateUnresolved();
}

async function fetchChunks(): Promise<number> {
  const extra: Record<string, string | number> = { since: revision };
  if (focusParam) extra.focus = focusParam;
  if (marginParam) extra.margin = marginParam;
  const res = await fetch(apiUrl('/api/chunks', extra), { cache: 'no-store' });
  if (!res.ok) throw new Error(`Chunk request failed (${res.status})`);
  const newRevision = Number(res.headers.get('x-revision'));
  const records = decodeChunks(new Uint8Array(await res.arrayBuffer()));
  for (const r of records) {
    const key = chunkKey(r.cx, r.cy, r.cz);
    if (r.removed) {
      chunks.delete(key);
      latestSeq.delete(key);
      removeMeshes(key);
    } else if (r.cells) {
      chunks.set(key, r.cells);
    }
    queueMesh(key);
    // Ambient occlusion and cut faces look into the surrounding chunks, so those need new meshes too.
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const k = chunkKey(r.cx + dx, r.cy + dy, r.cz + dz);
          if (chunks.has(k)) queueMesh(k);
        }
      }
    }
  }
  revision = newRevision;
  return records.length;
}

let syncing = false;
async function sync(): Promise<void> {
  if (syncing) return;
  syncing = true;
  try {
    const next = await getJson<Status>(apiUrl('/api/status'));
    const first = status === null;
    status = next;
    updateToolbar();
    await syncMarkers();
    const assetsChanged = next.assets.state === 'ready' !== texturesOn;
    if (first || next.revision !== revision || next.paletteVersion !== paletteVersion || assetsChanged) {
      await fetchChunks();
      await syncPaletteAndTextures();
      if (first) setupClip();
      else if (JSON.stringify(clipBounds) !== JSON.stringify(next.bounds)) {
        clipBounds = next.bounds;
        updateClipUi();
      }
      await syncHighlight();
      buildGuides();
      for (const key of chunks.keys()) {
        const entry = meshes.get(key);
        if (entry && entry.built !== clipClassOf(key) && !pending.has(key)) queueMesh(key);
      }
      dispatch();
    }
  } finally {
    syncing = false;
  }
}

// ---------------------------------------------------------------- camera

function parseFocusParam(): Bounds | null {
  if (!focusParam) return null;
  const n = focusParam.split(',').map(Number);
  if (n.length !== 6 || !n.every(Number.isFinite)) return null;
  return {
    min: { x: Math.min(n[0], n[3]), y: Math.min(n[1], n[4]), z: Math.min(n[2], n[5]) },
    max: { x: Math.max(n[0], n[3]), y: Math.max(n[1], n[4]), z: Math.max(n[2], n[5]) }
  };
}

function focusBounds(): Bounds | null {
  return parseFocusParam() ?? status?.bounds ?? null;
}

/** The focus (or project) box limited to the height cuts: what is actually drawn. */
function visibleBounds(): Bounds | null {
  const full = focusBounds();
  if (!full) return null;
  const minY = clipMinY !== undefined ? Math.min(Math.max(full.min.y, clipMinY), full.max.y) : full.min.y;
  const maxY = clipY !== undefined ? Math.max(Math.min(full.max.y, clipY), minY) : full.max.y;
  return { min: { ...full.min, y: minY }, max: { ...full.max, y: maxY } };
}

function viewportSize(): { w: number; h: number } {
  return { w: window.innerWidth, h: window.innerHeight };
}

function applyView(preset: ViewPreset): void {
  currentView = preset;
  const bounds = visibleBounds() ?? { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 15, z: 15 } };
  const { w, h } = viewportSize();
  const aspect = w / h;
  // Leave room for the coordinate labels around the box when the grid is on.
  const pad = gridOn ? Math.max(2, Math.ceil(Math.max(bounds.max.x - bounds.min.x, bounds.max.z - bounds.min.z) * 0.08)) : 0;
  const framed = pad
    ? {
        min: { x: bounds.min.x - pad, y: bounds.min.y, z: bounds.min.z - pad },
        max: { x: bounds.max.x + pad, y: bounds.max.y, z: bounds.max.z + pad }
      }
    : bounds;
  const pose = presetPose(preset, framed, 50, aspect);
  const useOrtho = ortho && preset === 'top';
  const dist = Math.hypot(
    pose.position[0] - pose.target[0],
    pose.position[1] - pose.target[1],
    pose.position[2] - pose.target[2]
  );
  if (useOrtho) {
    const halfX = ((framed.max.x + 1 - framed.min.x) / 2) * 1.05;
    const halfZ = ((framed.max.z + 1 - framed.min.z) / 2) * 1.05;
    const halfH = Math.max(halfZ, halfX / aspect);
    camera = new THREE.OrthographicCamera(-halfH * aspect, halfH * aspect, halfH, -halfH, 0.1, dist * 40);
  } else {
    camera = new THREE.PerspectiveCamera(50, aspect, Math.max(0.1, dist / 1000), dist * 40);
  }
  camera.up.set(...pose.up);
  camera.position.set(...pose.position);
  controls?.dispose();
  controls = new OrbitControls(camera, el<HTMLCanvasElement>('canvas'));
  controls.target.set(...pose.target);
  controls.enableDamping = false;
  controls.addEventListener('change', () => {
    needsRender = true;
  });
  controls.update();
  needsRender = true;
  for (const b of document.querySelectorAll<HTMLButtonElement>('#presets button')) {
    b.classList.toggle('active', b.dataset.view === preset);
  }
  el('ortho').classList.toggle('active', ortho);
}

function resize(): void {
  const { w, h } = viewportSize();
  renderer?.setSize(w, h, false);
  if (camera instanceof THREE.PerspectiveCamera) {
    camera.aspect = w / h;
  } else {
    const halfH = camera.top;
    camera.left = -halfH * (w / h);
    camera.right = halfH * (w / h);
  }
  camera.updateProjectionMatrix();
  needsRender = true;
}

function renderFrame(): boolean {
  if (!renderer || !needsRender) return false;
  needsRender = false;
  updateCompass();
  updateGuideLabels();
  renderer.render(scene, camera);
  return true;
}

// ---------------------------------------------------------------- UI

function updateToolbar(): void {
  if (!status) return;
  el('projectName').textContent = status.project;
  const b = status.bounds;
  el('dims').textContent = b ? `${b.max.x - b.min.x + 1} x ${b.max.y - b.min.y + 1} x ${b.max.z - b.min.z + 1}` : 'empty';
  el('revision').textContent = String(status.revision);
  const assets = el('assets');
  const a = status.assets;
  assets.textContent =
    a.state === 'ready'
      ? `textures ${a.version}`
      : a.state === 'downloading'
        ? `downloading textures ${a.version}... (colors only)`
        : a.state === 'failed'
          ? `textures unavailable (${a.error ?? 'download failed'}); colors only`
          : 'textures not loaded; colors only';
  assets.classList.toggle('bad', a.state !== 'ready');
}

function updateUnresolved(): void {
  const box = el('unresolved');
  const names = new Set<string>();
  if (texturesOn) {
    for (const e of entries) {
      if (e?.model?.status === 'unresolved') names.add(e.key.split('[')[0]);
    }
  }
  box.style.display = names.size > 0 ? 'block' : 'none';
  box.textContent = names.size > 0 ? `Unresolved block ids (drawn magenta): ${[...names].join(', ')}` : '';
}

let clipBounds: Bounds | null = null;

function updateClipUi(): void {
  const b = clipBounds;
  if (!b) return;
  const top = el<HTMLInputElement>('clip');
  const bottom = el<HTMLInputElement>('clipMin');
  for (const slider of [top, bottom]) {
    slider.min = String(b.min.y);
    slider.max = String(b.max.y);
  }
  top.value = String(clipY ?? b.max.y);
  bottom.value = String(clipMinY ?? b.min.y);
  const lo = clipMinY ?? b.min.y;
  const hi = clipY ?? b.max.y;
  el('clipLabel').textContent = clipY === undefined && clipMinY === undefined ? 'all' : lo === hi ? `${lo}` : `${lo}..${hi}`;
}

/** Sets the height cuts (undefined = no cut on that side) and re-meshes what changed. */
function setClip(bottom: number | undefined, top: number | undefined): void {
  const b = clipBounds;
  if (b) {
    if (top !== undefined) top = Math.min(Math.max(top, b.min.y), b.max.y);
    if (bottom !== undefined) bottom = Math.min(Math.max(bottom, b.min.y), b.max.y);
    if (top !== undefined && top >= b.max.y) top = undefined;
    if (bottom !== undefined && bottom <= b.min.y) bottom = undefined;
  }
  if (top !== undefined && bottom !== undefined && bottom > top) {
    if (bottom !== clipMinY) top = bottom;
    else bottom = top;
  }
  clipY = top;
  clipMinY = bottom;
  updateClipUi();
  remeshForClip();
  buildGuides();
}

function setupClip(): void {
  clipBounds = status?.bounds ?? null;
  if (!clipBounds) return;
  const top = el<HTMLInputElement>('clip');
  const bottom = el<HTMLInputElement>('clipMin');
  top.addEventListener('input', () => setClip(clipMinY, Number(top.value)));
  bottom.addEventListener('input', () => setClip(Number(bottom.value), clipY));
  setClip(clipMinY, clipY);
}

function buildPresetButtons(): void {
  const box = el('presets');
  for (const preset of VIEW_PRESETS) {
    const b = document.createElement('button');
    b.textContent = preset;
    b.dataset.view = preset;
    b.addEventListener('click', () => applyView(preset));
    box.appendChild(b);
  }
  el('ortho').addEventListener('click', () => {
    ortho = !ortho;
    applyView(ortho ? 'top' : currentView);
  });
}

// ---------------------------------------------------------------- picking (voxel DDA)

function cellAt(x: number, y: number, z: number): number {
  const box = clipBox();
  if (box) {
    if (x < box.min![0] || y < box.min![1] || z < box.min![2]) return 0;
    if (x > box.max![0] || y > box.max![1] || z > box.max![2]) return 0;
  }
  const cells = chunks.get(chunkKey(x >> 4, y >> 4, z >> 4));
  return cells ? cells[(((y & 15) << 4) + (z & 15)) * 16 + (x & 15)] : 0;
}

function pick(clientX: number, clientY: number): { x: number; y: number; z: number; id: number } | null {
  const { w, h } = viewportSize();
  const ndc = new THREE.Vector2((clientX / w) * 2 - 1, -(clientY / h) * 2 + 1);
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, camera);
  const o = ray.ray.origin;
  const d = ray.ray.direction;
  let x = Math.floor(o.x);
  let y = Math.floor(o.y);
  let z = Math.floor(o.z);
  const step = [Math.sign(d.x), Math.sign(d.y), Math.sign(d.z)];
  const delta = [Math.abs(1 / d.x), Math.abs(1 / d.y), Math.abs(1 / d.z)];
  const next = (p: number, c: number, s: number, dir: number) => (dir === 0 ? Infinity : s > 0 ? (c + 1 - p) / dir : (c - p) / dir);
  const t = [next(o.x, x, step[0], d.x), next(o.y, y, step[1], d.y), next(o.z, z, step[2], d.z)];
  const bounds = status?.bounds;
  if (!bounds) return null;
  const limit = Math.hypot(bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y, bounds.max.z - bounds.min.z) * 4 + 2000;
  for (let i = 0; i < limit * 3; i++) {
    const id = cellAt(x, y, z);
    if (id !== 0) return { x, y, z, id };
    const axis = t[0] < t[1] ? (t[0] < t[2] ? 0 : 2) : t[1] < t[2] ? 1 : 2;
    if (t[axis] > limit) return null;
    if (axis === 0) x += step[0];
    else if (axis === 1) y += step[1];
    else z += step[2];
    t[axis] += delta[axis];
  }
  return null;
}

function setupPicking(): void {
  const tooltip = el('tooltip');
  const canvas = el<HTMLCanvasElement>('canvas');
  canvas.addEventListener('mousemove', (e) => {
    if (e.buttons !== 0) {
      tooltip.style.display = 'none';
      return;
    }
    const markerLabel = pickMarker(e.clientX, e.clientY);
    if (markerLabel) {
      tooltip.style.display = 'block';
      tooltip.style.left = `${e.clientX + 12}px`;
      tooltip.style.top = `${e.clientY + 12}px`;
      tooltip.textContent = markerLabel;
      return;
    }
    const hit = pick(e.clientX, e.clientY);
    if (!hit) {
      tooltip.style.display = 'none';
      return;
    }
    const entry = entries[hit.id];
    tooltip.style.display = 'block';
    tooltip.style.left = `${e.clientX + 12}px`;
    tooltip.style.top = `${e.clientY + 12}px`;
    tooltip.textContent = `(${hit.x}, ${hit.y}, ${hit.z}) ${entry?.key ?? '?'}`;
  });
  canvas.addEventListener('mouseleave', () => {
    tooltip.style.display = 'none';
  });
  let downAt: [number, number] | null = null;
  canvas.addEventListener('mousedown', (e) => {
    downAt = [e.clientX, e.clientY];
  });
  canvas.addEventListener('click', (e) => {
    if (downAt && Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return; // a drag, not a click
    const hit = pick(e.clientX, e.clientY);
    if (!hit) return;
    if (e.shiftKey) {
      selectAt(hit);
      return;
    }
    const text = `${hit.x}, ${hit.y}, ${hit.z}`;
    navigator.clipboard
      .writeText(text)
      .then(() => showMessage(`Copied: ${text}`, 1500))
      .catch(() => showMessage(text, 3000));
  });
}

// ---------------------------------------------------------------- highlight

let highlightPatterns: string[] = highlightParams;
let highlightKey = '';

function disposeGroup(group: THREE.Group): void {
  for (const child of [...group.children]) {
    group.remove(child);
    child.traverse((o) => {
      const obj = o as THREE.Mesh;
      obj.geometry?.dispose();
      const material = obj.material as THREE.Material | THREE.Material[] | undefined;
      for (const m of Array.isArray(material) ? material : material ? [material] : []) {
        (m as THREE.SpriteMaterial).map?.dispose();
        m.dispose();
      }
    });
  }
  needsRender = true;
}

/** Edges of unit boxes at the given cells, slightly inflated so they sit outside the block faces. */
function boxEdges(cells: number[], color: number, inflate = 0.03): THREE.LineSegments {
  const lo = -inflate;
  const hi = 1 + inflate;
  const corners = [
    [lo, lo, lo], [hi, lo, lo], [hi, lo, hi], [lo, lo, hi],
    [lo, hi, lo], [hi, hi, lo], [hi, hi, hi], [lo, hi, hi]
  ];
  const edges = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
  const positions = new Float32Array((cells.length / 3) * 24 * 3);
  let o = 0;
  for (let i = 0; i < cells.length; i += 3) {
    for (const [a, b] of edges) {
      for (const c of [corners[a], corners[b]]) {
        positions[o++] = cells[i] + c[0];
        positions[o++] = cells[i + 1] + c[1];
        positions[o++] = cells[i + 2] + c[2];
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }));
  lines.renderOrder = 20;
  return lines;
}

async function syncHighlight(force = false): Promise<void> {
  const key = `${revision}|${highlightPatterns.join('\n')}|${focusParam ?? ''}`;
  if (!force && key === highlightKey) return;
  highlightKey = key;
  disposeGroup(highlightGroup);
  const count = el('highlightCount');
  if (highlightPatterns.length === 0) {
    count.textContent = '';
    return;
  }
  const q = new URLSearchParams();
  if (projectParam) q.set('project', projectParam);
  for (const h of highlightPatterns) q.append('match', h);
  if (focusParam) q.set('focus', focusParam);
  let data: { positions: number[]; total: number };
  try {
    data = await getJson(`/api/highlight?${q.toString()}`);
  } catch (err) {
    count.textContent = err instanceof Error ? err.message : String(err);
    return;
  }
  const shown = data.positions.length / 3;
  count.textContent = data.total === shown ? `${data.total} found` : `${data.total} found, ${shown} shown`;
  if (shown === 0) return;
  highlightGroup.add(boxEdges(data.positions, 0xff2bd6));
  // Points stay visible when the boxes are too small to see from far away.
  const centers = new Float32Array(data.positions.length);
  for (let i = 0; i < data.positions.length; i++) centers[i] = data.positions[i] + 0.5;
  const pointsGeometry = new THREE.BufferGeometry();
  pointsGeometry.setAttribute('position', new THREE.BufferAttribute(centers, 3));
  const points = new THREE.Points(
    pointsGeometry,
    new THREE.PointsMaterial({ color: 0xff2bd6, size: 7, sizeAttenuation: false, depthTest: false, transparent: true })
  );
  points.renderOrder = 21;
  highlightGroup.add(points);
  needsRender = true;
}

function setupHighlight(): void {
  const input = el<HTMLInputElement>('highlight');
  input.value = highlightPatterns.join(', ');
  input.addEventListener('change', () => {
    highlightPatterns = input.value
      .split(/,(?![^[]*\])/)
      .map((h) => h.trim())
      .filter((h) => h !== '');
    void syncHighlight(true);
  });
}

// ---------------------------------------------------------------- grid, labels and compass

let gridOn = gridParam;
let guidesKey = '';
const guideLabels: THREE.Group[] = [];

/**
 * Shows the x and z labels on the box edges nearest the camera (so they are not drawn over the
 * build) and the y labels on the two vertical edges at the left and right of the silhouette.
 */
function updateGuideLabels(): void {
  if (guideLabels.length === 0) return;
  const bounds = visibleBounds();
  if (!bounds) return;
  const cx = (bounds.min.x + bounds.max.x + 1) / 2;
  const cz = (bounds.min.z + bounds.max.z + 1) / 2;
  const p = camera.position;
  // Ties (top view) go to the south and east edges: the bottom and right of the screen.
  const nearZ = p.z >= cz - 1e-6 ? 'x@hi' : 'x@lo';
  const nearX = p.x >= cx - 1e-6 ? 'z@hi' : 'z@lo';
  // The vertical edges at the far left and right of the screen.
  const screenX: [string, number][] = [];
  for (const [x, z] of [[bounds.min.x, bounds.min.z], [bounds.min.x, bounds.max.z + 1], [bounds.max.x + 1, bounds.min.z], [bounds.max.x + 1, bounds.max.z + 1]]) {
    screenX.push([`y@${x},${z}`, new THREE.Vector3(x, bounds.min.y, z).project(camera).x]);
  }
  screenX.sort((a, b) => a[1] - b[1]);
  // Looking straight down, every vertical edge is a single point: height labels would just pile up.
  const down = camera.getWorldDirection(new THREE.Vector3()).y < -0.95;
  const sides = down ? new Set<string>() : new Set([screenX[0][0], screenX[screenX.length - 1][0]]);
  // Non-attenuated sprites are sized in world units under an orthographic camera: scale them to the view.
  const k = camera instanceof THREE.OrthographicCamera ? (camera.top - camera.bottom) / (2 * Math.tan((25 * Math.PI) / 180)) : 1;
  for (const group of guideLabels) {
    const edge = group.userData.edge as string;
    group.visible = edge === nearZ || edge === nearX || sides.has(edge);
    for (const sprite of group.children) sprite.scale.set(LABEL_SIZE * k * (sprite.userData.aspect as number), LABEL_SIZE * k, 1);
  }
}

/** A step from 1, 2, 4, 8, 16... that puts at most `max` labels along `length` blocks. */
function niceStep(length: number, max = 10): number {
  let step = 1;
  while (length / step > max) step *= 2;
  return step;
}

/** Height of a coordinate label as a fraction of the viewport height (labels keep their size on screen). */
const LABEL_SIZE = 0.032;

function label(text: string, at: THREE.Vector3, color = '#ffffff'): THREE.Sprite {
  const canvas = document.createElement('canvas');
  const font = 'bold 40px system-ui, sans-serif';
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  ctx.font = font;
  const width = Math.ceil(ctx.measureText(text).width) + 20;
  canvas.width = width;
  canvas.height = 56;
  ctx.font = font;
  ctx.fillStyle = 'rgba(0,0,0,0.65)';
  ctx.fillRect(0, 0, width, 56);
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 10, 29);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.NoColorSpace;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, depthTest: false, transparent: true, sizeAttenuation: false })
  );
  sprite.userData.aspect = width / 56;
  sprite.scale.set(LABEL_SIZE * sprite.userData.aspect, LABEL_SIZE, 1);
  sprite.position.copy(at);
  sprite.renderOrder = 30;
  return sprite;
}

/** Bounding box, a ground grid and coordinate labels every few blocks along its edges. */
function buildGuides(): void {
  const bounds = visibleBounds();
  const key = gridOn && bounds ? JSON.stringify(bounds) : 'off';
  if (key === guidesKey) return;
  guidesKey = key;
  disposeGroup(guideGroup);
  if (!gridOn || !bounds) return;
  const lo = new THREE.Vector3(bounds.min.x, bounds.min.y, bounds.min.z);
  const hi = new THREE.Vector3(bounds.max.x + 1, bounds.max.y + 1, bounds.max.z + 1);
  const size = hi.clone().sub(lo);
  const step = niceStep(Math.max(size.x, size.z));

  const box = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(size.x, size.y, size.z)),
    new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.8, depthTest: false })
  );
  box.position.copy(lo.clone().add(hi).multiplyScalar(0.5));
  box.renderOrder = 25;
  guideGroup.add(box);

  // Ground grid lines on multiples of the step, at the bottom of the box.
  const grid: number[] = [];
  const y = lo.y + 0.02;
  for (let x = Math.ceil(lo.x / step) * step; x <= hi.x; x += step) grid.push(x, y, lo.z, x, y, hi.z);
  for (let z = Math.ceil(lo.z / step) * step; z <= hi.z; z += step) grid.push(lo.x, y, z, hi.x, y, z);
  const gridGeometry = new THREE.BufferGeometry();
  gridGeometry.setAttribute('position', new THREE.Float32BufferAttribute(grid, 3));
  const gridLines = new THREE.LineSegments(gridGeometry, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.25 }));
  guideGroup.add(gridLines);

  // Labels name block coordinates (the block starting at that line). Each axis gets labels on
  // several edges; updateGuideLabels shows only the ones in front of and beside the build.
  guideLabels.length = 0;
  const addLabels = (edge: string, items: THREE.Sprite[]) => {
    const group = new THREE.Group();
    group.userData.edge = edge;
    for (const item of items) group.add(item);
    guideGroup.add(group);
    guideLabels.push(group);
  };
  const xs: number[] = [];
  for (let x = Math.ceil(lo.x / step) * step; x < hi.x; x += step) xs.push(x);
  const zs: number[] = [];
  for (let z = Math.ceil(lo.z / step) * step; z < hi.z; z += step) zs.push(z);
  // Few height labels, and none at the bottom corner where the x and z labels already sit.
  // At least as far apart as the x/z labels, which are known not to overlap on screen.
  const yStep = Math.max(niceStep(size.y, 4), step);
  const ys: number[] = [];
  for (let yy = Math.floor(lo.y / yStep) * yStep + yStep; yy < hi.y; yy += yStep) ys.push(yy);
  const gap = Math.max(0.5, step * 0.25);
  for (const [edge, z] of [['x@lo', lo.z - gap], ['x@hi', hi.z + gap]] as const) {
    addLabels(edge, xs.map((x) => label(`x${x}`, new THREE.Vector3(x + 0.5, lo.y, z), '#ff9a9a')));
  }
  for (const [edge, x] of [['z@lo', lo.x - gap], ['z@hi', hi.x + gap]] as const) {
    addLabels(edge, zs.map((z) => label(`z${z}`, new THREE.Vector3(x, lo.y, z + 0.5), '#9ac0ff')));
  }
  for (const [cx, cz] of [[lo.x, lo.z], [lo.x, hi.z], [hi.x, lo.z], [hi.x, hi.z]]) {
    addLabels(`y@${cx},${cz}`, ys.map((y) => label(`y${y}`, new THREE.Vector3(cx, y + 0.5, cz), '#9aff9a')));
  }
  updateGuideLabels();
  needsRender = true;
}

/** Points the compass needle at north (-Z) as seen on screen. */
function updateCompass(): void {
  const compass = el('compass');
  compass.style.display = gridOn ? 'block' : 'none';
  if (!gridOn || !controls) return;
  const target = controls.target.clone();
  const a = target.clone().project(camera);
  const b = target.clone().add(new THREE.Vector3(0, 0, -1)).project(camera);
  const { w, h } = viewportSize();
  const dx = (b.x - a.x) * w;
  const dy = -(b.y - a.y) * h;
  if (Math.hypot(dx, dy) < 1e-6) return; // looking straight along north: keep the last angle
  const angle = Math.atan2(dx, -dy);
  (compass.firstElementChild as HTMLElement).style.transform = `rotate(${angle}rad)`;
}

function setGrid(on: boolean): void {
  gridOn = on;
  el<HTMLInputElement>('gridToggle').checked = on;
  buildGuides();
  needsRender = true;
}

// ---------------------------------------------------------------- selection

let selectionStart: Vec | null = null;

function showMessage(text: string, ms = 0): void {
  const box = el('message');
  box.style.display = 'block';
  box.textContent = text;
  if (ms > 0) {
    setTimeout(() => {
      if (box.textContent === text) box.style.display = 'none';
    }, ms);
  }
}

function clearSelection(): void {
  selectionStart = null;
  disposeGroup(selectionGroup);
}

function drawSelection(a: Vec, b: Vec): void {
  disposeGroup(selectionGroup);
  const lo = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) };
  const hi = { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) };
  const sx = hi.x - lo.x + 1;
  const sy = hi.y - lo.y + 1;
  const sz = hi.z - lo.z + 1;
  const box = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(sx + 0.06, sy + 0.06, sz + 0.06)),
    new THREE.LineBasicMaterial({ color: 0x3df2ff, depthTest: false, transparent: true })
  );
  box.position.set(lo.x + sx / 2, lo.y + sy / 2, lo.z + sz / 2);
  box.renderOrder = 22;
  selectionGroup.add(box);
  const fill = new THREE.Mesh(
    new THREE.BoxGeometry(sx + 0.04, sy + 0.04, sz + 0.04),
    new THREE.MeshBasicMaterial({ color: 0x3df2ff, transparent: true, opacity: 0.12, depthWrite: false })
  );
  fill.position.copy(box.position);
  selectionGroup.add(fill);
  needsRender = true;
}

function selectAt(hit: Vec): void {
  if (!selectionStart) {
    selectionStart = hit;
    drawSelection(hit, hit);
    showMessage(`Selection from (${hit.x}, ${hit.y}, ${hit.z}): shift+click the opposite corner`);
    return;
  }
  const a = selectionStart;
  selectionStart = null;
  drawSelection(a, hit);
  const from = { x: Math.min(a.x, hit.x), y: Math.min(a.y, hit.y), z: Math.min(a.z, hit.z) };
  const to = { x: Math.max(a.x, hit.x), y: Math.max(a.y, hit.y), z: Math.max(a.z, hit.z) };
  const size = [to.x - from.x + 1, to.y - from.y + 1, to.z - from.z + 1];
  const json = JSON.stringify({ from, to });
  const text = `${size.join(' x ')} (${size[0] * size[1] * size[2]} cells) ${json}`;
  navigator.clipboard
    .writeText(json)
    .then(() => showMessage(`Copied ${text}`))
    .catch(() => showMessage(text));
}

// ---------------------------------------------------------------- keyboard, screenshot, help

function saveScreenshot(): void {
  if (!renderer) return;
  needsRender = true;
  renderFrame();
  renderer.domElement.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${status?.project ?? 'build'}-${currentView}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, 'image/png');
}

function toggleHelp(open?: boolean): void {
  el('help').classList.toggle('open', open ?? !el('help').classList.contains('open'));
}

function setAo(on: boolean): void {
  aoOn = on;
  el<HTMLInputElement>('aoToggle').checked = on;
  remeshForClip();
}

const walkKeys: WalkKeys = { forward: false, back: false, left: false, right: false, up: false, down: false };
let walkFast = false;

function stopWalking(): void {
  for (const k of Object.keys(walkKeys) as (keyof WalkKeys)[]) walkKeys[k] = false;
  walkFast = false;
}

/** Moves the camera and the orbit target together while WASD/Q/E are held. */
function walkStep(dt: number): void {
  if (!controls || !Object.values(walkKeys).some(Boolean)) return;
  const dir = camera.getWorldDirection(new THREE.Vector3());
  const reach =
    camera instanceof THREE.OrthographicCamera
      ? (camera.top - camera.bottom) / camera.zoom
      : camera.position.distanceTo(controls.target);
  const [dx, dy, dz] = walkDelta(
    [dir.x, dir.y, dir.z],
    [camera.up.x, camera.up.y, camera.up.z],
    walkKeys,
    walkSpeed(reach, walkFast) * dt
  );
  if (dx === 0 && dy === 0 && dz === 0) return;
  const d = new THREE.Vector3(dx, dy, dz);
  camera.position.add(d);
  controls.target.add(d);
  controls.update();
  needsRender = true;
}

function setupControls(): void {
  el<HTMLInputElement>('gridToggle').checked = gridOn;
  el<HTMLInputElement>('gridToggle').addEventListener('change', (e) => setGrid((e.target as HTMLInputElement).checked));
  el<HTMLInputElement>('aoToggle').checked = aoOn;
  el<HTMLInputElement>('aoToggle').addEventListener('change', (e) => setAo((e.target as HTMLInputElement).checked));
  el('shot').addEventListener('click', saveScreenshot);
  el('helpButton').addEventListener('click', () => toggleHelp());
  el('help').addEventListener('click', () => toggleHelp(false));

  window.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement;
    if (target instanceof HTMLInputElement && (target.type === 'text' || target.type === 'number')) {
      if (e.key === 'Escape') target.blur();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Shift') walkFast = true;
    const walk = walkKeyOf(e.code);
    if (walk) {
      e.preventDefault();
      walkKeys[walk] = true;
      return;
    }
    const b = clipBounds;
    if (e.key >= '1' && e.key <= '9') {
      applyView(VIEW_PRESETS[Number(e.key) - 1]);
    } else if (e.key === 'f' || e.key === 'F') {
      applyView(currentView);
    } else if (e.key === 'o' || e.key === 'O') {
      el('ortho').click();
    } else if (e.key === 'g' || e.key === 'G') {
      setGrid(!gridOn);
    } else if (e.key === 'l' || e.key === 'L') {
      setAo(!aoOn);
    } else if (e.key === 'm' || e.key === 'M') {
      el<HTMLInputElement>('markersToggle').click();
    } else if (e.key === 'p' || e.key === 'P') {
      saveScreenshot();
    } else if (e.key === 'h' || e.key === 'H') {
      e.preventDefault();
      el<HTMLInputElement>('highlight').focus();
    } else if ((e.key === '[' || e.key === '{') && b) {
      if (e.shiftKey) setClip((clipMinY ?? b.min.y) - 1, clipY);
      else setClip(clipMinY, (clipY ?? b.max.y) - 1);
    } else if ((e.key === ']' || e.key === '}') && b) {
      if (e.shiftKey) setClip((clipMinY ?? b.min.y) + 1, clipY);
      else setClip(clipMinY, (clipY ?? b.max.y) + 1);
    } else if (e.key === '?') {
      toggleHelp();
    } else if (e.key === 'Escape') {
      clearSelection();
      toggleHelp(false);
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Shift') walkFast = false;
    const walk = walkKeyOf(e.code);
    if (walk) walkKeys[walk] = false;
  });
  // Key-ups are lost while the window is unfocused; stop instead of walking forever.
  window.addEventListener('blur', stopWalking);
  // Focusing a text box (H) stops walking too: its key-ups still arrive, but new key-downs are typing.
  window.addEventListener('focusin', (e) => {
    const t = e.target;
    if (t instanceof HTMLInputElement && (t.type === 'text' || t.type === 'number')) stopWalking();
  });
}

// ---------------------------------------------------------------- main

function stats(): void {
  let count = 0;
  for (const m of meshes.values()) count += Object.keys(m.meshes).length;
  window.__previewStats = {
    chunks: chunks.size,
    meshes: count,
    palette: paletteSize,
    textures: texturesOn,
    assets: status?.assets.state ?? 'unknown'
  };
}

async function main(): Promise<void> {
  if (!renderer) return;
  buildPresetButtons();
  setupMarkerToggle();
  setupHighlight();
  setupControls();
  setupPicking();
  startWorkers();
  window.addEventListener('resize', resize);
  let lastFrame = performance.now();
  const loop = (now: number) => {
    walkStep(Math.min(0.1, Math.max(0, (now - lastFrame) / 1000)));
    lastFrame = now;
    if (renderFrame()) stats();
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);

  try {
    await sync();
    applyView(initialView);
    buildGuides();
    resize();
    await meshesIdle();
    needsRender = true;
    // One frame after the meshes are in: wait for a rAF tick that rendered.
    await new Promise<void>((resolve) => {
      const check = () => {
        if (!needsRender) resolve();
        else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });
    stats();
    window.__previewReady = true;
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    return;
  }

  setInterval(() => {
    sync().catch((err) => {
      const box = el('message');
      box.style.display = 'block';
      box.textContent = err instanceof Error ? err.message : String(err);
    });
  }, 2000);
}

void main();
