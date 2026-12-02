import { describe, expect, it } from 'vitest';
import { walkDelta, walkKeyOf, walkSpeed, WALK_FAST_MULTIPLIER, WALK_MIN_SPEED, type Vec3, type WalkKeys } from '../../../src/preview/client/walk.js';

const none: WalkKeys = { forward: false, back: false, left: false, right: false, up: false, down: false };
const keys = (k: Partial<WalkKeys>): WalkKeys => ({ ...none, ...k });
const close = (a: Vec3, b: Vec3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 6));

// Looking north (-Z) and slightly down.
const northDown: Vec3 = [0, -0.5, -Math.sqrt(0.75)];
const yUp: Vec3 = [0, 1, 0];

describe('walkKeyOf', () => {
  it('maps WASD and Q/E by physical key', () => {
    expect(walkKeyOf('KeyW')).toBe('forward');
    expect(walkKeyOf('KeyA')).toBe('left');
    expect(walkKeyOf('KeyS')).toBe('back');
    expect(walkKeyOf('KeyD')).toBe('right');
    expect(walkKeyOf('KeyE')).toBe('up');
    expect(walkKeyOf('KeyQ')).toBe('down');
    expect(walkKeyOf('KeyF')).toBeUndefined();
  });
});

describe('walkDelta', () => {
  it('moves forward on the ground plane even when looking down', () => {
    close(walkDelta(northDown, yUp, keys({ forward: true }), 2), [0, 0, -2]);
    close(walkDelta(northDown, yUp, keys({ back: true }), 2), [0, 0, 2]);
  });

  it('strafes right and left relative to the view', () => {
    // Facing north, right is east (+X).
    close(walkDelta(northDown, yUp, keys({ right: true }), 1), [1, 0, 0]);
    close(walkDelta(northDown, yUp, keys({ left: true }), 1), [-1, 0, 0]);
    // Facing east, right is south (+Z).
    close(walkDelta([1, 0, 0], yUp, keys({ right: true }), 1), [0, 0, 1]);
  });

  it('moves along world Y with Q/E', () => {
    close(walkDelta(northDown, yUp, keys({ up: true }), 3), [0, 3, 0]);
    close(walkDelta(northDown, yUp, keys({ down: true }), 3), [0, -3, 0]);
  });

  it('uses the screen top as forward when looking straight down', () => {
    // Top view with north at the top of the screen.
    close(walkDelta([0, -1, 0], [0, 0, -1], keys({ forward: true }), 1), [0, 0, -1]);
    close(walkDelta([0, -1, 0], [0, 0, -1], keys({ right: true }), 1), [1, 0, 0]);
  });

  it('does not go faster diagonally', () => {
    const d = walkDelta(northDown, yUp, keys({ forward: true, right: true }), 1);
    expect(Math.hypot(...d)).toBeCloseTo(1, 6);
  });

  it('cancels opposite keys and returns zero with nothing held', () => {
    close(walkDelta(northDown, yUp, keys({ forward: true, back: true }), 1), [0, 0, 0]);
    close(walkDelta(northDown, yUp, none, 1), [0, 0, 0]);
  });
});

describe('walkSpeed', () => {
  it('scales with distance, has a floor, and Shift multiplies it', () => {
    expect(walkSpeed(0, false)).toBe(WALK_MIN_SPEED);
    expect(walkSpeed(100, false)).toBeGreaterThan(walkSpeed(50, false));
    expect(walkSpeed(100, true)).toBeCloseTo(walkSpeed(100, false) * WALK_FAST_MULTIPLIER);
  });
});
