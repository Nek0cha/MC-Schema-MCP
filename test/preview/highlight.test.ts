import { describe, expect, it } from 'vitest';
import { BuildProject } from '../../src/core/build-project.js';
import { findBlocks, parseHighlightPattern } from '../../src/preview/highlight.js';

describe('parseHighlightPattern', () => {
  it('accepts a plain id, a wildcard and required properties', () => {
    expect(parseHighlightPattern('stone')).toEqual({ id: 'stone' });
    expect(parseHighlightPattern(' *_lantern ')).toEqual({ id: '*_lantern' });
    expect(parseHighlightPattern('oak_stairs[half=top, facing=north]')).toEqual({
      id: 'oak_stairs',
      properties: { half: 'top', facing: 'north' }
    });
  });

  it('rejects empty and malformed patterns', () => {
    expect(() => parseHighlightPattern('  ')).toThrow();
    expect(() => parseHighlightPattern('[half=top]')).toThrow();
    expect(() => parseHighlightPattern('oak_stairs[half]')).toThrow();
  });
});

describe('findBlocks', () => {
  function sample(): BuildProject {
    const p = new BuildProject('demo');
    p.setBlock({ x: 0, y: 0, z: 0 }, { id: 'minecraft:stone' });
    p.setBlock({ x: 1, y: 2, z: 3 }, { id: 'minecraft:lantern', properties: { hanging: 'false' } });
    p.setBlock({ x: 9, y: 2, z: 3 }, { id: 'minecraft:soul_lantern', properties: { hanging: 'true' } });
    return p;
  }

  it('returns the positions of every matching block', () => {
    const r = findBlocks(sample(), [parseHighlightPattern('*lantern')]);
    expect(r.total).toBe(2);
    const triples = [];
    for (let i = 0; i < r.positions.length; i += 3) triples.push(r.positions.slice(i, i + 3).join(','));
    expect(triples.sort()).toEqual(['1,2,3', '9,2,3']);
  });

  it('filters by properties and by box', () => {
    expect(findBlocks(sample(), [parseHighlightPattern('*lantern[hanging=true]')]).positions).toEqual([9, 2, 3]);
    expect(findBlocks(sample(), [{ id: '*lantern' }], { min: [0, 0, 0], max: [5, 5, 5] }).positions).toEqual([1, 2, 3]);
  });

  it('counts matches beyond the limit without returning them', () => {
    const p = new BuildProject('many');
    for (let x = 0; x < 10; x++) p.setBlock({ x, y: 0, z: 0 }, { id: 'minecraft:stone' });
    const r = findBlocks(p, [{ id: 'stone' }], undefined, 4);
    expect(r.total).toBe(10);
    expect(r.positions.length).toBe(12);
  });
});
