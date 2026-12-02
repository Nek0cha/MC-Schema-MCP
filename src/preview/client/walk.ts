/**
 * Keyboard walking (WASD + Q/E) for the 3D viewer. Pure math, no three.js and
 * no DOM, so it is testable in Node. Minecraft axes: +X east, -Z north, +Y up.
 */
export type Vec3 = [number, number, number];

export interface WalkKeys {
  forward: boolean;
  back: boolean;
  left: boolean;
  right: boolean;
  up: boolean;
  down: boolean;
}

/** Blocks per second at distance 1 from the orbit target; scaled by the distance. */
export const WALK_SPEED_PER_DISTANCE = 0.6;
export const WALK_MIN_SPEED = 4;
export const WALK_FAST_MULTIPLIER = 3;

/** Maps `KeyboardEvent.code` to a walking direction. Uses codes so the keys stay put on non-QWERTY layouts. */
export function walkKeyOf(code: string): keyof WalkKeys | undefined {
  switch (code) {
    case 'KeyW':
      return 'forward';
    case 'KeyS':
      return 'back';
    case 'KeyA':
      return 'left';
    case 'KeyD':
      return 'right';
    case 'KeyE':
      return 'up';
    case 'KeyQ':
      return 'down';
    default:
      return undefined;
  }
}

export function walkSpeed(distanceToTarget: number, fast: boolean): number {
  const base = Math.max(WALK_MIN_SPEED, distanceToTarget * WALK_SPEED_PER_DISTANCE);
  return fast ? base * WALK_FAST_MULTIPLIER : base;
}

/**
 * Displacement for one frame. Forward is the view direction flattened onto the
 * ground, so W never digs into the ground; when looking straight down, the
 * camera's up vector (the top of the screen) is used instead. Q/E move along
 * world Y. Diagonals are normalized so they are not faster.
 */
export function walkDelta(viewDir: Vec3, cameraUp: Vec3, keys: WalkKeys, distance: number): Vec3 {
  let fx = viewDir[0];
  let fz = viewDir[2];
  if (Math.hypot(fx, fz) < 1e-6) {
    fx = cameraUp[0];
    fz = cameraUp[2];
  }
  const fl = Math.hypot(fx, fz);
  if (fl < 1e-6) return [0, 0, 0];
  fx /= fl;
  fz /= fl;
  // Right = forward x up(0,1,0) = (-fz, 0, fx).
  const rx = -fz;
  const rz = fx;

  const f = (keys.forward ? 1 : 0) - (keys.back ? 1 : 0);
  const r = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
  const u = (keys.up ? 1 : 0) - (keys.down ? 1 : 0);
  const len = Math.hypot(f, r, u);
  if (len === 0) return [0, 0, 0];
  const s = distance / len;
  return [(fx * f + rx * r) * s, u * s, (fz * f + rz * r) * s];
}
