import type { BuildProject } from '../core/build-project.js';
import { matchesAny, type BlockMatcher } from '../core/block-match.js';

/** Most positions one highlight request returns; the rest are only counted. */
export const MAX_HIGHLIGHTS = 20_000;

/**
 * Parses a highlight pattern: a block id where `*` is a wildcard and "minecraft:" is
 * optional, optionally followed by required properties, e.g. "*_lantern" or
 * "oak_stairs[half=top,facing=north]".
 */
export function parseHighlightPattern(raw: string): BlockMatcher {
  const text = raw.trim();
  const open = text.indexOf('[');
  if (open === -1 || !text.endsWith(']')) {
    if (text === '') throw new Error('Highlight pattern is empty.');
    return { id: text };
  }
  const id = text.slice(0, open).trim();
  if (id === '') throw new Error(`Highlight pattern "${raw}" has no block id.`);
  const properties: Record<string, string> = {};
  for (const pair of text.slice(open + 1, -1).split(',')) {
    if (pair.trim() === '') continue;
    const eq = pair.indexOf('=');
    if (eq === -1) throw new Error(`Highlight pattern "${raw}": expected key=value, got "${pair}".`);
    properties[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return { id, properties };
}

export interface HighlightResult {
  /** Flat [x, y, z, x, y, z, ...] of up to `limit` matching blocks. */
  positions: number[];
  /** All matching blocks, including those beyond the limit. */
  total: number;
}

/** Finds the blocks matching any of the patterns, optionally only inside a box (inclusive). */
export function findBlocks(
  project: BuildProject,
  matchers: BlockMatcher[],
  box?: { min: [number, number, number]; max: [number, number, number] },
  limit = MAX_HIGHLIGHTS
): HighlightResult {
  const positions: number[] = [];
  let total = 0;
  if (matchers.length === 0) return { positions, total };
  project.forEachBlock((pos, block) => {
    if (box) {
      if (pos.x < box.min[0] || pos.x > box.max[0]) return;
      if (pos.y < box.min[1] || pos.y > box.max[1]) return;
      if (pos.z < box.min[2] || pos.z > box.max[2]) return;
    }
    if (!matchesAny(block, matchers)) return;
    total++;
    if (positions.length < limit * 3) positions.push(pos.x, pos.y, pos.z);
  });
  return { positions, total };
}
