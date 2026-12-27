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

const CLICK_RADIUS_PX = 14;
const ANCHOR_HIT_RADIUS_PX = 18;
const SLOW_ROTATION_SECONDS = 72;
const WHEEL_SETTLE_MS = 140;
const HOVER_THROTTLE_MS = 48;
const MAX_DPR = 1.5;

const PIXEL_RGB: ReadonlyArray<[number, number, number]> = [
  [196, 208, 202],
  [203, 191, 166],
  [185, 180, 200],
  [183, 196, 181],
  [200, 177, 177],
  [170, 188, 196],
  [192, 198, 173],
  [192, 176, 192],
  [182, 192, 205],
  [196, 190, 186],
];
const INDEX_RGB: [number, number, number] = [226, 201, 151];

const PIXEL_COLORS = PIXEL_RGB.map(([r, g, b]) => `rgb(${r}, ${g}, ${b})`);
const INDEX_CARD_COLOR = `rgb(${INDEX_RGB[0]}, ${INDEX_RGB[1]}, ${INDEX_RGB[2]})`;

const IS_LITTLE_ENDIAN =
  typeof Uint32Array !== 'undefined' &&
  new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

function packRgba(r: number, g: number, b: number, a: number): number {
  const cr = Math.max(0, Math.min(255, r | 0));
  const cg = Math.max(0, Math.min(255, g | 0));
  const cb = Math.max(0, Math.min(255, b | 0));
  const ca = Math.max(0, Math.min(255, a | 0));
  if (IS_LITTLE_ENDIAN) {
    return ((ca << 24) | (cb << 16) | (cg << 8) | cr) >>> 0;
  }
  return ((cr << 24) | (cg << 16) | (cb << 8) | ca) >>> 0;
}

// Precomputed 32-bit packed colors for 3 density tiers (single, medium 2-4, dense 5+)
const PACKED_SINGLE = PIXEL_RGB.map(([r, g, b]) => packRgba(r, g, b, 214));
const PACKED_MEDIUM = PIXEL_RGB.map(([r, g, b]) =>
  packRgba(Math.min(255, r + 18), Math.min(255, g + 18), Math.min(255, b + 18), 240),
);
const PACKED_DENSE = PIXEL_RGB.map(([r, g, b]) =>
  packRgba(Math.min(255, r + 38), Math.min(255, g + 38), Math.min(255, b + 38), 255),
);
const PACKED_INDEX_SINGLE = packRgba(INDEX_RGB[0], INDEX_RGB[1], INDEX_RGB[2], 242);
const PACKED_INDEX_DENSE = packRgba(244, 224, 178, 255);

const CSS_MEDIUM = PIXEL_RGB.map(
  ([r, g, b]) =>
    `rgba(${Math.min(255, r + 18)}, ${Math.min(255, g + 18)}, ${Math.min(255, b + 18)}, 0.94)`,
);
const CSS_DENSE = PIXEL_RGB.map(
  ([r, g, b]) =>
    `rgb(${Math.min(255, r + 36)}, ${Math.min(255, g + 36)}, ${Math.min(255, b + 36)})`,
);

/**
 * Mosaic tile size in CSS pixels as a smooth sub-linear function of zoom.
 * Inter-point spacing grows ~ zoom^1.0 while tile size grows ~ zoom^0.55, so
 * zooming in scales tiles up cleanly like a mosaic AND separates close points.
 */
function computeMosaicTilePx(zoom: number): number {
  const scaled = 2.6 * Math.pow(Math.max(0.2, zoom) / 0.55, 0.55);
  return Math.max(2, Math.min(28, Math.round(scaled)));
}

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
  return hash % PIXEL_RGB.length;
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
  /** Reused projection output buffers (always full 27k on every frame). */
  screenX: Float32Array;
  screenY: Float32Array;
  visFlags: Uint8Array;
  idToIndex: Map<string, number>;
};

type MosaicState = {
  cols: number;
  rows: number;
  tilePx: number;
  counts: Uint16Array;
  sampleIdx: Int32Array;
  activeCells: Int32Array;
  activeCount: number;
  offscreen: HTMLCanvasElement | null;
  offCtx: CanvasRenderingContext2D | null;
  imageData: ImageData | null;
  pixels32: Uint32Array | null;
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
      }
    }
    colorIdx[i] = colorIndexForId(text.id);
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
    screenX: new Float32Array(n),
    screenY: new Float32Array(n),
    visFlags: new Uint8Array(n),
    idToIndex,
  };
}

