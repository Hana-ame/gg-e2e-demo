export type Dimension = {
  id: string;
  name: string;
  color: string;
  /** auto = legacy offline scanner axis; manual = user/topic owned. */
  owner?: 'auto' | 'manual';
  /** Selected topic for a zero-centered ELO axis (e.g. "livestream 直播"). */
  topic?: string;
};

export type EloStance = 'support' | 'oppose' | 'neutral';

/** Standard Elo K-factor; ratings are centered on 0 (orthogonal / neutral anchor). */
export const ELO_K = 32;
export const ELO_CENTER = 0;

/** Expected score of `rating` against `opponent` (default neutral anchor 0). */
export function eloExpectedScore(rating: number, opponent = ELO_CENTER): number {
  const safeRating = Number.isFinite(rating) ? rating : 0;
  return 1 / (1 + 10 ** ((opponent - safeRating) / 400));
}

/**
 * One topic-axis Elo update against the neutral center (0):
 * - support (关注): win against neutral -> positive shift
 * - oppose (反向关注): loss against neutral -> negative shift
 * - neutral (完全正交): reset to 0 (center)
 */
export function applyCenteredElo(
  current: number,
  stance: EloStance,
  weight = 1,
): number {
  if (stance === 'neutral') return ELO_CENTER;
  const safe = Number.isFinite(current) ? current : ELO_CENTER;
  const score = stance === 'support' ? 1 : 0;
  const games = Math.max(1, Math.min(20, Math.trunc(Number.isFinite(weight) ? weight : 1)));
  let rating = safe;
  for (let i = 0; i < games; i += 1) {
    const expected = eloExpectedScore(rating, ELO_CENTER);
    rating += ELO_K * (score - expected);
  }
  return Math.round(rating * 100) / 100;
}

/**
 * A knowledge card is only a lightweight pointer: title + path + short summary.
 * The full Markdown body stays on disk and is opened by following `path`.
 */
export type TextItem = {
  id: string;
  title: string;
  path: string;
  summary: string;
  sourceHash: string;
  createdAt: number;
  updatedAt: number;
  values: Record<string, number>;
  /** Read-only relation metadata populated by the server from card_links / card_tags. */
  inLinks?: number;
  outLinks?: number;
  primaryTag?: string;
};

/**
 * Agents are not canvas nodes. Each one is only a compact access anchor
 * (a small orb/pin) stored in the coordinate space of its mapped dimension pair.
 */
export type AgentAnchor = {
  id: string;
  name: string;
  a: number;
  b: number;
  dimX: string;
  dimY: string;
};

export type ViewDims = {
  dimX: string;
  dimY: string;
};

export type CanvasState = {
  dimensions: Dimension[];
  texts: TextItem[];
  agents: AgentAnchor[];
  /** The ONE pair of coordinates currently mapped onto the 2D projection. */
  view: ViewDims;
};

export type Selection =
  | { kind: 'text'; id: string }
  | { kind: 'agent'; id: string }
  | null;

export type Vec3 = {
  x: number;
  y: number;
  z: number;
};

export type Quat = {
  w: number;
  x: number;
  y: number;
  z: number;
};

/**
 * Camera state for the dynamic Riemann-sphere stereographic projection.
 * Dragging rotates the sphere quaternion `q`; zooming changes focal scale `zoom`.
 */
export type Camera = {
  q: Quat;
  zoom: number;
};

export type ViewportMetrics = {
  width: number;
  height: number;
  cx: number;
  cy: number;
  baseScale: number;
};

export type ScreenProjection = {
  sphere: Vec3;
  rotated: Vec3;
  x: number;
  y: number;
  visible: boolean;
};

export type PairProjection = ScreenProjection & {
  magnitude: number;
  atInfinity: boolean;
};

/**
 * Value-space scale mapped to the unit sphere's equator. Topic ELO ratings are
 * centered on 0, so ±200 Elo lands on the equator at the initial view.
 */
export const SPHERE_SCALE = 200;
export const BASE_FOCAL_SCALE = 400;
export const INITIAL_ZOOM = 0.55;
export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 512;
export const MAX_COORDINATE = 100000;
export const BACK_POLE_CLIP_Z = 0.985;

export const IDENTITY_QUAT: Quat = { w: 1, x: 0, y: 0, z: 0 };

export const DIMENSION_COLORS = [
  '#9db3ac',
  '#b3a78f',
  '#9c9aad',
  '#9ba99d',
  '#b09a9a',
  '#899ca4',
  '#a5ad96',
  '#a996a6',
  '#94a3b8',
  '#a8a29e',
];

/** Unlimited axes: reuse the low-saturation palette first, then golden-angle hues. */
export function dimensionColorAt(index: number): string {
  if (index >= 0 && index < DIMENSION_COLORS.length) return DIMENSION_COLORS[index];
  const safeIndex = Math.max(0, Math.floor(index));
  const hue = Math.round((safeIndex * 137.508 + 30) % 360);
  return `hsl(${hue} 18% 64%)`;
}

const TEXT_MARKER_COLORS = [
  '#c4d0ca',
  '#cbbfa6',
  '#b9b4c8',
  '#b7c4b5',
  '#c8b1b1',
  '#aabcc4',
  '#c0c6ad',
  '#c0b0c0',
  '#b6c0cd',
  '#c4beba',
];

