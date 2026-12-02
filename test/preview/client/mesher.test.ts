import { describe, expect, it } from 'vitest';
import { AO_LEVELS, FACE_SHADE, meshChunk, type MeshInput } from '../../../src/preview/client/mesher.js';
import { bakeBlockState } from '../../../src/preview/models/bake.js';
import type { BakedModel } from '../../../src/preview/models/types.js';
import { fixtureSource } from '../models/fixture-source.js';

const src = fixtureSource();
const STONE = 1;
const GLASS = 2;
const SLAB = 3;
const WATER = 4;
const GRASS = 5;

function glassModel(): BakedModel {
  const stone = bakeBlockState({ id: 'minecraft:stone' }, src);
  return { ...stone, renderType: 'cutout', fullFaces: [], quads: stone.quads.map((q) => ({ ...q, texture: 'block/glass' })) };
}

const models: (BakedModel | null)[] = [
  null,
  bakeBlockState({ id: 'minecraft:stone' }, src),
  glassModel(),
  bakeBlockState({ id: 'minecraft:oak_slab', properties: { type: 'bottom' } }, src),
  bakeBlockState({ id: 'minecraft:water' }, src),
  bakeBlockState({ id: 'minecraft:grass_block' }, src)
];
const cullGroups = [null, null, 'minecraft:glass', null, 'minecraft:water', null];

const idx = (x: number, y: number, z: number) => (y * 16 + z) * 16 + x;

function input(cells: Uint16Array, extra: Partial<MeshInput> = {}): MeshInput {
  return {
    cx: 0,
    cy: 0,
    cz: 0,
    cells,
    neighbors: {},
    models,
    cullGroups,
    uvRect: (t) => (t === 'block/stone' ? [0, 0, 0.5, 0.5] : [0.5, 0.5, 1, 1]),
    tintColor: (t) => (t === 'grass' ? [0.5, 1, 0.25] : [1, 1, 1]),
    ...extra
  };
}

const quadCount = (b: { indices: Uint32Array }) => b.indices.length / 6;