/**
 * In-place zero-allocation projection of ALL active non-infinity points.
 * For 27,370 points in Float32Array this takes ~0.8ms in V8.
 */
function projectAllInPlace(
  buf: FieldBuffers,
  camera: Camera,
  metrics: ViewportMetrics,
): void {
  const { sx, sy, sz, atInf, screenX, screenY, visFlags, count } = buf;
  const qw = camera.q.w;
  const qx = camera.q.x;
  const qy = camera.q.y;
  const qz = camera.q.z;
  const focal = metrics.baseScale * camera.zoom;
  const cx = metrics.cx;
  const cy = metrics.cy;
  const maxX = metrics.width;
  const maxY = metrics.height;

  for (let i = 0; i < count; i += 1) {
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
    if (x < 0 || x >= maxX || y < 0 || y >= maxY) {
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

function compactTileCount(cnt: number): string {
  if (cnt >= 1000) return `${(cnt / 1000).toFixed(1)}k`;
  return String(cnt);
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

  // Reusable unified mosaic state (runs identically during drag, zoom, rotate, and idle).
  const mosaicRef = useRef<MosaicState>({
    cols: 0,
    rows: 0,
    tilePx: 3,
    counts: new Uint16Array(0),
    sampleIdx: new Int32Array(0),
    activeCells: new Int32Array(0),
    activeCount: 0,
    offscreen: null,
    offCtx: null,
    imageData: null,
    pixels32: null,
  });

  // Reusable flat sphere buffers.
  const buffersRef = useRef<FieldBuffers | null>(null);

  const rebuildBuffers = () => {
    const p = propsRef.current;
    buffersRef.current = buildFieldBuffers(p.texts, p.dimX.id, p.dimY.id);
    hoverIndexRef.current = -1;
  };

  const ensureMosaicGrid = (width: number, height: number, tilePx: number): MosaicState => {
    const cols = Math.max(1, Math.ceil(width / tilePx));
    const rows = Math.max(1, Math.ceil(height / tilePx));
    const totalCells = cols * rows;
    const m = mosaicRef.current;

    if (m.cols !== cols || m.rows !== rows) {
      m.cols = cols;
      m.rows = rows;
      m.tilePx = tilePx;
      m.counts = new Uint16Array(totalCells);
      m.sampleIdx = new Int32Array(totalCells);
      m.activeCells = new Int32Array(totalCells);
      m.activeCount = 0;

      if (!m.offscreen) {
        m.offscreen = document.createElement('canvas');
      }
      m.offscreen.width = cols;
      m.offscreen.height = rows;
      m.offCtx = m.offscreen.getContext('2d');
      if (m.offCtx) {
        m.imageData = m.offCtx.createImageData(cols, rows);
        m.pixels32 = new Uint32Array(m.imageData.data.buffer);
      }
    } else {
      m.tilePx = tilePx;
      // Sparse O(activeCount) clear — zero full-array fill!
      const { counts, activeCells, activeCount, pixels32 } = m;
      if (pixels32) {
        for (let k = 0; k < activeCount; k += 1) {
          const cell = activeCells[k];
          counts[cell] = 0;
          pixels32[cell] = 0;
        }
      } else {
        for (let k = 0; k < activeCount; k += 1) {
          counts[activeCells[k]] = 0;
        }
      }
      m.activeCount = 0;
    }
    return m;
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

    // 1. Draw Riemann sphere grid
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

    // Infinity pole (0, 0) — full exact count, never truncated to 999+
    const infinity = projectSphereToScreen(INFINITY_POLE, camera, metrics);
    if (infinity.visible && inScreen(infinity.x, infinity.y)) {
      const infCount = buf.infinityIndices.length;
      const infText = infCount.toLocaleString();
      const badgeRadius = infCount > 0 ? Math.max(11, Math.min(24, 8 + infText.length * 2.4)) : 6;
      ctx.strokeStyle = 'rgba(222, 234, 228, 0.62)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(infinity.x, infinity.y, badgeRadius, 0, Math.PI * 2);
      ctx.stroke();
      if (infCount > 0) {
        ctx.fillStyle = 'rgba(25, 33, 31, 0.9)';
        ctx.fill();
        ctx.font = infCount > 999
          ? '600 8.5px ui-sans-serif, -apple-system, sans-serif'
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

    // 2. Unified Full-27k Zoom-Responsive Mosaic Field (identical during drag, zoom & idle!)
    const tilePx = computeMosaicTilePx(camera.zoom);
    projectAllInPlace(buf, camera, metrics);

    const mosaic = ensureMosaicGrid(metrics.width, metrics.height, tilePx);
    const { cols, counts, sampleIdx, activeCells } = mosaic;
    const { screenX, screenY, visFlags, colorIdx, isIndex, count } = buf;
    let activeCount = 0;

    for (let i = 0; i < count; i += 1) {
      if (visFlags[i] === 0) continue;
      const gx = (screenX[i] / tilePx) | 0;
      const gy = (screenY[i] / tilePx) | 0;
      const cell = gy * cols + gx;
      const prev = counts[cell];
      if (prev === 0) {
        counts[cell] = 1;
        sampleIdx[cell] = i;
        activeCells[activeCount] = cell;
        activeCount += 1;
      } else {
        if (prev < 65535) counts[cell] = prev + 1;
        if (isIndex[i] === 1 && isIndex[sampleIdx[cell]] === 0) {
          sampleIdx[cell] = i;
        }
      }
    }
    mosaic.activeCount = activeCount;

    if (tilePx <= 6 && mosaic.offscreen && mosaic.offCtx && mosaic.imageData && mosaic.pixels32) {
      // Ultra-fast Uint32Array mosaic blit (~0.25ms for all 27k cards!)
      const pixels32 = mosaic.pixels32;
      for (let k = 0; k < activeCount; k += 1) {
        const cell = activeCells[k];
        const cnt = counts[cell];
        const idx = sampleIdx[cell];
        if (isIndex[idx] === 1) {
          pixels32[cell] = cnt > 1 ? PACKED_INDEX_DENSE : PACKED_INDEX_SINGLE;
        } else if (cnt === 1) {
          pixels32[cell] = PACKED_SINGLE[colorIdx[idx]];
        } else if (cnt <= 4) {
          pixels32[cell] = PACKED_MEDIUM[colorIdx[idx]];
        } else {
          pixels32[cell] = PACKED_DENSE[colorIdx[idx]];
        }
      }
      mosaic.offCtx.putImageData(mosaic.imageData, 0, 0);
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(mosaic.offscreen, 0, 0, mosaic.cols * tilePx, mosaic.rows * tilePx);
      ctx.restore();
    } else {
      // Zoomed-in crisp mosaic tiles with 1px grout seam at exact same grid coordinates
      const drawSize = Math.max(1, tilePx - 1);
      const showCounts = tilePx >= 15;
      if (showCounts) {
        ctx.font = `600 ${Math.min(11, Math.max(8, Math.floor(tilePx * 0.42)))}px ui-sans-serif, -apple-system, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
      }
      for (let k = 0; k < activeCount; k += 1) {
        const cell = activeCells[k];
        const cnt = counts[cell];
        const idx = sampleIdx[cell];
        const gx = cell % cols;
        const gy = (cell - gx) / cols;
        const rx = gx * tilePx + 0.5;
        const ry = gy * tilePx + 0.5;
        if (isIndex[idx] === 1) {
          ctx.fillStyle = cnt > 1 ? '#f4e0b2' : INDEX_CARD_COLOR;
        } else if (cnt === 1) {
          ctx.fillStyle = PIXEL_COLORS[colorIdx[idx]];
        } else if (cnt <= 4) {
          ctx.fillStyle = CSS_MEDIUM[colorIdx[idx]];
        } else {
          ctx.fillStyle = CSS_DENSE[colorIdx[idx]];
        }
        ctx.fillRect(rx, ry, drawSize, drawSize);
        if (showCounts && cnt > 1) {
          ctx.fillStyle = '#0b0e0e';
          ctx.fillText(compactTileCount(cnt), rx + drawSize * 0.5, ry + drawSize * 0.5 + 0.5);
        }
      }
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

    const drawCardLabelPill = (
      idx: number,
      x: number,
      y: number,
      emphasized: boolean,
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
      const ly = Math.max(82, Math.min(metrics.height - h - 14, y - h / 2));
      if (lx + w > metrics.cx * 2 - 10) {
        lx = Math.max(8, x - 13 - w);
      }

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
      ctx.fillText(title, lx + 10, ly + 6);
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
      const ringRadius = Math.max(isSelected ? 7.5 : 6, tilePx * 0.52);
      ctx.beginPath();
      ctx.arc(proj.x, proj.y, ringRadius, 0, Math.PI * 2);
      ctx.fillStyle = isIndex[idx] === 1 ? INDEX_CARD_COLOR : PIXEL_COLORS[colorIdx[idx]];
      ctx.fill();
      ctx.lineWidth = isSelected ? 2.4 : 1.8;
      ctx.strokeStyle = isSelected ? '#eef6f2' : 'rgba(226, 235, 231, 0.82)';
      ctx.stroke();
      if (!isMoving || isSelected) {
        drawCardLabelPill(idx, proj.x, proj.y, isSelected || kind === 'hover');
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

    // 5. Compact status badge in bottom-right corner of visible map area
    if (buf.count > 0) {
      const lodText = `马赛克点云 · ${buf.count.toLocaleString()} 张 · ${tilePx}px · ${camera.zoom.toFixed(2)}×`;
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
      }

      if (needsDrawRef.current) {
        needsDrawRef.current = false;
        drawFrame();
      }
    });
  };

  useImperativeHandle(
    ref,
    () => ({
      lookAt(target: Vec3, zoom?: number) {
        cameraRef.current = cameraLookingAt(target, zoom ?? cameraRef.current.zoom);
        scheduleDraw();
      },
      resetView() {
        cameraRef.current = createInitialCamera();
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
          const hitR = Math.max(CLICK_RADIUS_PX, mosaicRef.current.tilePx * 0.75);
          if (proj.visible && Math.hypot(proj.x - pos.x, proj.y - pos.y) <= hitR) {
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
        }
        scheduleDraw();
        return;
      }

      // O(1) idle hover using live mosaic grid (checks at most 9 cells, never scans 27k!)
      const now = performance.now();
      if (now - lastHoverTimeRef.current < HOVER_THROTTLE_MS) return;
      lastHoverTimeRef.current = now;
      if (!buf || wheelMovingRef.current || p.rotationDirection !== null) return;

      const pos = clientToLocal(event.clientX, event.clientY);
      const hoveredAnchor = hitTestAnchor(pos.x, pos.y);
      const nextAnchorId = hoveredAnchor ? hoveredAnchor.id : null;

      let nextHoverIdx = -1;
      if (!hoveredAnchor) {
        const m = mosaicRef.current;
        if (m.cols > 0 && m.rows > 0) {
          const gx0 = (pos.x / m.tilePx) | 0;
          const gy0 = (pos.y / m.tilePx) | 0;
          const maxR = Math.max(12, m.tilePx * 0.85);
          let bestD2 = maxR * maxR;
          for (let dy = -1; dy <= 1; dy += 1) {
            const gy = gy0 + dy;
            if (gy < 0 || gy >= m.rows) continue;
            const rowOff = gy * m.cols;
            for (let dx = -1; dx <= 1; dx += 1) {
              const gx = gx0 + dx;
              if (gx < 0 || gx >= m.cols) continue;
              const cell = rowOff + gx;
              if (m.counts[cell] === 0) continue;
              const idx = m.sampleIdx[cell];
              const ddx = buf.screenX[idx] - pos.x;
              const ddy = buf.screenY[idx] - pos.y;
              const d2 = ddx * ddx + ddy * ddy;
              if (d2 <= bestD2) {
                bestD2 = d2;
                nextHoverIdx = idx;
              }
            }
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

      // Click on canvas without drag: hit-test ∞ pole or full projected point cloud
      if (!drag.moved && buf) {
        const pos = clientToLocal(event.clientX, event.clientY);

        // Check ∞ (0,0) pole first
        if (buf.infinityIndices.length > 0) {
          const infProj = projectSphereToScreen(
            INFINITY_POLE,
            cameraRef.current,
            p.metrics,
          );
          if (infProj.visible && Math.hypot(infProj.x - pos.x, infProj.y - pos.y) <= 22) {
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

        const hitRadius = Math.max(CLICK_RADIUS_PX, mosaicRef.current.tilePx * 0.85);
        const r2Max = hitRadius * hitRadius;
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
      aria-label="动态球极投影知识卡片马赛克点云画布"
    />
  );
});