export function nextId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

export function roundValue(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export const CARD_SUMMARY_MAX_LENGTH = 120;

export function clampSummary(value: string): string {
  return value.slice(0, CARD_SUMMARY_MAX_LENGTH);
}

export function getValue(text: TextItem, dimId: string): number {
  const value = text.values[dimId];
  return Number.isFinite(value) ? value : 0;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function clampZoom(zoom: number): number {
  return clamp(Number.isFinite(zoom) ? zoom : 1, MIN_ZOOM, MAX_ZOOM);
}

export function formatValue(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '0';
  const rounded = roundValue(value);
  const abs = Math.abs(rounded);
  if (abs >= 10000) {
    return rounded
      .toExponential(2)
      .replace('e+', 'e')
      .replace(/\.?0+e/, 'e');
  }
  if (abs >= 100) return rounded.toFixed(0);
  if (abs >= 1) return String(Number(rounded.toFixed(2)));
  return String(Number(rounded.toFixed(3)));
}

/* ---------- 3D vector & quaternion math ---------- */

export function dotVec3(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function normalizeQuat(q: Quat): Quat {
  const len = Math.hypot(q.w, q.x, q.y, q.z);
  if (!Number.isFinite(len) || len < 1e-12) return { ...IDENTITY_QUAT };
  return { w: q.w / len, x: q.x / len, y: q.y / len, z: q.z / len };
}

export function mulQuat(a: Quat, b: Quat): Quat {
  return {
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  };
}

export function conjugateQuat(q: Quat): Quat {
  return { w: q.w, x: -q.x, y: -q.y, z: -q.z };
}

export function quatFromAxisAngle(axis: Vec3, angleRad: number): Quat {
  const len = Math.hypot(axis.x, axis.y, axis.z);
  if (len < 1e-12 || Math.abs(angleRad) < 1e-12) return { ...IDENTITY_QUAT };
  const half = angleRad * 0.5;
  const s = Math.sin(half) / len;
  return normalizeQuat({
    w: Math.cos(half),
    x: axis.x * s,
    y: axis.y * s,
    z: axis.z * s,
  });
}

export function rotateVec3(v: Vec3, q: Quat): Vec3 {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}

export function rotateVec3Inv(v: Vec3, q: Quat): Vec3 {
  return rotateVec3(v, conjugateQuat(q));
}

/**
 * Applies a screen-space pointer drag (dx, dy in px) as a 3D rotation of the
 * Riemann sphere. At the viewport center, the sphere tracks the cursor 1:1.
 */
export function rotateCameraByDrag(
  camera: Camera,
  dx: number,
  dy: number,
  baseScale: number,
): Camera {
  const dist = Math.hypot(dx, dy);
  const focal = baseScale * camera.zoom;
  if (!Number.isFinite(dist) || dist < 1e-6 || focal <= 0) return camera;
  const angle = (2 * dist) / focal;
  const axis: Vec3 = { x: -dy / dist, y: -dx / dist, z: 0 };
  const deltaQ = quatFromAxisAngle(axis, angle);
  return {
    ...camera,
    q: normalizeQuat(mulQuat(deltaQ, camera.q)),
  };
}

/**
 * Roll the camera around the screen view axis, keeping the screen center fixed.
 * Positive `clockwiseRad` turns the projected map clockwise on screen.
 */
export function rotateCameraByScreenRotation(camera: Camera, clockwiseRad: number): Camera {
  const amount = Number.isFinite(clockwiseRad) ? clockwiseRad : 0;
  if (Math.abs(amount) < 1e-12) return camera;
  const deltaQ = quatFromAxisAngle({ x: 0, y: 0, z: -1 }, amount);
  return {
    ...camera,
    q: normalizeQuat(mulQuat(deltaQ, camera.q)),
  };
}

/**
 * Zoom the stereographic map around a screen point. The world/screen point
 * under (screenX, screenY) stays pinned while everything else scales around it.
 */
export function zoomCameraAtScreen(
  camera: Camera,
  targetZoom: number,
  screenX: number,
  screenY: number,
  metrics: ViewportMetrics,
): Camera {
  const zoom = clampZoom(targetZoom);
  if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) {
    return { ...camera, zoom };
  }
  const oldFocal = metrics.baseScale * camera.zoom;
  const newFocal = metrics.baseScale * zoom;
  if (oldFocal <= 0 || newFocal <= 0) return { ...camera, zoom };

  const rotatedAt = (focal: number): Vec3 => {
    const px = (screenX - metrics.cx) / focal;
    const py = -(screenY - metrics.cy) / focal;
    const rho2 = px * px + py * py;
    const denom = 1 + rho2;
    return {
      x: (2 * px) / denom,
      y: (2 * py) / denom,
      z: (rho2 - 1) / denom,
    };
  };

  const oldRotated = rotatedAt(oldFocal);
  const newRotated = rotatedAt(newFocal);
  const alignment = clamp(dotVec3(oldRotated, newRotated), -1, 1);
  if (alignment > 1 - 1e-12) return { ...camera, zoom };

  let delta: Quat;
  if (alignment < -1 + 1e-9) {
    const ref = Math.abs(oldRotated.x) < 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
    const axis = {
      x: oldRotated.y * ref.z - oldRotated.z * ref.y,
      y: oldRotated.z * ref.x - oldRotated.x * ref.z,
      z: oldRotated.x * ref.y - oldRotated.y * ref.x,
    };
    const axisLen = Math.hypot(axis.x, axis.y, axis.z);
    delta = axisLen < 1e-12
      ? { ...IDENTITY_QUAT }
      : { w: 0, x: axis.x / axisLen, y: axis.y / axisLen, z: axis.z / axisLen };
  } else {
    delta = normalizeQuat({
      w: 1 + alignment,
      x: oldRotated.y * newRotated.z - oldRotated.z * newRotated.y,
      y: oldRotated.z * newRotated.x - oldRotated.x * newRotated.z,
      z: oldRotated.x * newRotated.y - oldRotated.y * newRotated.x,
    });
  }

  return {
    q: normalizeQuat(mulQuat(delta, camera.q)),
    zoom,
  };
}

/**
 * Returns a camera whose rotation places the given unit sphere point `target`
 * at the screen center (0, 0, -1).
 */
export function cameraLookingAt(target: Vec3, zoom = 1): Camera {
  const len = Math.hypot(target.x, target.y, target.z);
  if (len < 1e-12) return { q: { ...IDENTITY_QUAT }, zoom: clampZoom(zoom) };
  const p: Vec3 = { x: target.x / len, y: target.y / len, z: target.z / len };
  const d = -p.z; // dot(p, (0, 0, -1))
  if (d > 1 - 1e-6) {
    return { q: { ...IDENTITY_QUAT }, zoom: clampZoom(zoom) };
  }
  if (d < -1 + 1e-6) {
    return { q: { w: 0, x: 0, y: 1, z: 0 }, zoom: clampZoom(zoom) };
  }
  // cross(p, (0, 0, -1)) = (-p.y, p.x, 0)
  const q = normalizeQuat({ w: 1 + d, x: -p.y, y: p.x, z: 0 });
  return { q, zoom: clampZoom(zoom) };
}

export function createInitialCamera(): Camera {
  return { q: { ...IDENTITY_QUAT }, zoom: INITIAL_ZOOM };
}

/* ---------- Riemann-sphere stereographic projection ---------- */

/**
 * Step 1: Inverse-stereographic mapping of ONE pair (a, b) onto the unit sphere S².
 *
 *   u = a / s,  v = b / s,  r² = u² + v²
 *   P = ( 2u / (1 + r²),  2v / (1 + r²),  (r² - 1) / (1 + r²) )
 *
 * Zero-centered convention (topic ELO axes):
 * - (0, 0)  -> South pole (0, 0, -1)  [center of the default projection view]
 * - ±large  -> North pole (0, 0, +1)  [point at infinity, clipped by default camera]
 * - azimuth atan2(b, a) is preserved on every parallel
 */
export function pairToSphere(a: number, b: number, scale = SPHERE_SCALE): Vec3 {
  const safeA = Number.isFinite(a) ? a : 0;
  const safeB = Number.isFinite(b) ? b : 0;
  const u = safeA / scale;
  const v = safeB / scale;
  const r2 = u * u + v * v;
  if (!Number.isFinite(r2)) return { x: 0, y: 0, z: 1 };
  if (r2 < 1e-24) return { x: 0, y: 0, z: -1 };
  const denom = 1 + r2;
  return {
    x: (2 * u) / denom,
    y: (2 * v) / denom,
    z: (r2 - 1) / denom,
  };
}

/**
 * Inverse of pairToSphere: recovers (a, b) from a unit sphere point P.
 */
export function sphereToPair(p: Vec3, scale = SPHERE_SCALE): { a: number; b: number } {
  const len = Math.hypot(p.x, p.y, p.z);
  if (!Number.isFinite(len) || len < 1e-12) return { a: 0, b: 0 };
  const x = p.x / len;
  const y = p.y / len;
  const z = p.z / len;

  // South pole = zero center (orthogonal anchor).
  if (1 + z < 1e-9) return { a: 0, b: 0 };

  const denom = 1 - z;
  if (denom < 1e-10) {
    const angle = Math.atan2(y, x);
    return {
      a: roundValue(MAX_COORDINATE * Math.cos(angle)),
      b: roundValue(MAX_COORDINATE * Math.sin(angle)),
    };
  }

  const rawA = (scale * x) / denom;
  const rawB = (scale * y) / denom;
  const mag = Math.hypot(rawA, rawB);
  if (mag > MAX_COORDINATE) {
    const ratio = MAX_COORDINATE / mag;
    return {
      a: roundValue(rawA * ratio),
      b: roundValue(rawB * ratio),
    };
  }
  return { a: roundValue(rawA), b: roundValue(rawB) };
}

/**
 * Step 2: Rotates a sphere point by the current camera quaternion and applies
 * stereographic projection from the view's antipodal pole (0, 0, +1) onto the
 * 2D screen centered at (cx, cy).
 */
export function projectSphereToScreen(
  p: Vec3,
  camera: Camera,
  metrics: ViewportMetrics,
): ScreenProjection {
  const rotated = rotateVec3(p, camera.q);
  const denom = 1 - rotated.z;
  if (rotated.z >= BACK_POLE_CLIP_Z || denom < 1e-6) {
    return {
      sphere: p,
      rotated,
      x: metrics.cx,
      y: metrics.cy,
      visible: false,
    };
  }
  const focal = metrics.baseScale * camera.zoom;
  const x = metrics.cx + focal * (rotated.x / denom);
  const y = metrics.cy - focal * (rotated.y / denom);
  const margin = Math.max(metrics.width, metrics.height) * 1.4;
  const visible =
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= -margin &&
    x <= metrics.width + margin &&
    y >= -margin &&
    y <= metrics.height + margin;
  return { sphere: p, rotated, x, y, visible };
}

/**
 * Inverse of projectSphereToScreen: unprojects a 2D screen coordinate back onto
 * the unit sphere S² in data coordinates.
 */
export function unprojectScreenToSphere(
  screenX: number,
  screenY: number,
  camera: Camera,
  metrics: ViewportMetrics,
): Vec3 {
  const focal = metrics.baseScale * camera.zoom;
  if (!Number.isFinite(screenX) || !Number.isFinite(screenY) || focal <= 0) {
    return { x: 0, y: 0, z: -1 };
  }
  const px = (screenX - metrics.cx) / focal;
  const py = -(screenY - metrics.cy) / focal;
  const rho2 = px * px + py * py;
  const denom = 1 + rho2;
  const rotated: Vec3 = {
    x: (2 * px) / denom,
    y: (2 * py) / denom,
    z: (rho2 - 1) / denom,
  };
  return rotateVec3Inv(rotated, camera.q);
}

/**
 * Full forward projection: (a, b) -> Riemann sphere -> rotated stereographic 2D screen.
 */
export function projectPair(
  a: number,
  b: number,
  camera: Camera,
  metrics: ViewportMetrics,
): PairProjection {
  const safeA = Number.isFinite(a) ? a : 0;
  const safeB = Number.isFinite(b) ? b : 0;
  const magnitude = Math.hypot(safeA, safeB);
  const atInfinity = magnitude < 1e-12;
  const sphere = pairToSphere(safeA, safeB);
  const screen = projectSphereToScreen(sphere, camera, metrics);
  return {
    ...screen,
    magnitude,
    atInfinity,
  };
}

export type PairFieldProjection = {
  xs: Float64Array;
  ys: Float64Array;
  /** bit 0 = visible, bit 1 = at infinity */
  flags: Uint8Array;
};

/**
 * Allocation-light bulk variant of projectPair for tens of thousands of cards.
 * Uses the exact same stereographic formula and clip rules as projectPair.
 */
export function projectPairField(
  as: ArrayLike<number>,
  bs: ArrayLike<number>,
  camera: Camera,
  metrics: ViewportMetrics,
): PairFieldProjection {
  const n = as.length;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const flags = new Uint8Array(n);
  const qw = camera.q.w;
  const qx = camera.q.x;
  const qy = camera.q.y;
  const qz = camera.q.z;
  const focal = metrics.baseScale * camera.zoom;
  const margin = Math.max(metrics.width, metrics.height) * 1.4;
  const minX = -margin;
  const maxX = metrics.width + margin;
  const minY = -margin;
  const maxY = metrics.height + margin;

  for (let i = 0; i < n; i += 1) {
    const rawA = as[i];
    const rawB = bs[i];
    const a = (Number.isFinite(rawA) ? rawA : 0) / SPHERE_SCALE;
    const b = (Number.isFinite(rawB) ? rawB : 0) / SPHERE_SCALE;
    const r2 = a * a + b * b;
    const atInfinity = r2 < 1e-24;
    let px: number;
    let py: number;
    let pz: number;
    if (atInfinity) {
      px = 0;
      py = 0;
      pz = -1;
    } else {
      const denom = 1 + r2;
      px = (2 * a) / denom;
      py = (2 * b) / denom;
      pz = (r2 - 1) / denom;
    }
    const tx = 2 * (qy * pz - qz * py);
    const ty = 2 * (qz * px - qx * pz);
    const tz = 2 * (qx * py - qy * px);
    const rx = px + qw * tx + (qy * tz - qz * ty);
    const ry = py + qw * ty + (qz * tx - qx * tz);
    const rz = pz + qw * tz + (qx * ty - qy * tx);
    const denom = 1 - rz;
    const bitInf = atInfinity ? 2 : 0;
    if (rz >= BACK_POLE_CLIP_Z || denom < 1e-6) {
      flags[i] = bitInf;
      continue;
    }
    const x = metrics.cx + focal * (rx / denom);
    const y = metrics.cy - focal * (ry / denom);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < minX || x > maxX || y < minY || y > maxY) {
      flags[i] = bitInf;
      continue;
    }
    xs[i] = x;
    ys[i] = y;
    flags[i] = 1 | bitInf;
  }
  return { xs, ys, flags };
}

/**
 * Full inverse projection: 2D screen coordinate -> Riemann sphere -> (a, b).
 */
export function inversePair(
  screenX: number,
  screenY: number,
  camera: Camera,
  metrics: ViewportMetrics,
): { a: number; b: number } {
  const sphere = unprojectScreenToSphere(screenX, screenY, camera, metrics);
  // Snap cleanly to (0, 0) only when the cursor is essentially exactly on the center pole.
  if (1 + sphere.z < 1e-9) {
    return { a: 0, b: 0 };
  }
  return sphereToPair(sphere);
}

/**
 * Great-circle angular distance (in radians, 0..π) between two unit sphere points.
 */
export function sphericalDistance(p1: Vec3, p2: Vec3): number {
  return Math.acos(clamp(dotVec3(p1, p2), -1, 1));
}

export function markerColorForText(textId: string): string {
  let hash = 0;
  for (let i = 0; i < textId.length; i += 1) {
    hash = (hash * 31 + textId.charCodeAt(i)) >>> 0;
  }
  return TEXT_MARKER_COLORS[hash % TEXT_MARKER_COLORS.length];
}

export type TextMapPoint = PairProjection & {
  text: TextItem;
  a: number;
  b: number;
};

export function projectText(
  text: TextItem,
  dimX: string,
  dimY: string,
  camera: Camera,
  metrics: ViewportMetrics,
): TextMapPoint {
  const a = getValue(text, dimX);
  const b = getValue(text, dimY);
  return { text, a, b, ...projectPair(a, b, camera, metrics) };
}

export function createDefaultState(): CanvasState {
  const dimensions: Dimension[] = [
    { id: 'dim-semantic', name: '语义', color: DIMENSION_COLORS[0], topic: '语义' },
    { id: 'dim-time', name: '时间', color: DIMENSION_COLORS[1], topic: '时间' },
    { id: 'dim-mood', name: '情绪', color: DIMENSION_COLORS[2], topic: '情绪' },
    { id: 'dim-link', name: '关联', color: DIMENSION_COLORS[3], topic: '关联' },
    { id: 'dim-source', name: '来源', color: DIMENSION_COLORS[4], topic: '来源' },
  ];

  const texts: TextItem[] = [
    {
      id: 'text-vector',
      title: '向量召回笔记',
      path: 'notes/vector-recall.md',
      summary: '选中的两个维度先球极化到黎曼球，再随视角实时球极投影。',
      sourceHash: '',
      createdAt: 1,
      updatedAt: 1,
      values: {
        'dim-semantic': 3.2,
        'dim-time': 1.4,
        'dim-mood': 0,
        'dim-link': 2.1,
        'dim-source': 1.2,
      },
    },
    {
      id: 'text-polar',
      title: '反向象限样本',
      path: 'notes/opposite-quadrant.md',
      summary: '正负号决定方位角 atan2(b, a)，符号翻转落在原点另一侧。',
      sourceHash: '',
      createdAt: 2,
      updatedAt: 2,
      values: {
        'dim-semantic': -2.8,
        'dim-time': 1.2,
        'dim-mood': 1.5,
        'dim-link': 0,
        'dim-source': -1.8,
      },
    },
    {
      id: 'text-infinity',
      title: '中心 0 样本',
      path: 'notes/infinity-pole.md',
      summary: '映射的两个话题轴都为 0（完全正交）时，位于画布中心并聚合成一个点。',
      sourceHash: '',
      createdAt: 3,
      updatedAt: 3,
      values: {
        'dim-semantic': 0,
        'dim-time': 0,
        'dim-mood': 0,
        'dim-link': 0,
        'dim-source': 0,
      },
    },
    {
      id: 'text-collapse',
      title: '大数端样本',
      path: 'notes/south-pole.md',
      summary: '正大数与负大数都会趋向黎曼球 ∞ 极；默认视角主要展开 0 中心附近的 ELO 值。',
      sourceHash: '',
      createdAt: 4,
      updatedAt: 4,
      values: {
        'dim-semantic': 240,
        'dim-time': -180,
        'dim-mood': 0.4,
        'dim-link': 5,
        'dim-source': -2.2,
      },
    },
    {
      id: 'text-slow',
      title: '微弱信号',
      path: 'notes/weak-signal.md',
      summary: '0 附近的坐标靠近画布中心，随 ELO 绝对值增大向外展开。',
      sourceHash: '',
      createdAt: 5,
      updatedAt: 5,
      values: {
        'dim-semantic': 0.55,
        'dim-time': -0.65,
        'dim-mood': 0.25,
        'dim-link': 0,
        'dim-source': 0,
      },
    },
    {
      id: 'text-layout',
      title: '另一对维度',
      path: 'notes/another-pair.md',
      summary: '切换顶栏 X/Y 维度后，同一批卡片会按新的两维重新球极化排布。',
      sourceHash: '',
      createdAt: 6,
      updatedAt: 6,
      values: {
        'dim-semantic': -0.8,
        'dim-time': 1.3,
        'dim-mood': -3.5,
        'dim-link': 4.8,
        'dim-source': 0.6,
      },
    },
  ];

  const agents: AgentAnchor[] = [
    {
      id: 'agent-a',
      name: '访问锚点 A',
      a: 2.2,
      b: 0.9,
      dimX: 'dim-semantic',
      dimY: 'dim-time',
    },
    {
      id: 'agent-b',
      name: '访问锚点 B',
      a: -1.8,
      b: 2.4,
      dimX: 'dim-mood',
      dimY: 'dim-link',
    },
  ];

  return {
    dimensions,
    texts,
    agents,
    view: { dimX: 'dim-semantic', dimY: 'dim-time' },
  };
}

export function createEmptyText(dimensions: Dimension[]): TextItem {
  const values: Record<string, number> = {};
  for (const dim of dimensions) values[dim.id] = 0;
  const now = Date.now();
  return {
    id: nextId('card'),
    title: '新知识卡片',
    path: '',
    summary: '',
    sourceHash: '',
    createdAt: now,
    updatedAt: now,
    values,
  };
}

export function createAgentAnchor(
  dimensions: Dimension[],
  a: number,
  b: number,
  existingCount: number,
  view: ViewDims,
): AgentAnchor {
  const ids = dimensions.map((dim) => dim.id);
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const dimX = ids.includes(view.dimX) ? view.dimX : ids[0];
  const dimY =
    ids.includes(view.dimY) && view.dimY !== dimX
      ? view.dimY
      : ids.find((id) => id !== dimX) ?? ids[1] ?? dimX;
  return {
    id: nextId('agent'),
    name: `访问锚点 ${letters[existingCount % letters.length]}`,
    a: roundValue(a),
    b: roundValue(b),
    dimX,
    dimY,
  };
}

export function ensureDistinctPair(dimensions: Dimension[], dimX: string, dimY: string): ViewDims {
  const ids = dimensions.map((dim) => dim.id);
  const safeX = ids.includes(dimX) ? dimX : ids[0];
  let safeY = ids.includes(dimY) ? dimY : ids.find((id) => id !== safeX) ?? ids[1] ?? safeX;
  if (safeY === safeX) safeY = ids.find((id) => id !== safeX) ?? ids[1] ?? safeX;
  return { dimX: safeX, dimY: safeY };
}

/** Append an axis (capped only by browser storage), backfilling 0 (= ∞) for every text. */
export function addDimensionToState(state: CanvasState, dimension: Dimension): CanvasState {
  if (state.dimensions.some((dim) => dim.id === dimension.id || dim.name === dimension.name)) {
    return state;
  }
  return {
    ...state,
    dimensions: [...state.dimensions, dimension],
    texts: state.texts.map((text) => ({
      ...text,
      values: { ...text.values, [dimension.id]: 0 },
    })),
  };
}

export type ScreenClusterPoint = {
  id: string;
  x: number;
  y: number;
};

export type ScreenCluster = {
  /** Representative screen position (first point in the cluster). */
  x: number;
  y: number;
  ids: string[];
};

/**
 * Group points that collide on screen (e.g. thousands of texts at (0,0)/∞).
 * A spatial hash keeps this near O(n) instead of comparing every pair.
 */
export function clusterScreenPoints(
  points: ScreenClusterPoint[],
  radiusPx = 12,
): ScreenCluster[] {
  const radius = Math.max(0, Number.isFinite(radiusPx) ? radiusPx : 0);
  const cell = Math.max(1, radius);
  const buckets = new Map<string, number[]>();
  const clusters: ScreenCluster[] = [];

  const bucketKey = (cx: number, cy: number) => `${cx},${cy}`;

  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    const cx = Math.floor(point.x / cell);
    const cy = Math.floor(point.y / cell);
    let bestIndex = -1;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const bucket = buckets.get(bucketKey(cx + dx, cy + dy));
        if (!bucket) continue;
        for (const clusterIndex of bucket) {
          const cluster = clusters[clusterIndex];
          const distance = Math.hypot(cluster.x - point.x, cluster.y - point.y);
          if (distance <= radius + 1e-6 && distance < bestDistance) {
            bestIndex = clusterIndex;
            bestDistance = distance;
          }
        }
      }
    }

    if (bestIndex >= 0) {
      clusters[bestIndex].ids.push(point.id);
      continue;
    }

    const clusterIndex = clusters.length;
    clusters.push({ x: point.x, y: point.y, ids: [point.id] });
    const key = bucketKey(cx, cy);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(clusterIndex);
    else buckets.set(key, [clusterIndex]);
  }

  return clusters;
}

