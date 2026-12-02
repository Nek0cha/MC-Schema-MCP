/**
 * Camera poses for the fixed view presets. Pure math, no three.js, so it is
 * testable in Node. Minecraft axes: +X east, -Z north, +Y up.
 */
export type ViewPreset = 'top' | 'iso_ne' | 'iso_nw' | 'iso_se' | 'iso_sw' | 'north' | 'south' | 'east' | 'west';

export const VIEW_PRESETS: readonly ViewPreset[] = ['top', 'iso_ne', 'iso_nw', 'iso_se', 'iso_sw', 'north', 'south', 'east', 'west'];

export interface CameraPose {
  position: [number, number, number];
  target: [number, number, number];
  up: [number, number, number];
}

export interface Bounds {
  min: { x: number; y: number; z: number };
  max: { x: number; y: number; z: number };
}

const ISO_ELEVATION_DEG = 35;

/** Unit vector from the target toward the camera. */
function directionOf(preset: ViewPreset): [number, number, number] {
  const e = (ISO_ELEVATION_DEG * Math.PI) / 180;
  const h = Math.cos(e) / Math.SQRT2;
  const v = Math.sin(e);
  switch (preset) {
    case 'top':
      return [0, 1, 0];
    case 'iso_ne':
      return [h, v, -h];
    case 'iso_nw':
      return [-h, v, -h];
    case 'iso_se':
      return [h, v, h];
    case 'iso_sw':
      return [-h, v, h];
    case 'north':
      return [0, 0, -1];
    case 'south':
      return [0, 0, 1];
    case 'east':
      return [1, 0, 0];
    case 'west':
      return [-1, 0, 0];
  }
}

/** Extra room around the build so it does not touch the image edges. */
const FRAME_MARGIN = 1.05;

type V3 = [number, number, number];
const dot3 = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm3 = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return [a[0] / l, a[1] / l, a[2] / l];
};

/**
 * Places the camera so the whole block box (max is inclusive, so the box ends
 * at max + 1) fits a perspective view with vertical field of view `fovDeg`.
 * The distance is the smallest one at which all 8 corners of the box are in
 * the frame (plus a small margin), so the build fills the image.
 * The top view uses -Z as the screen-up direction so north is at the top.
 */
export function presetPose(preset: ViewPreset, bounds: Bounds, fovDeg: number, aspect: number): CameraPose {
  const lo = [bounds.min.x, bounds.min.y, bounds.min.z];
  const hi = [bounds.max.x + 1, bounds.max.y + 1, bounds.max.z + 1];
  const target: V3 = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  const tanV = Math.tan((fovDeg * Math.PI) / 360);
  const tanH = tanV * aspect;
  const d = directionOf(preset);
  const up: V3 = preset === 'top' ? [0, 0, -1] : [0, 1, 0];
  const forward: V3 = [-d[0], -d[1], -d[2]];
  const right = norm3(cross3(forward, up));
  const camUp = cross3(right, forward);

  let distance = 0;
  for (const x of [lo[0], hi[0]]) {
    for (const y of [lo[1], hi[1]]) {
      for (const z of [lo[2], hi[2]]) {
        const c: V3 = [x - target[0], y - target[1], z - target[2]];
        // The camera sits at target + d * distance; this corner is (distance - c.d) in front of it.
        const toward = dot3(c, d);
        const need = Math.max(Math.abs(dot3(c, right)) / tanH, Math.abs(dot3(c, camUp)) / tanV) + toward;
        distance = Math.max(distance, need);
      }
    }
  }
  distance = Math.max(distance * FRAME_MARGIN, 1);
  return {
    position: [target[0] + d[0] * distance, target[1] + d[1] * distance, target[2] + d[2] * distance],
    target,
    up
  };
}