describe('meshChunk', () => {
  it('culls the shared faces of two adjacent stone blocks', () => {
    const cells = new Uint16Array(4096);
    cells[idx(0, 0, 0)] = STONE;
    cells[idx(1, 0, 0)] = STONE;
    const out = meshChunk(input(cells));
    expect(quadCount(out.opaque)).toBe(10);
    expect(out.opaque.positions.length).toBe(10 * 4 * 3);
    expect(quadCount(out.cutout) + quadCount(out.translucent)).toBe(0);
  });

  it('culls faces between two glass blocks but not between glass and air or glass and stone', () => {
    const cells = new Uint16Array(4096);
    cells[idx(0, 0, 0)] = GLASS;
    cells[idx(1, 0, 0)] = GLASS;
    expect(quadCount(meshChunk(input(cells)).cutout)).toBe(10);
    cells[idx(2, 0, 0)] = STONE;
    // glass at x=1 loses its east face to the full stone; stone keeps its west face (glass is not opaque)
    const out = meshChunk(input(cells));
    expect(quadCount(out.cutout)).toBe(9);
    expect(quadCount(out.opaque)).toBe(6);
  });

  it('keeps the top face of a bottom slab under a stone block but drops the stone bottom', () => {
    const cells = new Uint16Array(4096);
    cells[idx(0, 0, 0)] = SLAB;
    cells[idx(0, 1, 0)] = STONE;
    const out = meshChunk(input(cells));
    // slab: 6 faces (its up face has no cullface); stone: 6 (the slab has no full up face to hide the stone's bottom)
    expect(quadCount(out.opaque)).toBe(12);
  });

  it('draws the cut face at clipY and nothing above it', () => {
    const cells = new Uint16Array(4096);
    for (let y = 0; y < 4; y++) cells[idx(0, y, 0)] = STONE;
    const out = meshChunk(input(cells, { clipY: 1 }));
    // two blocks (y=0,1) as one column: 4 sides x 2 + top + bottom
    expect(quadCount(out.opaque)).toBe(10);
    const ys = [];
    for (let i = 1; i < out.opaque.positions.length; i += 3) ys.push(out.opaque.positions[i]);
    expect(Math.max(...ys)).toBe(2);
  });

  it('uses neighbor chunks for culling and treats missing neighbors as air', () => {
    const cells = new Uint16Array(4096);
    cells[idx(15, 0, 0)] = STONE;
    expect(quadCount(meshChunk(input(cells)).opaque)).toBe(6);
    const east = new Uint16Array(4096);
    east[idx(0, 0, 0)] = STONE;
    expect(quadCount(meshChunk(input(cells, { neighbors: { east } })).opaque)).toBe(5);
  });

  it('places vertices in world coordinates', () => {
    const cells = new Uint16Array(4096);
    cells[idx(3, 2, 1)] = STONE;
    const out = meshChunk(input(cells, { cx: -1, cy: 1, cz: 2 }));
    const xs: number[] = [];
    const ys: number[] = [];
    const zs: number[] = [];
    for (let i = 0; i < out.opaque.positions.length; i += 3) {
      xs.push(out.opaque.positions[i]);
      ys.push(out.opaque.positions[i + 1]);
      zs.push(out.opaque.positions[i + 2]);
    }
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([-13, -12]);
    expect([Math.min(...ys), Math.max(...ys)]).toEqual([18, 19]);
    expect([Math.min(...zs), Math.max(...zs)]).toEqual([33, 34]);
  });

  it('maps quad uvs into the atlas rectangle', () => {
    const cells = new Uint16Array(4096);
    cells[idx(0, 0, 0)] = STONE;
    const out = meshChunk(input(cells));
    for (const v of out.opaque.uvs) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(0.5);
    }
  });

  it('applies face shade and tint to vertex colors', () => {
    expect(FACE_SHADE).toEqual({ up: 1, down: 0.5, north: 0.8, south: 0.8, east: 0.6, west: 0.6 });
    const cells = new Uint16Array(4096);
    cells[idx(0, 0, 0)] = GRASS;
    const out = meshChunk(input(cells));
    const colors = new Set<string>();
    for (let i = 0; i < out.opaque.colors.length; i += 3) {
      colors.add([...out.opaque.colors.slice(i, i + 3)].map((c) => Math.round(c * 100) / 100).join(','));
    }
    expect(colors).toContain('0.5,1,0.25'); // tinted top, shade 1.0
    expect(colors).toContain('0.5,0.5,0.5'); // bottom, untinted
    expect(colors).toContain('0.6,0.6,0.6'); // east/west
  });

  it('puts water in the translucent buffer and culls water against water', () => {
    const cells = new Uint16Array(4096);
    cells[idx(0, 0, 0)] = WATER;
    cells[idx(1, 0, 0)] = WATER;
    const out = meshChunk(input(cells));
    expect(quadCount(out.translucent)).toBe(10);
  });

  it('uses the fallback rect and color when a texture is not in the atlas', () => {
    const cells = new Uint16Array(4096);
    cells[idx(0, 0, 0)] = STONE;
    const out = meshChunk(
      input(cells, {
        uvRect: () => undefined,
        fallback: { rect: [0.9, 0.9, 1, 1], color: () => [0.2, 0.4, 0.6] }
      })
    );
    expect(Math.min(...out.opaque.uvs)).toBeGreaterThanOrEqual(0.9 - 1e-6); // Float32 rounding
    const ratios = new Set<string>();
    for (let i = 0; i < out.opaque.colors.length; i += 3) {
      ratios.add((out.opaque.colors[i + 2] / out.opaque.colors[i]).toFixed(2));
    }
    expect([...ratios]).toEqual(['3.00']);
  });

  /** Brightness of each vertex of the up-facing quad of the cell at (x, y, z), keyed "x,z" in block-local corners. */
  function topCorners(out: ReturnType<typeof meshChunk>, x: number, y: number, z: number): Record<string, number> {
    const b = out.opaque;
    const result: Record<string, number> = {};
    for (let q = 0; q < b.positions.length / 12; q++) {
      const vs = [0, 1, 2, 3].map((i) => q * 4 + i);
      if (!vs.every((v) => b.positions[v * 3 + 1] === y + 1)) continue;
      const xs = vs.map((v) => b.positions[v * 3]);
      const zs = vs.map((v) => b.positions[v * 3 + 2]);
      if (Math.min(...xs) !== x || Math.min(...zs) !== z) continue;
      for (const v of vs) result[`${b.positions[v * 3] - x},${b.positions[v * 3 + 2] - z}`] = Math.round(b.colors[v * 3] * 100) / 100;
    }
    return result;
  }

  it('darkens the vertices of a floor next to a wall (ambient occlusion)', () => {
    const cells = new Uint16Array(4096);
    for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) cells[idx(x, 0, z)] = STONE;
    cells[idx(2, 1, 1)] = STONE; // a block standing on the floor, east of the centre cell
    const corners = topCorners(meshChunk(input(cells)), 1, 0, 1);
    // the centre cell's east edge touches the block: one occluding side each -> level 2
    expect(corners['1,0']).toBe(AO_LEVELS[2]);
    expect(corners['1,1']).toBe(AO_LEVELS[2]);
    expect(corners['0,0']).toBe(1);
    expect(corners['0,1']).toBe(1);
  });

  it('uses the darkest level in an inside corner and can be turned off', () => {
    const cells = new Uint16Array(4096);
    for (let x = 0; x < 3; x++) for (let z = 0; z < 3; z++) cells[idx(x, 0, z)] = STONE;
    cells[idx(2, 1, 1)] = STONE;
    cells[idx(1, 1, 2)] = STONE;
    expect(topCorners(meshChunk(input(cells)), 1, 0, 1)['1,1']).toBe(AO_LEVELS[0]);
    expect(topCorners(meshChunk(input(cells, { ao: false })), 1, 0, 1)['1,1']).toBe(1);
  });

  it('flips the quad diagonal toward a dark corner so it does not smear', () => {
    const cells = new Uint16Array(4096);
    cells[idx(1, 0, 1)] = STONE;
    cells[idx(2, 1, 2)] = STONE; // only the south-east corner is occluded
    const out = meshChunk(input(cells));
    const corners = topCorners(out, 1, 0, 1);
    expect(corners['1,1']).toBe(AO_LEVELS[2]);
    // find the up quad and check its triangles do not share the dark vertex's diagonal
    const b = out.opaque;
    for (let q = 0; q < b.indices.length / 6; q++) {
      const tri = [...b.indices.slice(q * 6, q * 6 + 6)];
      const ys = tri.map((v) => b.positions[v * 3 + 1]);
      if (!ys.every((v) => v === 1)) continue;
      const dark = tri.find((v) => b.positions[v * 3] === 2 && b.positions[v * 3 + 2] === 2)!;
      // the dark vertex appears in exactly one triangle: the split runs along the other diagonal
      const count = tri.filter((v) => v === dark).length;
      expect(count).toBe(1);
    }
  });

  it('samples diagonal neighbour chunks for occlusion across chunk edges', () => {
    const cells = new Uint16Array(4096);
    cells[idx(15, 15, 15)] = STONE;
    const corner = new Uint16Array(4096);
    corner[idx(0, 0, 0)] = STONE; // at chunk offset (+1, +1, +1)
    const lonely = topCorners(meshChunk(input(cells)), 15, 15, 15)['1,1'];
    const shaded = topCorners(meshChunk(input(cells, { around: { '1,1,1': corner } })), 15, 15, 15)['1,1'];
    expect(lonely).toBe(1);
    expect(shaded).toBe(AO_LEVELS[2]);
  });

  it('draws only the cells inside the clip box, with cut faces on its sides', () => {
    const cells = new Uint16Array(4096);
    for (let x = 0; x < 4; x++) for (let y = 0; y < 4; y++) cells[idx(x, y, 0)] = STONE;
    const out = meshChunk(input(cells, { clip: { min: [1, 1, -100], max: [2, 2, 100] } }));
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < out.opaque.positions.length; i += 3) {
      xs.push(out.opaque.positions[i]);
      ys.push(out.opaque.positions[i + 1]);
    }
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([1, 3]);
    expect([Math.min(...ys), Math.max(...ys)]).toEqual([1, 3]);
    // a 2x2x1 slab of stone: 2x2 front + 2x2 back + 4 cut edges of 2 quads each
    expect(quadCount(out.opaque)).toBe(16);
  });
});