export const VISUAL_INDEX_COLOR = '#e2c997';
export const VISUAL_OTHER_COLOR = '#8f9da4';
export const VISUAL_GROUP_COLORS = [
  '#7fb5a3',
  '#88a8c8',
  '#b89ec7',
  '#c99c8e',
  '#a9ba89',
  '#7db3b8',
];

export type VisualCategory = {
  key: string;
  label: string;
  color: string;
  count: number;
  kind: 'index' | 'group' | 'other';
};

export type VisualEncoding = {
  mode: 'dir' | 'tag' | 'kind';
  categories: VisualCategory[];
  /** Index into `categories` for each text in `texts`. */
  colorIdx: Uint8Array;
  /** Smooth size multiplier based on `inLinks` (and index skeleton floor). */
  sizeMul: Float32Array;
};

/**
 * Smooth, bounded size multiplier from incoming link count (`inLinks`).
 * 0 -> 1.0, 3 -> ~1.53, 10 -> ~1.91, 50+ -> 2.5 (capped).
 */
export function cardSizeMultiplier(inLinks?: number, isIndex = false): number {
  const safe = typeof inLinks === 'number' && Number.isFinite(inLinks) && inLinks > 0 ? inLinks : 0;
  const base = 1 + Math.min(1.5, Math.log1p(safe) * 0.38);
  return isIndex ? Math.max(base, 1.15) : base;
}

