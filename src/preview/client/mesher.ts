/**
 * Builds vertex buffers for one 16^3 chunk. Pure and DOM-free: it runs in a
 * Web Worker in the browser and under vitest in Node. Only type imports are
 * allowed here (module workers can't rely on import maps).
 */
import type { BakedModel, Face, RenderType, Tint } from '../models/types.js';

export type RGB = [number, number, number];
export type Rect = [number, number, number, number];

export interface MeshInput {
  cx: number;
  cy: number;
  cz: number;
  /** 4096 display-palette ids, index (y * 16 + z) * 16 + x; 0 is empty. */
  cells: Uint16Array;
  /** Adjacent chunks; a missing one counts as air. */
  neighbors: Partial<Record<Face, Uint16Array>>;
  /**
   * Chunks around this one keyed "dx,dy,dz" (each -1..1), including the edge and
   * corner neighbours that ambient occlusion samples. Entries here win over `neighbors`.
   */
  around?: Record<string, Uint16Array>;
  /** Display-palette id → baked model (index 0 is null). */
  models: (BakedModel | null)[];
  /** Display-palette id → group name; touching cells of the same non-null group hide their shared faces (glass, water). */
  cullGroups?: (string | null)[];
  /** Cells with world y above this are not drawn. */
  clipY?: number;
  /** Only cells inside this world box (inclusive) are drawn; cells outside count as air, so cut faces show. */
  clip?: ClipBox;
  /** Darken vertices next to solid blocks (smooth ambient occlusion). Default true. */
  ao?: boolean;
  /** Atlas rectangle [u0, v0, u1, v1] of a texture, or undefined when the atlas lacks it. */
  uvRect: (texture: string) => Rect | undefined;
  tintColor: (tint: Tint) => RGB;
  /** Used for quads whose texture is not in the atlas: a plain atlas area and a per-id color. */
  fallback?: { rect: Rect; color: (id: number) => RGB };
}

export interface ClipBox {
  min?: [number, number, number];
  max?: [number, number, number];
}

export interface MeshBuffers {
  positions: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
}

export type MeshOutput = Record<RenderType, MeshBuffers>;

export const FACE_SHADE: Record<Face, number> = { up: 1, down: 0.5, north: 0.8, south: 0.8, east: 0.6, west: 0.6 };

/** Vertex brightness by the number of open cells around it (0 = deep corner, 3 = open). */
export const AO_LEVELS = [0.5, 0.68, 0.84, 1];

const FACE_AXIS: Record<Face, [axis: number, positive: boolean]> = {
  east: [0, true],
  west: [0, false],
  up: [1, true],
  down: [1, false],
  south: [2, true],
  north: [2, false]
};

const OPPOSITE: Record<Face, Face> = { north: 'south', south: 'north', east: 'west', west: 'east', up: 'down', down: 'up' };
const OFFSET: Record<Face, [number, number, number]> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  west: [-1, 0, 0],
  east: [1, 0, 0],
  up: [0, 1, 0],
  down: [0, -1, 0]
};

class Builder {
  positions: number[] = [];
  uvs: number[] = [];
  colors: number[] = [];
  indices: number[] = [];

  finish(): MeshBuffers {
    return {
      positions: new Float32Array(this.positions),
      uvs: new Float32Array(this.uvs),
      colors: new Float32Array(this.colors),
      indices: new Uint32Array(this.indices)
    };
  }
}

const cellIndex = (x: number, y: number, z: number) => (y * 16 + z) * 16 + x;

