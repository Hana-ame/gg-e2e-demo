import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react';
import {
  BACK_POLE_CLIP_Z,
  cameraLookingAt,
  clampZoom,
  createInitialCamera,
  formatValue,
  getValue,
  inversePair,
  pairToSphere,
  projectPair,
  projectSphereToScreen,
  rotateCameraByDrag,
  rotateCameraByScreenRotation,
  zoomCameraAtScreen,
  type AgentAnchor,
  type Camera,
  type Dimension,
  type TextItem,
  type Vec3,
  type ViewportMetrics,
} from './model';

export type RotationDirection = 'cw' | 'ccw' | null;

export type SphereCanvasHandle = {
  lookAt: (target: Vec3, zoom?: number) => void;
  resetView: () => void;
  getCamera: () => Camera;
  unprojectCenter: (offsetX?: number, offsetY?: number) => { a: number; b: number };
};

export type SphereCanvasProps = {
  texts: TextItem[];
  agents: AgentAnchor[];
  dimensions: Dimension[];
  dimX: Dimension;
  dimY: Dimension;
  metrics: ViewportMetrics;
  selectedTextId: string | null;
  selectedAgentId: string | null;
  highlightTextId: string | null;
  rotationDirection: RotationDirection;
  onStopRotation: () => void;
  onSelectText: (id: string) => void;
  onSelectCluster: (ids: string[]) => void;
  onSelectAnchor: (agent: AgentAnchor) => void;
  onClearSelection: () => void;
  onCommitCardPosition: (id: string, a: number, b: number) => void;
  onCommitAnchorPosition: (id: string, a: number, b: number) => void;
};

/* ---------- Constants & Precomputed Sphere Grid Geometry ---------- */

const COARSE_MAX_POINTS = 2600;
const DETAIL_ZOOM_THRESHOLD = 1.05;
const FINE_FULL_DIRECT_LIMIT = 3000;
const PIXEL_CELL_SIZE = 3;
const CLICK_RADIUS_PX = 14;
const ANCHOR_HIT_RADIUS_PX = 18;
const SLOW_ROTATION_SECONDS = 72;
const WHEEL_SETTLE_MS = 160;
const HOVER_THROTTLE_MS = 64;
const MAX_DPR = 1.5;