function extractDirGroup(cardPath: string): string {
  const normalized = cardPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 1) return '';
  if (parts[0] === 'notes') {
    return parts.length >= 3 ? parts[1] : '';
  }
  if (parts[0] === 'indexes') return '';
  return parts[0];
}

/**
 * Builds deterministic, semantically meaningful color categories and inLinks-based
 * size multipliers for up to tens of thousands of cards in O(n).
 * Priority: `indexes/` gets dedicated warm gold; `notes/` groups by top subdirectories
 * when structured, else by top `primaryTag` buckets, else single notes category.
 */
export function buildVisualEncoding(texts: TextItem[]): VisualEncoding {
  const n = texts.length;
  const colorIdx = new Uint8Array(n);
  const sizeMul = new Float32Array(n);
  const isIndexFlags = new Uint8Array(n);

  const dirCounts = new Map<string, number>();
  const tagCounts = new Map<string, number>();
  let indexCount = 0;
  let noteCount = 0;
  let notesWithDir = 0;
  let notesWithTag = 0;

  for (let i = 0; i < n; i += 1) {
    const text = texts[i];
    const isIdx = text.path.startsWith('indexes/');
    isIndexFlags[i] = isIdx ? 1 : 0;
    sizeMul[i] = cardSizeMultiplier(text.inLinks, isIdx);
    if (isIdx) {
      indexCount += 1;
      continue;
    }
    noteCount += 1;
    const dir = extractDirGroup(text.path);
    if (dir) {
      notesWithDir += 1;
      dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
    }
    const tag = text.primaryTag?.trim();
    if (tag) {
      notesWithTag += 1;
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  let mode: VisualEncoding['mode'] = 'kind';
  let topGroups: string[] = [];

  if (dirCounts.size >= 2 && notesWithDir >= Math.max(2, noteCount * 0.15)) {
    mode = 'dir';
    topGroups = [...dirCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, VISUAL_GROUP_COLORS.length)
      .map(([key]) => key);
  } else if (tagCounts.size >= 1 && notesWithTag >= Math.max(1, noteCount * 0.05)) {
    mode = 'tag';
    topGroups = [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, VISUAL_GROUP_COLORS.length)
      .map(([key]) => key);
  }

  const categories: VisualCategory[] = [];
  let indexCatIdx = -1;
  if (indexCount > 0) {
    indexCatIdx = categories.length;
    categories.push({
      key: '__index__',
      label: '索引 (indexes)',
      color: VISUAL_INDEX_COLOR,
      count: 0,
      kind: 'index',
    });
  }

  const groupToCatIdx = new Map<string, number>();
  for (let g = 0; g < topGroups.length; g += 1) {
    const key = topGroups[g];
    groupToCatIdx.set(key, categories.length);
    categories.push({
      key,
      label: mode === 'tag' ? `#${key}` : key,
      color: VISUAL_GROUP_COLORS[g % VISUAL_GROUP_COLORS.length],
      count: 0,
      kind: 'group',
    });
  }

  const otherCatIdx = categories.length;
  categories.push({
    key: '__other__',
    label: topGroups.length > 0 ? '其他笔记' : '笔记 (notes)',
    color: VISUAL_OTHER_COLOR,
    count: 0,
    kind: 'other',
  });

  for (let i = 0; i < n; i += 1) {
    if (isIndexFlags[i] === 1 && indexCatIdx >= 0) {
      colorIdx[i] = indexCatIdx;
      categories[indexCatIdx].count += 1;
      continue;
    }
    const text = texts[i];
    const key = mode === 'dir' ? extractDirGroup(text.path) : mode === 'tag' ? (text.primaryTag?.trim() ?? '') : '';
    const mapped = key ? groupToCatIdx.get(key) : undefined;
    const cat = mapped !== undefined ? mapped : otherCatIdx;
    colorIdx[i] = cat;
    categories[cat].count += 1;
  }

  // Filter out empty trailing "other" category only if zero notes fell into it (keep indices valid)
  if (categories[otherCatIdx].count === 0 && categories.length > 1) {
    categories.pop();
  }

  return { mode, categories, colorIdx, sizeMul };
}

export type RecallMetric = 'value' | 'sphere';

/**
 * Monotonic rank/value-space distance between two (a, b) coordinate pairs.
 * Uses `u(v) = (2/π) * atan(v) ∈ (-1, 1)` (the exact inverse of the scanner's
 * `tan((u - 0.5) * π)` percentile mapping), so opposite extremes (+large vs -large)
 * sit at opposite ends (-1 vs +1, distance ≈ 2) instead of collapsing together at
 * the Riemann sphere's south pole.
 */
export function valueSpaceDistance(a1: number, b1: number, a2: number, b2: number): number {
  const invHalfPi = 2 / Math.PI;
  const u1 = invHalfPi * Math.atan(Number.isFinite(a1) ? a1 : 0);
  const v1 = invHalfPi * Math.atan(Number.isFinite(b1) ? b1 : 0);
  const u2 = invHalfPi * Math.atan(Number.isFinite(a2) ? a2 : 0);
  const v2 = invHalfPi * Math.atan(Number.isFinite(b2) ? b2 : 0);
  return Math.hypot(u1 - u2, v1 - v2);
}

export type AnchorRecallRow = {
  text: TextItem;
  a: number;
  b: number;
  atInfinity: boolean;
  sphere: Vec3;
  /** Active distance used for sorting (radians for 'sphere', 0..2√2 for 'value'). */
  distance: number;
  /** Great-circle angular distance in radians (0..π) on the Riemann sphere. */
  sphereDistance: number;
  /** Monotonic value/rank-space distance (0..2√2), separating ±large extremes. */
  valueDistance: number;
};

/**
 * Anchor recall ordered either by spherical great-circle distance ('sphere') or
 * monotonic value/rank-space distance ('value') so opposite extremes don't collide.
 */
export function computeAnchorRecall(
  state: CanvasState,
  agent: AgentAnchor,
  metric: RecallMetric = 'sphere',
): AnchorRecallRow[] {
  const anchorSphere = pairToSphere(agent.a, agent.b);
  const rows: AnchorRecallRow[] = state.texts.map((text) => {
    const a = getValue(text, state.view.dimX);
    const b = getValue(text, state.view.dimY);
    const sphere = pairToSphere(a, b);
    const atInfinity = Math.hypot(a, b) < 1e-12;
    const sphereDistance = sphericalDistance(sphere, anchorSphere);
    const valueDistance = valueSpaceDistance(a, b, agent.a, agent.b);
    const distance = metric === 'value' ? valueDistance : sphereDistance;
    return { text, a, b, atInfinity, sphere, distance, sphereDistance, valueDistance };
  });

  rows.sort((left, right) => {
    if (Math.abs(left.distance - right.distance) > 1e-9) return left.distance - right.distance;
    const byTitle = left.text.title.localeCompare(right.text.title, 'zh-Hans-CN');
    if (byTitle !== 0) return byTitle;
    return left.text.id.localeCompare(right.text.id);
  });

  return rows;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeState(raw: unknown): CanvasState {
  if (!isRecord(raw)) return createDefaultState();

  const rawDims = Array.isArray(raw.dimensions) ? raw.dimensions : [];
  const seenDimIds = new Set<string>();
  const dimensions: Dimension[] = [];

  for (const item of rawDims) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seenDimIds.has(id)) continue;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '未命名维度';
    const color =
      typeof item.color === 'string' && item.color
        ? item.color
        : dimensionColorAt(dimensions.length);
    const owner: Dimension['owner'] = item.owner === 'auto' ? 'auto' : 'manual';
    const topic = typeof item.topic === 'string' ? item.topic.trim() : '';
    seenDimIds.add(id);
    dimensions.push({ id, name, color, owner, ...(topic ? { topic } : {}) });
  }

  if (dimensions.length < 2) return createDefaultState();

  const dimIds = dimensions.map((dim) => dim.id);
  const rawTexts = Array.isArray(raw.texts) ? raw.texts : [];
  const texts: TextItem[] = [];

  for (const item of rawTexts) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    const rawValues = isRecord(item.values) ? item.values : {};
    const values: Record<string, number> = {};
    for (const dimId of dimIds) {
      const value = rawValues[dimId];
      values[dimId] = typeof value === 'number' && Number.isFinite(value) ? value : 0;
    }
    const createdAt =
      typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : Date.now();
    const updatedAt =
      typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : createdAt;
    texts.push({
      id: item.id,
      title: typeof item.title === 'string' ? item.title : '未命名知识卡片',
      path: typeof item.path === 'string' ? item.path.trim() : '',
      summary: clampSummary(typeof item.summary === 'string' ? item.summary : ''),
      sourceHash: typeof item.sourceHash === 'string' ? item.sourceHash : '',
      createdAt,
      updatedAt,
      values,
      ...(typeof item.inLinks === 'number' && Number.isFinite(item.inLinks) ? { inLinks: item.inLinks } : {}),
      ...(typeof item.outLinks === 'number' && Number.isFinite(item.outLinks) ? { outLinks: item.outLinks } : {}),
      ...(typeof item.primaryTag === 'string' && item.primaryTag.trim() ? { primaryTag: item.primaryTag.trim() } : {}),
    });
  }

  const rawAgents = Array.isArray(raw.agents) ? raw.agents : [];
  const agents: AgentAnchor[] = [];

  for (const item of rawAgents) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    const pair = ensureDistinctPair(
      dimensions,
      typeof item.dimX === 'string' ? item.dimX : dimIds[0],
      typeof item.dimY === 'string' ? item.dimY : dimIds[1],
    );
    agents.push({
      id: item.id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name : '访问锚点',
      a: typeof item.a === 'number' && Number.isFinite(item.a) ? roundValue(item.a) : 1,
      b: typeof item.b === 'number' && Number.isFinite(item.b) ? roundValue(item.b) : 0,
      dimX: pair.dimX,
      dimY: pair.dimY,
    });
  }

  const rawView = isRecord(raw.view) ? raw.view : {};
  const view = ensureDistinctPair(
    dimensions,
    typeof rawView.dimX === 'string' ? rawView.dimX : dimIds[0],
    typeof rawView.dimY === 'string' ? rawView.dimY : dimIds[1],
  );

  return { dimensions, texts, agents, view };
}