export function meshChunk(input: MeshInput): MeshOutput {
  const { cells, neighbors, around, models, cullGroups, uvRect, tintColor, fallback } = input;
  const ox = input.cx * 16;
  const oy = input.cy * 16;
  const oz = input.cz * 16;
  const builders: Record<RenderType, Builder> = { opaque: new Builder(), cutout: new Builder(), translucent: new Builder() };
  const useAo = input.ao !== false;

  const lo = input.clip?.min ?? [-Infinity, -Infinity, -Infinity];
  const hi = input.clip?.max ?? [Infinity, Infinity, Infinity];
  const maxY = Math.min(hi[1], input.clipY ?? Infinity);
  /** Whether the cell at chunk-local (x, y, z) is drawn at all. */
  const inside = (x: number, y: number, z: number) => {
    const gx = ox + x;
    const gy = oy + y;
    const gz = oz + z;
    return gx >= lo[0] && gx <= hi[0] && gy >= lo[1] && gy <= maxY && gz >= lo[2] && gz <= hi[2];
  };

  // The 27 chunks around and including this one, indexed (dx + 1) * 9 + (dy + 1) * 3 + (dz + 1).
  const block27: (Uint16Array | undefined)[] = new Array(27);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        block27[(dx + 1) * 9 + (dy + 1) * 3 + (dz + 1)] = around?.[`${dx},${dy},${dz}`];
      }
    }
  }
  block27[13] = cells;
  for (const face of Object.keys(OFFSET) as Face[]) {
    const [dx, dy, dz] = OFFSET[face];
    const i = (dx + 1) * 9 + (dy + 1) * 3 + (dz + 1);
    block27[i] ??= neighbors[face];
  }
  const unclipped = input.clip === undefined && input.clipY === undefined;

  /** Display id at chunk-local coordinates, which may lie in any of the 26 surrounding chunks. */
  function idAt(x: number, y: number, z: number): number {
    if (!unclipped && !inside(x, y, z)) return 0;
    const dx = x < 0 ? -1 : x > 15 ? 1 : 0;
    const dy = y < 0 ? -1 : y > 15 ? 1 : 0;
    const dz = z < 0 ? -1 : z > 15 ? 1 : 0;
    const chunk = block27[(dx + 1) * 9 + (dy + 1) * 3 + (dz + 1)];
    if (!chunk) return 0;
    return chunk[((y - dy * 16) * 16 + (z - dz * 16)) * 16 + (x - dx * 16)];
  }

  // Solid = a full opaque cube: the only blocks that cast ambient occlusion. 0 = unknown, 1 = no, 2 = yes.
  const solidCache = new Uint8Array(models.length);
  function solid(id: number): boolean {
    if (id === 0) return false;
    let s = solidCache[id];
    if (s === 0) {
      const m = models[id];
      s = m && m.renderType === 'opaque' && m.fullFaces.length === 6 ? 2 : 1;
      solidCache[id] = s;
    }
    return s === 2;
  }

  const aoOut = [0, 0, 0, 0];
  const cell = [0, 0, 0];
  /** Solid block at base + d1 * s1 + d2 * s2 (axes t1, t2). */
  function solidAt(t1: number, s1: number, t2: number, s2: number): number {
    const x = cell[0] + (t1 === 0 ? s1 : 0) + (t2 === 0 ? s2 : 0);
    const y = cell[1] + (t1 === 1 ? s1 : 0) + (t2 === 1 ? s2 : 0);
    const z = cell[2] + (t1 === 2 ? s1 : 0) + (t2 === 2 ? s2 : 0);
    return solid(idAt(x, y, z)) ? 1 : 0;
  }
  /**
   * Per-vertex AO levels (0..3) for a quad flush with the block face `face`, written to aoOut;
   * false when the quad is not flush with that face.
   */
  function aoLevels(x: number, y: number, z: number, face: Face, positions: [number, number, number][]): boolean {
    const [axis, positive] = FACE_AXIS[face];
    const plane = positive ? 1 : 0;
    for (let i = 0; i < 4; i++) if (positions[i][axis] !== plane) return false;
    cell[0] = x;
    cell[1] = y;
    cell[2] = z;
    cell[axis] += positive ? 1 : -1;
    const t1 = axis === 0 ? 1 : 0;
    const t2 = axis === 2 ? 1 : 2;
    for (let i = 0; i < 4; i++) {
      const p = positions[i];
      const s1 = p[t1] >= 0.5 ? 1 : -1;
      const s2 = p[t2] >= 0.5 ? 1 : -1;
      const side1 = solidAt(t1, s1, t2, 0);
      const side2 = solidAt(t1, 0, t2, s2);
      const corner = solidAt(t1, s1, t2, s2);
      aoOut[i] = side1 && side2 ? 0 : 3 - (side1 + side2 + corner);
    }
    return true;
  }

  for (let y = 0; y < 16; y++) {
    if (oy + y > maxY) break;
    if (oy + y < lo[1]) continue;
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        if (!inside(x, y, z)) continue;
        const id = cells[cellIndex(x, y, z)];
        if (id === 0) continue;
        const model = models[id];
        if (!model || model.quads.length === 0) continue;
        const group = cullGroups?.[id] ?? null;
        const builder = builders[model.renderType];
        for (const quad of model.quads) {
          if (quad.cullface) {
            const [dx, dy, dz] = OFFSET[quad.cullface];
            const nid = idAt(x + dx, y + dy, z + dz);
            if (nid !== 0) {
              const nm = models[nid];
              if (nm && nm.fullFaces.includes(OPPOSITE[quad.cullface])) continue;
              if (group !== null && cullGroups?.[nid] === group) continue;
            }
          }
          let rect = uvRect(quad.texture);
          let base: RGB = tintColor(quad.tint);
          if (!rect && fallback) {
            rect = fallback.rect;
            const c = fallback.color(id);
            base = [base[0] * c[0], base[1] * c[1], base[2] * c[2]];
          }
          const [u0, v0, u1, v1] = rect ?? [0, 0, 0, 0];
          const shade = quad.shadeFace ? FACE_SHADE[quad.shadeFace] : 1;
          const aoFace = quad.cullface ?? quad.shadeFace;
          const ao = useAo && aoFace !== null && aoFace !== undefined && aoLevels(x, y, z, aoFace, quad.positions) ? aoOut : null;
          const start = builder.positions.length / 3;
          for (let i = 0; i < 4; i++) {
            const p = quad.positions[i];
            builder.positions.push(ox + x + p[0], oy + y + p[1], oz + z + p[2]);
            const uv = quad.uvs[i];
            builder.uvs.push(u0 + uv[0] * (u1 - u0), v0 + uv[1] * (v1 - v0));
            const light = shade * (ao ? AO_LEVELS[ao[i]] : 1);
            builder.colors.push(base[0] * light, base[1] * light, base[2] * light);
          }
          // Split along the diagonal that keeps a dark corner from smearing across the quad.
          if (ao && ao[0] + ao[2] < ao[1] + ao[3]) {
            builder.indices.push(start + 1, start + 2, start + 3, start + 1, start + 3, start);
          } else {
            builder.indices.push(start, start + 1, start + 2, start, start + 2, start + 3);
          }
        }
      }
    }
  }

  return { opaque: builders.opaque.finish(), cutout: builders.cutout.finish(), translucent: builders.translucent.finish() };
}