const PIXEL_COLORS = [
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
const INDEX_CARD_COLOR = '#e2c997';

const MAGNITUDE_RINGS = [0.25, 0.5, 1, 2, 4, 10];
const DIAGONAL_MERIDIANS = [Math.PI / 4, (3 * Math.PI) / 4];
const ORIGIN_POLE: Vec3 = { x: 0, y: 0, z: -1 };
const INFINITY_POLE: Vec3 = { x: 0, y: 0, z: 1 };

const AXIS_POS_RGB = [142, 193, 172];
const AXIS_NEG_RGB = [208, 163, 155];
const AXIS_NEUTRAL_RGB = [176, 190, 184];
const AXIS_POS_LABEL = '#a5d1be';
const AXIS_NEG_LABEL = '#dcb3aa';
const AXIS_GRADIENT_BANDS = 10;

function axisStroke(tone: 'pos' | 'neg', t: number): string {
  const clamped = Math.min(1, Math.max(0, t));
  const eased = clamped * clamped * (3 - 2 * clamped);
  const mix = 0.25 + 0.75 * eased;
  const target = tone === 'pos' ? AXIS_POS_RGB : AXIS_NEG_RGB;
  const r = Math.round(AXIS_NEUTRAL_RGB[0] * (1 - mix) + target[0] * mix);
  const g = Math.round(AXIS_NEUTRAL_RGB[1] * (1 - mix) + target[1] * mix);
  const b = Math.round(AXIS_NEUTRAL_RGB[2] * (1 - mix) + target[2] * mix);
  const alpha = 0.28 + 0.5 * eased;
  return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
}

function sampleGreatCircle(azimuth: number, steps = 96): Vec3[] {
  const cosA = Math.cos(azimuth);
  const sinA = Math.sin(azimuth);
  const pts: Vec3[] = [];
  for (let i = 0; i < steps; i += 1) {
    const t = -Math.PI + (2 * Math.PI * i) / steps;
    const s = Math.sin(t);
    pts.push({ x: s * cosA, y: s * sinA, z: -Math.cos(t) });
  }
  return pts;
}

function sampleGreatCircleArc(azimuth: number, start: number, end: number, steps = 60): Vec3[] {
  const cosA = Math.cos(azimuth);
  const sinA = Math.sin(azimuth);
  const pts: Vec3[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = start + ((end - start) * i) / steps;
    const s = Math.sin(t);
    pts.push({ x: s * cosA, y: s * sinA, z: -Math.cos(t) });
  }
  return pts;
}

function sampleMagnitudeRing(magnitude: number, steps = 96): Vec3[] {
  const r2 = magnitude * magnitude;
  const denom = 1 + r2;
  const rho = (2 * magnitude) / denom;
  const z = (1 - r2) / denom;
  const pts: Vec3[] = [];
  for (let i = 0; i < steps; i += 1) {
    const angle = (2 * Math.PI * i) / steps;
    pts.push({ x: rho * Math.cos(angle), y: rho * Math.sin(angle), z });
  }
  return pts;
}

const AXIS_RAYS = [
  { points: sampleGreatCircleArc(0, 0, Math.PI, 60), tone: 'pos' as const },
  { points: sampleGreatCircleArc(0, 0, -Math.PI, 60), tone: 'neg' as const },
  { points: sampleGreatCircleArc(Math.PI / 2, 0, Math.PI, 60), tone: 'pos' as const },
  { points: sampleGreatCircleArc(Math.PI / 2, 0, -Math.PI, 60), tone: 'neg' as const },
].map((ray) => {
  const bands: { slice: Vec3[]; stroke: string }[] = [];
  const last = ray.points.length - 1;
  for (let b = 0; b < AXIS_GRADIENT_BANDS; b += 1) {
    const startIdx = Math.floor((b * last) / AXIS_GRADIENT_BANDS);
    const endIdx = Math.floor(((b + 1) * last) / AXIS_GRADIENT_BANDS);
    bands.push({
      slice: ray.points.slice(startIdx, endIdx + 1),
      stroke: axisStroke(ray.tone, (b + 0.5) / AXIS_GRADIENT_BANDS),
    });
  }
  return bands;
});

const DIAGONAL_CIRCLES = DIAGONAL_MERIDIANS.map((angle) => sampleGreatCircle(angle, 96));
const RING_SAMPLES = MAGNITUDE_RINGS.map((m) => ({
  m,
  equator: m === 1,
  points: sampleMagnitudeRing(m, 96),
}));

const AXIS_UNIT_POINTS = [
  { key: 'px', tone: 'pos' as const, p: pairToSphere(1, 0), isX: true, sign: '+' },
  { key: 'nx', tone: 'neg' as const, p: pairToSphere(-1, 0), isX: true, sign: '−' },
  { key: 'py', tone: 'pos' as const, p: pairToSphere(0, 1), isX: false, sign: '+' },
  { key: 'ny', tone: 'neg' as const, p: pairToSphere(0, -1), isX: false, sign: '−' },
];

const RING_TICK_POINTS = [
  { label: 'm=0.5', p: pairToSphere(0.5, 0) },
  { label: 'm=2', p: pairToSphere(2, 0) },
];

function colorIndexForId(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return hash % PIXEL_COLORS.length;
}

/* ---------- Reusable Flat Buffers (Zero Per-Frame Allocations) ---------- */

type FieldBuffers = {
  count: number;
  as: Float32Array;
  bs: Float32Array;
  sx: Float32Array;
  sy: Float32Array;
  sz: Float32Array;
  atInf: Uint8Array;
  colorIdx: Uint8Array;
  isIndex: Uint8Array;
  infinityIndices: Int32Array;
  coarseIndices: Int32Array;
  /** Reused projection output buffers. */
  screenX: Float32Array;
  screenY: Float32Array;
  visFlags: Uint8Array;
  idToIndex: Map<string, number>;
};

function buildFieldBuffers(texts: TextItem[], dimXId: string, dimYId: string): FieldBuffers {
  const n = texts.length;
  const as = new Float32Array(n);
  const bs = new Float32Array(n);
  const sx = new Float32Array(n);
  const sy = new Float32Array(n);
  const sz = new Float32Array(n);
  const atInf = new Uint8Array(n);
  const colorIdx = new Uint8Array(n);
  const isIndex = new Uint8Array(n);
  const idToIndex = new Map<string, number>();

  const infList: number[] = [];
  const indexCardList: number[] = [];
  const regularList: number[] = [];

  for (let i = 0; i < n; i += 1) {
    const text = texts[i];
    idToIndex.set(text.id, i);
    const a = getValue(text, dimXId);
    const b = getValue(text, dimYId);
    as[i] = a;
    bs[i] = b;
    const r2 = a * a + b * b;
    if (r2 < 1e-24) {
      sx[i] = 0;
      sy[i] = 0;
      sz[i] = 1;
      atInf[i] = 1;
      infList.push(i);
    } else {
      const denom = 1 + r2;
      sx[i] = (2 * a) / denom;
      sy[i] = (2 * b) / denom;
      sz[i] = (1 - r2) / denom;
      atInf[i] = 0;
      if (text.path.startsWith('indexes/')) {
        isIndex[i] = 1;
        indexCardList.push(i);
      } else {
        regularList.push(i);
      }
    }
    colorIdx[i] = colorIndexForId(text.id);
  }

  // Build deterministic stratified coarse LOD sample (always includes indexes/ cards).
  const coarseList: number[] = [];
  for (let i = 0; i < indexCardList.length && coarseList.length < COARSE_MAX_POINTS; i += 1) {
    coarseList.push(indexCardList[i]);
  }
  const remainingBudget = Math.max(0, COARSE_MAX_POINTS - coarseList.length);
  if (regularList.length <= remainingBudget) {
    for (let i = 0; i < regularList.length; i += 1) coarseList.push(regularList[i]);
  } else if (remainingBudget > 0) {
    const step = regularList.length / remainingBudget;
    for (let k = 0; k < remainingBudget; k += 1) {
      coarseList.push(regularList[Math.floor(k * step)]);
    }
  }

  return {
    count: n,
    as,
    bs,
    sx,
    sy,
    sz,
    atInf,
    colorIdx,
    isIndex,
    infinityIndices: Int32Array.from(infList),
    coarseIndices: Int32Array.from(coarseList),
    screenX: new Float32Array(n),
    screenY: new Float32Array(n),
    visFlags: new Uint8Array(n),
    idToIndex,
  };
}

/**
 * In-place zero-allocation projection of either all points or a subset of indices.
 */
function projectIndicesInPlace(
  buf: FieldBuffers,
  indices: Int32Array | null,
  camera: Camera,
  metrics: ViewportMetrics,
): void {
  const { sx, sy, sz, atInf, screenX, screenY, visFlags } = buf;
  const qw = camera.q.w;
  const qx = camera.q.x;
  const qy = camera.q.y;
  const qz = camera.q.z;
  const focal = metrics.baseScale * camera.zoom;
  const cx = metrics.cx;
  const cy = metrics.cy;
  const minX = -32;
  const maxX = metrics.width + 32;
  const minY = -32;
  const maxY = metrics.height + 32;

  const total = indices ? indices.length : buf.count;
  for (let k = 0; k < total; k += 1) {
    const i = indices ? indices[k] : k;
    if (atInf[i] === 1) {
      visFlags[i] = 0;
      continue;
    }
    const px = sx[i];
    const py = sy[i];
    const pz = sz[i];
    const tx = 2 * (qy * pz - qz * py);
    const ty = 2 * (qz * px - qx * pz);
    const tz = 2 * (qx * py - qy * px);
    const rx = px + qw * tx + (qy * tz - qz * ty);
    const ry = py + qw * ty + (qz * tx - qx * tz);
    const rz = pz + qw * tz + (qx * ty - qy * tx);
    const denom = 1 - rz;
    if (rz >= BACK_POLE_CLIP_Z || denom < 1e-6) {
      visFlags[i] = 0;
      continue;
    }
    const x = cx + focal * (rx / denom);
    const y = cy - focal * (ry / denom);
    if (x < minX || x > maxX || y < minY || y > maxY) {
      visFlags[i] = 0;
      continue;
    }
    screenX[i] = x;
    screenY[i] = y;
    visFlags[i] = 1;
  }
}

/* ---------- Canvas Drawing Helpers ---------- */

function drawSpherePolyline(
  ctx: CanvasRenderingContext2D,
  points: Vec3[],
  camera: Camera,
  metrics: ViewportMetrics,
  closed: boolean,
): void {
  const maxJump = Math.max(metrics.width, metrics.height) * 0.75;
  const total = closed ? points.length + 1 : points.length;
  let penDown = false;
  let prevX = 0;
  let prevY = 0;

  ctx.beginPath();
  for (let i = 0; i < total; i += 1) {
    const sample = points[i % points.length];
    const proj = projectSphereToScreen(sample, camera, metrics);
    if (!proj.visible) {
      penDown = false;
      continue;
    }
    if (penDown && Math.hypot(proj.x - prevX, proj.y - prevY) > maxJump) {
      penDown = false;
    }
    if (penDown) ctx.lineTo(proj.x, proj.y);
    else ctx.moveTo(proj.x, proj.y);
    prevX = proj.x;
    prevY = proj.y;
    penDown = true;
  }
  ctx.stroke();
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

type DragState =
  | { kind: 'pan'; startX: number; startY: number; lastX: number; lastY: number; moved: boolean }
  | {
      kind: 'card';
      index: number;
      id: string;
      offsetX: number;
      offsetY: number;
      startCamera: Camera;
      a: number;
      b: number;
      moved: boolean;
    }
  | {
      kind: 'anchor';
      id: string;
      agent: AgentAnchor;
      offsetX: number;
      offsetY: number;
      startCamera: Camera;
      a: number;
      b: number;
      moved: boolean;
    };

export const SphereCanvas = forwardRef<SphereCanvasHandle, SphereCanvasProps>(function SphereCanvas(
  props,
  ref,
) {
  const canvasElRef = useRef<HTMLCanvasElement | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  // Imperative camera & interaction state (never triggers React renders during motion).
  const cameraRef = useRef<Camera>(createInitialCamera());
  const cameraVersionRef = useRef(0);
  const fullProjectedVersionRef = useRef(-1);
  const movingRef = useRef(false);
  const wheelMovingRef = useRef(false);
  const wheelTimerRef = useRef<number | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const hoverIndexRef = useRef<number>(-1);
  const hoverAnchorIdRef = useRef<string | null>(null);
  const lastHoverTimeRef = useRef<number>(0);

  // Coalesced input accumulators for rAF loop.
  const pendingPanDxRef = useRef(0);
  const pendingPanDyRef = useRef(0);
  const pendingWheelDeltaRef = useRef(0);
  const pendingWheelPosRef = useRef<{ x: number; y: number } | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const needsDrawRef = useRef(false);

  // Reusable density grid for zero-overdraw fine LOD rendering.
  const densityGridRef = useRef<{
    cols: number;
    rows: number;
    counts: Uint16Array;
    sampleIdx: Int32Array;
  }>({
    cols: 0,
    rows: 0,
    counts: new Uint16Array(0),
    sampleIdx: new Int32Array(0),
  });

  // Reusable flat sphere buffers.
  const buffersRef = useRef<FieldBuffers | null>(null);

  // Rebuild sphere buffers only when texts or mapped dimensions change.
  const rebuildBuffers = () => {
    const p = propsRef.current;
    buffersRef.current = buildFieldBuffers(p.texts, p.dimX.id, p.dimY.id);
    fullProjectedVersionRef.current = -1;
    hoverIndexRef.current = -1;
  };

  const ensureFullProjection = () => {
    const buf = buffersRef.current;
    if (!buf) return;
    if (fullProjectedVersionRef.current === cameraVersionRef.current) return;
    projectIndicesInPlace(buf, null, cameraRef.current, propsRef.current.metrics);
    fullProjectedVersionRef.current = cameraVersionRef.current;
  };

  const drawFrame = () => {
    const canvas = canvasElRef.current;
    const buf = buffersRef.current;
    if (!canvas || !buf) return;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    const p = propsRef.current;
    const { metrics, dimX, dimY, texts, agents, dimensions } = p;
    const camera = cameraRef.current;
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const backingW = Math.max(1, Math.round(metrics.width * dpr));
    const backingH = Math.max(1, Math.round(metrics.height * dpr));
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0b0e0e';
    ctx.fillRect(0, 0, metrics.width, metrics.height);

    const isMoving =
      movingRef.current || wheelMovingRef.current || p.rotationDirection !== null;
    const useFineLod =
      !isMoving &&
      (camera.zoom >= DETAIL_ZOOM_THRESHOLD || buf.count <= FINE_FULL_DIRECT_LIMIT);

    // 1. Draw Riemann sphere grid (replaces 104-path SVG MapChart).
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(196, 212, 204, 0.08)';
    ctx.lineWidth = 0.85;
    for (let i = 0; i < DIAGONAL_CIRCLES.length; i += 1) {
      drawSpherePolyline(ctx, DIAGONAL_CIRCLES[i], camera, metrics, true);
    }

    for (let i = 0; i < RING_SAMPLES.length; i += 1) {
      const ring = RING_SAMPLES[i];
      ctx.strokeStyle = ring.equator
        ? 'rgba(196, 212, 204, 0.17)'
        : 'rgba(196, 212, 204, 0.085)';
      ctx.lineWidth = ring.equator ? 1 : 0.85;
      ctx.setLineDash(ring.equator ? [] : [3, 5]);
      drawSpherePolyline(ctx, ring.points, camera, metrics, true);
    }
    ctx.setLineDash([]);

    ctx.lineWidth = 1.8;
    for (let r = 0; r < AXIS_RAYS.length; r += 1) {
      const bands = AXIS_RAYS[r];
      for (let b = 0; b < bands.length; b += 1) {
        ctx.strokeStyle = bands[b].stroke;
        drawSpherePolyline(ctx, bands[b].slice, camera, metrics, false);
      }
    }

    const inScreen = (x: number, y: number) =>
      x >= 10 && x <= metrics.width - 10 && y >= 10 && y <= metrics.height - 10;

    // Origin pole (±large)
    const origin = projectSphereToScreen(ORIGIN_POLE, camera, metrics);
    if (origin.visible && inScreen(origin.x, origin.y)) {
      ctx.strokeStyle = 'rgba(222, 234, 228, 0.52)';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(origin.x - 8, origin.y);
      ctx.lineTo(origin.x + 8, origin.y);
      ctx.moveTo(origin.x, origin.y - 8);
      ctx.lineTo(origin.x, origin.y + 8);
      ctx.stroke();
      ctx.font = '500 14px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      ctx.fillStyle = 'rgba(202, 216, 209, 0.72)';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('原点 (±大数)', origin.x + 12, origin.y);
    }

    // Infinity pole (0, 0)
    const infinity = projectSphereToScreen(INFINITY_POLE, camera, metrics);
    if (infinity.visible && inScreen(infinity.x, infinity.y)) {
      const infCount = buf.infinityIndices.length;
      const infText = infCount.toLocaleString();
      const badgeRadius = infCount > 0 ? Math.max(11, Math.min(22, 8 + infText.length * 2.4)) : 6;
      ctx.strokeStyle = 'rgba(222, 234, 228, 0.62)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(infinity.x, infinity.y, badgeRadius, 0, Math.PI * 2);
      ctx.stroke();
      if (infCount > 0) {
        ctx.fillStyle = 'rgba(25, 33, 31, 0.9)';
        ctx.fill();
        ctx.font = infCount > 999
          ? '600 8px ui-sans-serif, -apple-system, sans-serif'
          : '600 10.5px ui-sans-serif, -apple-system, sans-serif';
        ctx.fillStyle = '#e8f0ec';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(infText, infinity.x, infinity.y + 0.5);
      }
      ctx.font = '600 14.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      ctx.fillStyle = 'rgba(220, 232, 226, 0.82)';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        infCount > 0 ? `∞ (0, 0) · ${infText} 篇` : '∞ (0, 0)',
        infinity.x + (infCount > 0 ? badgeRadius + 5 : 12),
        infinity.y,
      );
    }

    // Axis labels
    ctx.font = '600 13.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
    ctx.textBaseline = 'alphabetic';
    for (let i = 0; i < AXIS_UNIT_POINTS.length; i += 1) {
      const item = AXIS_UNIT_POINTS[i];
      const proj = projectSphereToScreen(item.p, camera, metrics);
      if (!proj.visible || !inScreen(proj.x, proj.y)) continue;
      const nearTop = proj.y < 112;
      const nearBottom = proj.y > metrics.height - 74;
      const centered = nearTop || nearBottom;
      const labelX = centered ? proj.x : proj.x + 10;
      const labelY = nearTop
        ? Math.max(proj.y + 46, 96)
        : nearBottom
          ? proj.y - 14
          : proj.y - 8;
      ctx.textAlign = centered ? 'center' : 'left';
      ctx.fillStyle = item.tone === 'pos' ? AXIS_POS_LABEL : AXIS_NEG_LABEL;
      const name = item.isX ? dimX.name : dimY.name;
      const suffix = item.tone === 'pos' ? '(1)' : '(-1)';
      ctx.fillText(`${item.sign}${name} ${suffix}`, labelX, labelY);
    }

    // Ring ticks
    ctx.font = '500 12px ui-sans-serif, -apple-system, sans-serif';
    ctx.fillStyle = 'rgba(182, 198, 191, 0.56)';
    ctx.textAlign = 'left';
    for (let i = 0; i < RING_TICK_POINTS.length; i += 1) {
      const tick = RING_TICK_POINTS[i];
      const proj = projectSphereToScreen(tick.p, camera, metrics);
      if (!proj.visible || !inScreen(proj.x, proj.y)) continue;
      ctx.fillText(tick.label, proj.x + 8, proj.y + 14);
    }
    ctx.restore();

    // 2. Project & Draw Knowledge Card Pixel Point Cloud (LOD)
    const { screenX, screenY, visFlags, colorIdx, isIndex } = buf;
    // Mosaic scale: tiles grow with zoom so zooming keeps the field filled
    // instead of scattering fixed-size dots across an empty canvas.
    const zoomScale = Math.max(0.25, camera.zoom / DETAIL_ZOOM_THRESHOLD);
    if (!useFineLod) {
      // Coarse LOD: project only stratified sample (<= 2,600 points), < 0.8ms!
      const coarse = buf.coarseIndices;
      projectIndicesInPlace(buf, coarse, camera, metrics);
      // Each sampled point stands in for count / sample points, so draw it
      // as a larger mosaic block whose side also scales with zoom.
      const sampleRatio = Math.sqrt(Math.max(1, buf.count / Math.max(1, coarse.length)));
      const dotSize = Math.max(1.6, 3.2 * zoomScale * sampleRatio);
      const half = dotSize * 0.5;
      ctx.globalAlpha = buf.count > COARSE_MAX_POINTS ? 0.62 : 0.86;
      for (let c = 0; c < PIXEL_COLORS.length; c += 1) {
        ctx.fillStyle = PIXEL_COLORS[c];
        for (let k = 0; k < coarse.length; k += 1) {
          const idx = coarse[k];
          if (visFlags[idx] === 0 || isIndex[idx] === 1 || colorIdx[idx] !== c) continue;
          ctx.fillRect(screenX[idx] - half, screenY[idx] - half, dotSize, dotSize);
        }
      }
      // Draw index cards slightly brighter on top
      ctx.globalAlpha = 0.92;
      ctx.fillStyle = INDEX_CARD_COLOR;
      const idxSize = dotSize + Math.max(1, dotSize * 0.22);
      const idxHalf = idxSize * 0.5;
      for (let k = 0; k < coarse.length; k += 1) {
        const idx = coarse[k];
        if (visFlags[idx] === 0 || isIndex[idx] === 0) continue;
        ctx.fillRect(screenX[idx] - idxHalf, screenY[idx] - idxHalf, idxSize, idxSize);
      }
      ctx.globalAlpha = 1;
    } else {
      // Fine Settled LOD: full projection + screen-cell deduplication (zero overdraw!)
      ensureFullProjection();
      const cols = Math.ceil(metrics.width / PIXEL_CELL_SIZE);
      const rows = Math.ceil(metrics.height / PIXEL_CELL_SIZE);
      const totalCells = cols * rows;
      const grid = densityGridRef.current;
      if (grid.cols !== cols || grid.rows !== rows) {
        grid.cols = cols;
        grid.rows = rows;
        grid.counts = new Uint16Array(totalCells);
        grid.sampleIdx = new Int32Array(totalCells);
      } else {
        grid.counts.fill(0);
      }
      const counts = grid.counts;
      const sampleIdx = grid.sampleIdx;

      for (let i = 0; i < buf.count; i += 1) {
        if (visFlags[i] === 0) continue;
        const gx = Math.floor(screenX[i] / PIXEL_CELL_SIZE);
        const gy = Math.floor(screenY[i] / PIXEL_CELL_SIZE);
        if (gx < 0 || gx >= cols || gy < 0 || gy >= rows) continue;
        const cell = gy * cols + gx;
        const prev = counts[cell];
        if (prev === 0) {
          counts[cell] = 1;
          sampleIdx[cell] = i;
        } else {
          if (prev < 65535) counts[cell] = prev + 1;
          if (isIndex[i] === 1 && isIndex[sampleIdx[cell]] === 0) {
            sampleIdx[cell] = i;
          }
        }
      }

      // Render deduplicated screen cells with density-weighted size & brightness.
      for (let cell = 0; cell < totalCells; cell += 1) {
        const cnt = counts[cell];
        if (cnt === 0) continue;
        const idx = sampleIdx[cell];
        const x = screenX[idx];
        const y = screenY[idx];
        const isIdxCard = isIndex[idx] === 1;
        if (cnt === 1) {
          ctx.fillStyle = isIdxCard ? INDEX_CARD_COLOR : PIXEL_COLORS[colorIdx[idx]];
          ctx.globalAlpha = isIdxCard ? 0.96 : 0.84;
          const sz = (isIdxCard ? 4.4 : 3.2) * zoomScale;
          ctx.fillRect(x - sz * 0.5, y - sz * 0.5, sz, sz);
        } else if (cnt <= 5) {
          ctx.fillStyle = isIdxCard ? INDEX_CARD_COLOR : PIXEL_COLORS[colorIdx[idx]];
          ctx.globalAlpha = 0.94;
          const sz = 4.4 * zoomScale;
          ctx.fillRect(x - sz * 0.5, y - sz * 0.5, sz, sz);
        } else {
          ctx.fillStyle = isIdxCard ? '#f0d8a8' : '#dce8e2';
          ctx.globalAlpha = 0.28;
          ctx.beginPath();
          ctx.arc(
            x,
            y,
            Math.min(7.5, 3.2 + Math.log2(cnt) * 0.85) * zoomScale,
            0,
            Math.PI * 2,
          );
          ctx.fill();
          ctx.globalAlpha = 0.95;
          const sz = 4.8 * zoomScale;
          ctx.fillRect(x - sz * 0.5, y - sz * 0.5, sz, sz);
        }
      }
      ctx.globalAlpha = 1;
    }

    // 3. Draw Selected / Highlighted / Hovered Card Ring & Label
    const specialIndices: { idx: number; kind: 'selected' | 'highlight' | 'hover' }[] = [];
    const seenSpecial = new Set<number>();
    if (p.selectedTextId) {
      const idx = buf.idToIndex.get(p.selectedTextId);
      if (idx !== undefined) {
        specialIndices.push({ idx, kind: 'selected' });
        seenSpecial.add(idx);
      }
    }
    if (p.highlightTextId && p.highlightTextId !== p.selectedTextId) {
      const idx = buf.idToIndex.get(p.highlightTextId);
      if (idx !== undefined && !seenSpecial.has(idx)) {
        specialIndices.push({ idx, kind: 'highlight' });
        seenSpecial.add(idx);
      }
    }
    if (!isMoving && hoverIndexRef.current >= 0 && !seenSpecial.has(hoverIndexRef.current)) {
      specialIndices.push({ idx: hoverIndexRef.current, kind: 'hover' });
      seenSpecial.add(hoverIndexRef.current);
    }

    const drawnLabelBoxes: { x: number; y: number; w: number; h: number }[] = [];
    const overlapsBox = (x: number, y: number, w: number, h: number) => {
      if (x < 8 || x + w > metrics.cx * 2 - 10 || y < 82 || y + h > metrics.height - 14) {
        return true;
      }
      for (let i = 0; i < drawnLabelBoxes.length; i += 1) {
        const b = drawnLabelBoxes[i];
        if (x < b.x + b.w + 6 && x + w + 6 > b.x && y < b.y + b.h + 4 && y + h + 4 > b.y) {
          return true;
        }
      }
      return false;
    };

    const drawCardLabelPill = (
      idx: number,
      x: number,
      y: number,
      emphasized: boolean,
      force: boolean,
    ) => {
      const text = texts[idx];
      if (!text) return;
      const title = truncateText(text.title || '未命名卡片', 20);
      const meta = `${dimX.name} ${formatValue(buf.as[idx])} · ${dimY.name} ${formatValue(buf.bs[idx])}`;
      ctx.font = emphasized
        ? '600 13.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif'
        : '500 12.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      const titleW = ctx.measureText(title).width;
      ctx.font = '500 11px ui-sans-serif, -apple-system, sans-serif';
      const metaW = emphasized ? ctx.measureText(meta).width : 0;
      const w = Math.min(268, Math.max(110, Math.max(titleW, metaW) + 20));
      const h = emphasized ? 42 : 26;

      let lx = x + 13;
      let ly = y - h / 2;
      if (!force && overlapsBox(lx, ly, w, h)) {
        lx = x - 13 - w;
        if (overlapsBox(lx, ly, w, h)) return;
      }
      drawnLabelBoxes.push({ x: lx, y: ly, w, h });

      ctx.fillStyle = emphasized ? 'rgba(20, 26, 25, 0.96)' : 'rgba(14, 18, 18, 0.88)';
      ctx.strokeStyle = emphasized
        ? 'rgba(226, 235, 231, 0.7)'
        : 'rgba(205, 217, 211, 0.22)';
      ctx.lineWidth = 1;
      drawRoundedRect(ctx, lx, ly, w, h, 7);
      ctx.fill();
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.font = emphasized
        ? '600 13.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif'
        : '500 12.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      ctx.fillStyle = '#f0f4f2';
      ctx.fillText(title, lx + 10, ly + (emphasized ? 6 : 6));
      if (emphasized) {
        ctx.font = '500 11px ui-sans-serif, -apple-system, sans-serif';
        ctx.fillStyle = '#aebbb4';
        ctx.fillText(meta, lx + 10, ly + 24);
      }
    };

    for (let s = 0; s < specialIndices.length; s += 1) {
      const { idx, kind } = specialIndices[s];
      const proj = projectSphereToScreen(
        { x: buf.sx[idx], y: buf.sy[idx], z: buf.sz[idx] },
        camera,
        metrics,
      );
      if (!proj.visible) continue;
      const isSelected = kind === 'selected';
      ctx.beginPath();
      ctx.arc(proj.x, proj.y, isSelected ? 7.5 : 6, 0, Math.PI * 2);
      ctx.fillStyle = isIndex[idx] === 1 ? INDEX_CARD_COLOR : PIXEL_COLORS[colorIdx[idx]];
      ctx.fill();
      ctx.lineWidth = isSelected ? 2.4 : 1.8;
      ctx.strokeStyle = isSelected ? '#eef6f2' : 'rgba(226, 235, 231, 0.82)';
      ctx.stroke();
      if (!isMoving || isSelected) {
        drawCardLabelPill(idx, proj.x, proj.y, isSelected || kind === 'hover', true);
      }
    }

    // 4. Draw Access Anchors (Agent Pins)
    const dragState = dragRef.current;
    for (let i = 0; i < agents.length; i += 1) {
      const agent = agents[i];
      const a =
        dragState && dragState.kind === 'anchor' && dragState.id === agent.id
          ? dragState.a
          : agent.a;
      const b =
        dragState && dragState.kind === 'anchor' && dragState.id === agent.id
          ? dragState.b
          : agent.b;
      const proj = projectPair(a, b, camera, metrics);
      if (!proj.visible) continue;
      if (proj.x < -30 || proj.x > metrics.width + 30 || proj.y < -30 || proj.y > metrics.height + 30) {
        continue;
      }
      const isSelected = p.selectedAgentId === agent.id;
      const isHovered = hoverAnchorIdRef.current === agent.id;

      ctx.beginPath();
      ctx.arc(proj.x, proj.y, isSelected ? 8.5 : isHovered ? 8 : 7.5, 0, Math.PI * 2);
      ctx.fillStyle = isSelected ? '#8aa39a' : '#4e635c';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#e4ece8';
      ctx.stroke();
      if (isSelected) {
        ctx.beginPath();
        ctx.arc(proj.x, proj.y, 11.5, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(226, 235, 231, 0.45)';
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }

      if (!isMoving || isSelected) {
        const aDimX = dimensions.find((d) => d.id === agent.dimX) ?? dimX;
        const aDimY = dimensions.find((d) => d.id === agent.dimY) ?? dimY;
        const nameText = agent.name;
        const pairText = `${aDimX.name} × ${aDimY.name}`;
        ctx.font = '600 13px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
        const nw = ctx.measureText(nameText).width;
        ctx.font = '500 11.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
        const pw = ctx.measureText(pairText).width;
        const w = nw + pw + 26;
        const h = 28;
        const lx = proj.x + 14;
        const ly = proj.y - h / 2;

        ctx.fillStyle = 'rgba(14, 18, 18, 0.92)';
        ctx.strokeStyle = isSelected
          ? 'rgba(216, 228, 222, 0.56)'
          : 'rgba(205, 217, 211, 0.24)';
        ctx.lineWidth = 1;
        drawRoundedRect(ctx, lx, ly, w, h, 7);
        ctx.fill();
        ctx.stroke();

        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.font = '600 13px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
        ctx.fillStyle = '#edf2ef';
        ctx.fillText(nameText, lx + 9, ly + h / 2);
        ctx.font = '500 11.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
        ctx.fillStyle = '#9aa9a2';
        ctx.fillText(pairText, lx + 16 + nw, ly + h / 2);
      }
    }

    // 6. Subtle LOD status badge in bottom-right corner of visible map area
    if (buf.count > 0) {
      const lodText = useFineLod
        ? `精细点云 · ${buf.count.toLocaleString()} 张 · ${camera.zoom.toFixed(2)}×`
        : `密度采样 · ${buf.count.toLocaleString()} 张 · ${camera.zoom.toFixed(2)}×（放大至 1.05× 自动细化）`;
      ctx.font = '500 11.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      const tw = ctx.measureText(lodText).width;
      const bw = tw + 18;
      const bh = 24;
      const bx = Math.max(14, metrics.cx * 2 - bw - 18);
      const by = metrics.height - 38;
      ctx.fillStyle = 'rgba(14, 18, 18, 0.78)';
      ctx.strokeStyle = 'rgba(205, 217, 211, 0.16)';
      ctx.lineWidth = 1;
      drawRoundedRect(ctx, bx, by, bw, bh, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#9aa9a2';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(lodText, bx + 9, by + bh / 2);
    }
  };

  const scheduleDraw = () => {
    needsDrawRef.current = true;
    if (rafIdRef.current !== null) return;
    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      const p = propsRef.current;

      // Apply coalesced pan drag
      if (pendingPanDxRef.current !== 0 || pendingPanDyRef.current !== 0) {
        const dx = pendingPanDxRef.current;
        const dy = pendingPanDyRef.current;
        pendingPanDxRef.current = 0;
        pendingPanDyRef.current = 0;
        cameraRef.current = rotateCameraByDrag(
          cameraRef.current,
          dx,
          dy,
          p.metrics.baseScale,
        );
        cameraVersionRef.current += 1;
      }

      // Apply coalesced wheel zoom (anchored at the latest cursor position)
      if (pendingWheelDeltaRef.current !== 0) {
        const delta = pendingWheelDeltaRef.current;
        pendingWheelDeltaRef.current = 0;
        const factor = Math.exp(-delta * 0.0012);
        const nextZoom = cameraRef.current.zoom * factor;
        const pos = pendingWheelPosRef.current;
        cameraRef.current = pos
          ? zoomCameraAtScreen(cameraRef.current, nextZoom, pos.x, pos.y, p.metrics)
          : { ...cameraRef.current, zoom: clampZoom(nextZoom) };
        cameraVersionRef.current += 1;
      }

      if (needsDrawRef.current) {
        needsDrawRef.current = false;
        drawFrame();
      }
    });
  };

  // Expose imperative camera methods to App without storing camera in React state.
  useImperativeHandle(
    ref,
    () => ({
      lookAt(target: Vec3, zoom?: number) {
        cameraRef.current = cameraLookingAt(target, zoom ?? cameraRef.current.zoom);
        cameraVersionRef.current += 1;
        scheduleDraw();
      },
      resetView() {
        cameraRef.current = createInitialCamera();
        cameraVersionRef.current += 1;
        scheduleDraw();
      },
      getCamera() {
        return cameraRef.current;
      },
      unprojectCenter(offsetX = 0, offsetY = 0) {
        const m = propsRef.current.metrics;
        return inversePair(m.cx + offsetX, m.cy + offsetY, cameraRef.current, m);
      },
    }),
    [],
  );

  // Rebuild sphere buffers when card list or mapped axes change.
  useEffect(() => {
    rebuildBuffers();
    scheduleDraw();
  }, [props.texts, props.dimX.id, props.dimY.id]);

  // Redraw when viewport, selection, highlight, agents, or dimension names change.
  useEffect(() => {
    fullProjectedVersionRef.current = -1;
    scheduleDraw();
  }, [
    props.metrics.width,
    props.metrics.height,
    props.metrics.cx,
    props.metrics.cy,
    props.metrics.baseScale,
    props.selectedTextId,
    props.selectedAgentId,
    props.highlightTextId,
    props.agents,
    props.dimX.name,
    props.dimY.name,
  ]);

  // Continuous slow rotation runs purely in Canvas rAF (0 React renders!).
  useEffect(() => {
    if (!props.rotationDirection) {
      scheduleDraw();
      return;
    }
    let active = true;
    let frameId = 0;
    let lastTime = performance.now();
    const radiansPerSecond = (Math.PI * 2) / SLOW_ROTATION_SECONDS;
    const dir = props.rotationDirection === 'cw' ? 1 : -1;

    const tick = (now: number) => {
      if (!active) return;
      const elapsed = now - lastTime;
      lastTime = now;
      const deltaSeconds = Math.min(0.1, Math.max(0, elapsed / 1000));
      cameraRef.current = rotateCameraByScreenRotation(
        cameraRef.current,
        radiansPerSecond * deltaSeconds * dir,
      );
      cameraVersionRef.current += 1;
      drawFrame();
      frameId = window.requestAnimationFrame(tick);
    };
    frameId = window.requestAnimationFrame(tick);
    return () => {
      active = false;
      window.cancelAnimationFrame(frameId);
      scheduleDraw();
    };
  }, [props.rotationDirection]);

  // Native non-passive wheel + pointer listeners directly on canvas element.
  useEffect(() => {
    const canvas = canvasElRef.current;
    if (!canvas) return;

    const clientToLocal = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect();
      return { x: clientX - rect.left, y: clientY - rect.top };
    };

    const hitTestAnchor = (x: number, y: number): AgentAnchor | null => {
      const p = propsRef.current;
      let best: AgentAnchor | null = null;
      let bestD2 = ANCHOR_HIT_RADIUS_PX * ANCHOR_HIT_RADIUS_PX;
      for (let i = 0; i < p.agents.length; i += 1) {
        const agent = p.agents[i];
        const proj = projectPair(agent.a, agent.b, cameraRef.current, p.metrics);
        if (!proj.visible) continue;
        const dx = proj.x - x;
        const dy = proj.y - y;
        const d2 = dx * dx + dy * dy;
        if (d2 <= bestD2) {
          bestD2 = d2;
          best = agent;
        }
      }
      return best;
    };

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const pos = clientToLocal(event.clientX, event.clientY);
      pendingWheelDeltaRef.current += event.deltaY;
      pendingWheelPosRef.current = pos;
      wheelMovingRef.current = true;
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = window.setTimeout(() => {
        wheelTimerRef.current = null;
        wheelMovingRef.current = false;
        scheduleDraw();
      }, WHEEL_SETTLE_MS);
      scheduleDraw();
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const p = propsRef.current;
      const buf = buffersRef.current;
      if (!buf) return;
      const pos = clientToLocal(event.clientX, event.clientY);

      // 1. Check AgentAnchor hit first
      const hitAnchor = hitTestAnchor(pos.x, pos.y);
      if (hitAnchor) {
        event.preventDefault();
        p.onStopRotation();
        p.onSelectAnchor(hitAnchor);
        const startProj = projectPair(
          hitAnchor.a,
          hitAnchor.b,
          cameraRef.current,
          p.metrics,
        );
        dragRef.current = {
          kind: 'anchor',
          id: hitAnchor.id,
          agent: hitAnchor,
          offsetX: startProj.x - pos.x,
          offsetY: startProj.y - pos.y,
          startCamera: { ...cameraRef.current },
          a: hitAnchor.a,
          b: hitAnchor.b,
          moved: false,
        };
        movingRef.current = true;
        document.body.classList.add('is-dragging');
        canvas.setPointerCapture(event.pointerId);
        return;
      }

      // 2. Check dragging currently selected card
      if (p.selectedTextId) {
        const selIdx = buf.idToIndex.get(p.selectedTextId);
        if (selIdx !== undefined) {
          const proj = projectSphereToScreen(
            { x: buf.sx[selIdx], y: buf.sy[selIdx], z: buf.sz[selIdx] },
            cameraRef.current,
            p.metrics,
          );
          if (proj.visible && Math.hypot(proj.x - pos.x, proj.y - pos.y) <= CLICK_RADIUS_PX) {
            event.preventDefault();
            p.onStopRotation();
            dragRef.current = {
              kind: 'card',
              index: selIdx,
              id: p.selectedTextId,
              offsetX: proj.x - pos.x,
              offsetY: proj.y - pos.y,
              startCamera: { ...cameraRef.current },
              a: buf.as[selIdx],
              b: buf.bs[selIdx],
              moved: false,
            };
            movingRef.current = true;
            document.body.classList.add('is-dragging');
            canvas.setPointerCapture(event.pointerId);
            return;
          }
        }
      }

      // 3. Otherwise pan/rotate the Riemann sphere
      dragRef.current = {
        kind: 'pan',
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        moved: false,
      };
      movingRef.current = true;
      document.body.classList.add('is-dragging');
      canvas.setPointerCapture(event.pointerId);
    };

    const onPointerMove = (event: PointerEvent) => {
      const drag = dragRef.current;
      const p = propsRef.current;
      const buf = buffersRef.current;

      if (drag) {
        if (drag.kind === 'pan') {
          if (
            !drag.moved &&
            Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 3
          ) {
            drag.moved = true;
            p.onStopRotation();
          }
          const dx = event.clientX - drag.lastX;
          const dy = event.clientY - drag.lastY;
          drag.lastX = event.clientX;
          drag.lastY = event.clientY;
          if (dx !== 0 || dy !== 0) {
            pendingPanDxRef.current += dx;
            pendingPanDyRef.current += dy;
            scheduleDraw();
          }
          return;
        }

        const pos = clientToLocal(event.clientX, event.clientY);
        const pair = inversePair(
          pos.x + drag.offsetX,
          pos.y + drag.offsetY,
          drag.startCamera,
          p.metrics,
        );
        drag.a = pair.a;
        drag.b = pair.b;
        drag.moved = true;

        if (drag.kind === 'card' && buf) {
          const i = drag.index;
          buf.as[i] = pair.a;
          buf.bs[i] = pair.b;
          const r2 = pair.a * pair.a + pair.b * pair.b;
          if (r2 < 1e-24) {
            buf.sx[i] = 0;
            buf.sy[i] = 0;
            buf.sz[i] = 1;
            buf.atInf[i] = 1;
          } else {
            const denom = 1 + r2;
            buf.sx[i] = (2 * pair.a) / denom;
            buf.sy[i] = (2 * pair.b) / denom;
            buf.sz[i] = (1 - r2) / denom;
            buf.atInf[i] = 0;
          }
          fullProjectedVersionRef.current = -1;
        }
        scheduleDraw();
        return;
      }

      // Idle hover feedback (throttled, zero React re-renders!)
      const now = performance.now();
      if (now - lastHoverTimeRef.current < HOVER_THROTTLE_MS) return;
      lastHoverTimeRef.current = now;
      if (!buf || wheelMovingRef.current || p.rotationDirection !== null) return;

      const pos = clientToLocal(event.clientX, event.clientY);
      const hoveredAnchor = hitTestAnchor(pos.x, pos.y);
      const nextAnchorId = hoveredAnchor ? hoveredAnchor.id : null;

      let nextHoverIdx = -1;
      if (!hoveredAnchor) {
        const searchIndices =
          fullProjectedVersionRef.current === cameraVersionRef.current
            ? null
            : buf.coarseIndices;
        const total = searchIndices ? searchIndices.length : buf.count;
        let bestD2 = 12 * 12;
        for (let k = 0; k < total; k += 1) {
          const idx = searchIndices ? searchIndices[k] : k;
          if (buf.visFlags[idx] === 0) continue;
          const dx = buf.screenX[idx] - pos.x;
          const dy = buf.screenY[idx] - pos.y;
          const d2 = dx * dx + dy * dy;
          if (d2 <= bestD2) {
            bestD2 = d2;
            nextHoverIdx = idx;
          }
        }
      }

      if (
        nextAnchorId !== hoverAnchorIdRef.current ||
        nextHoverIdx !== hoverIndexRef.current
      ) {
        hoverAnchorIdRef.current = nextAnchorId;
        hoverIndexRef.current = nextHoverIdx;
        canvas.style.cursor = nextAnchorId || nextHoverIdx >= 0 ? 'pointer' : 'grab';
        scheduleDraw();
      }
    };

    const finishDrag = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      movingRef.current = false;
      document.body.classList.remove('is-dragging');
      if (canvas.hasPointerCapture(event.pointerId)) {
        canvas.releasePointerCapture(event.pointerId);
      }

      const p = propsRef.current;
      const buf = buffersRef.current;

      if (drag.kind === 'anchor') {
        if (drag.moved) p.onCommitAnchorPosition(drag.id, drag.a, drag.b);
        scheduleDraw();
        return;
      }

      if (drag.kind === 'card') {
        if (drag.moved) p.onCommitCardPosition(drag.id, drag.a, drag.b);
        scheduleDraw();
        return;
      }

      // Click on canvas without drag: hit-test ∞ pole or pixel point cloud
      if (!drag.moved && buf) {
        const pos = clientToLocal(event.clientX, event.clientY);

        // Check ∞ (0,0) pole first
        if (buf.infinityIndices.length > 0) {
          const infProj = projectSphereToScreen(
            INFINITY_POLE,
            cameraRef.current,
            p.metrics,
          );
          if (infProj.visible && Math.hypot(infProj.x - pos.x, infProj.y - pos.y) <= 18) {
            if (buf.infinityIndices.length === 1) {
              p.onSelectText(p.texts[buf.infinityIndices[0]].id);
            } else {
              const ids: string[] = new Array(buf.infinityIndices.length);
              for (let i = 0; i < buf.infinityIndices.length; i += 1) {
                ids[i] = p.texts[buf.infinityIndices[i]].id;
              }
              p.onSelectCluster(ids);
            }
            scheduleDraw();
            return;
          }
        }

        // Ensure full 27k projection is current before hit-testing click
        ensureFullProjection();
        const r2Max = CLICK_RADIUS_PX * CLICK_RADIUS_PX;
        const hits: { id: string; d2: number }[] = [];
        for (let i = 0; i < buf.count; i += 1) {
          if (buf.visFlags[i] === 0) continue;
          const dx = buf.screenX[i] - pos.x;
          const dy = buf.screenY[i] - pos.y;
          const d2 = dx * dx + dy * dy;
          if (d2 <= r2Max) {
            hits.push({ id: p.texts[i].id, d2 });
          }
        }

        if (hits.length === 0) {
          p.onClearSelection();
        } else if (hits.length === 1) {
          p.onSelectText(hits[0].id);
        } else {
          hits.sort((a, b) => a.d2 - b.d2);
          p.onSelectCluster(hits.map((h) => h.id));
        }
      }

      scheduleDraw();
    };

    const onPointerLeave = () => {
      if (hoverIndexRef.current !== -1 || hoverAnchorIdRef.current !== null) {
        hoverIndexRef.current = -1;
        hoverAnchorIdRef.current = null;
        canvas.style.cursor = 'grab';
        scheduleDraw();
      }
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', finishDrag);
    canvas.addEventListener('pointercancel', finishDrag);
    canvas.addEventListener('pointerleave', onPointerLeave);

    return () => {
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', finishDrag);
      canvas.removeEventListener('pointercancel', finishDrag);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      if (rafIdRef.current !== null) window.cancelAnimationFrame(rafIdRef.current);
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
    };
  }, []);

  return (
    <canvas
      ref={canvasElRef}
      className="sphere-canvas"
      style={{ width: props.metrics.width, height: props.metrics.height }}
      aria-label="动态球极投影知识卡片点云画布"
    />
  );
});
