import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  Check,
  Compass,
  Copy,
  Layers,
  MapPin,
  Maximize2,
  Plus,
  RotateCcw,
  RotateCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  applyCanvasDiff,
  fetchCanvasState,
  searchCards,
  type RemoteCard,
} from './api';
import { diffCanvasState, hasCanvasDiff } from './sync';
import {
  addDimensionToState,
  BACK_POLE_CLIP_Z,
  BASE_FOCAL_SCALE,
  CARD_SUMMARY_MAX_LENGTH,
  cameraLookingAt,
  clampZoom,
  computeAnchorRecall,
  createAgentAnchor,
  createDefaultState,
  createEmptyText,
  createInitialCamera,
  dimensionColorAt,
  ensureDistinctPair,
  formatValue,
  getValue,
  inversePair,
  markerColorForText,
  normalizeState,
  pairToSphere,
  projectPair,
  projectPairField,
  projectSphereToScreen,
  rotateCameraByDrag,
  rotateCameraByScreenRotation,
  roundValue,
  type AgentAnchor,
  type Camera,
  type CanvasState,
  type Dimension,
  type Selection,
  type TextItem,
  type TextMapPoint,
  type Vec3,
  type ViewportMetrics,
} from './model';

function computeViewportMetrics(width: number, height: number): ViewportMetrics {
  const safeW = Math.max(320, width);
  const safeH = Math.max(320, height);
  const desktopInspectorInset = safeW > 1280 ? 448 : safeW > 1100 ? 404 : safeW > 820 ? 368 : 0;
  const visibleW = Math.max(300, safeW - desktopInspectorInset);
  const visibleH = safeW <= 820 ? Math.max(240, safeH - Math.min(safeH * 0.46, 420) - 20) : safeH;
  const cx = visibleW / 2;
  const cy = visibleH / 2 + 10;
  const baseScale = Math.min(BASE_FOCAL_SCALE, Math.min(visibleW, visibleH) * 0.48);
  return { width: safeW, height: safeH, cx, cy, baseScale };
}

function EditableNumber({
  value,
  onChange,
  ariaLabel,
}: {
  value: number;
  onChange: (value: number) => void;
  ariaLabel: string;
}) {
  const [draft, setDraft] = useState<string>(() => String(roundValue(value)));
  const committedRef = useRef<number>(roundValue(value));

  useEffect(() => {
    const next = roundValue(value);
    if (next !== committedRef.current) {
      committedRef.current = next;
      setDraft(String(next));
    }
  }, [value]);

  const handleChange = (raw: string) => {
    setDraft(raw);
    if (raw.trim() === '' || raw === '-' || raw === '.' || raw === '-.') return;
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      const rounded = roundValue(parsed);
      committedRef.current = rounded;
      onChange(rounded);
    }
  };

  const handleBlur = () => {
    const parsed = Number(draft);
    if (draft.trim() === '' || !Number.isFinite(parsed)) {
      const next = roundValue(value);
      committedRef.current = next;
      setDraft(String(next));
      return;
    }
    const next = roundValue(parsed);
    committedRef.current = next;
    setDraft(String(next));
    if (next !== roundValue(value)) onChange(next);
  };

  return (
    <input
      className="num-input"
      type="text"
      inputMode="decimal"
      spellCheck={false}
      aria-label={ariaLabel}
      value={draft}
      onChange={(event) => handleChange(event.target.value)}
      onBlur={handleBlur}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
      }}
    />
  );
}

/* ---------- collision-free label placement on the map ---------- */

type LabelOffset = { dx: number; dy: number };
type LabelBox = { key?: string; x: number; y: number; w: number; h: number; _visit?: number };
type LabelItem = {
  key: string;
  kind: 'text' | 'anchor' | 'cluster';
  x: number;
  y: number;
  w: number;
  h: number;
  /** Lower numbers are placed first. */
  priority?: number;
};

type MarkerPointView = Pick<TextMapPoint, 'a' | 'b' | 'x' | 'y' | 'visible' | 'atInfinity'>;

const CLUSTER_RADIUS = 34;
const MAX_MAP_MARKERS = 120;
const MAX_MAP_LABELS = 240;
const MAP_MARKER_MARGIN = 48;
const LABEL_INDEX_CELL = 88;
const MAX_CLUSTER_LIST_ROWS = 60;
const SLOW_ROTATION_SECONDS = 72;
const ROTATION_FRAME_MS = 1000 / 30;
type RotationDirection = 'cw' | 'ccw';

const CJK_CHAR = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

function estimateLineWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const ch of text) {
    if (CJK_CHAR.test(ch)) width += fontSize;
    else if (ch === ' ') width += fontSize * 0.32;
    else width += fontSize * 0.58;
  }
  return width;
}

function estimateTextLabelWidth(text: TextItem, point: MarkerPointView, dimX: Dimension, dimY: Dimension): number {
  const titleWidth = estimateLineWidth(text.title || '未命名卡片', 17);
  const meta = `${dimX.name} ${formatValue(point.a)} · ${dimY.name} ${formatValue(point.b)}${point.atInfinity ? ' · ∞' : ''}`;
  const metaWidth = estimateLineWidth(meta, 13.5);
  return Math.min(310, Math.max(156, Math.max(titleWidth, metaWidth) + 26));
}

function estimateAnchorLabelWidth(agent: AgentAnchor, dimX: Dimension, dimY: Dimension): number {
  const nameWidth = estimateLineWidth(agent.name, 15);
  const pairWidth = estimateLineWidth(`${dimX.name} × ${dimY.name}`, 12.5);
  return Math.min(286, Math.max(156, nameWidth + pairWidth + 36));
}

function clusterLabelCopy(count: number, atInfinity: boolean, selectedTitle?: string | null) {
  const title = selectedTitle
    ? `已选：${selectedTitle}`
    : atInfinity
      ? `∞ 折叠 · ${count} 张`
      : `折叠 · ${count} 张`;
  const meta = `屏幕拥挤合并，点击展开`;
  return { title, meta };
}

function estimateClusterLabelWidth(count: number, atInfinity: boolean, selectedTitle?: string | null): number {
  const { title, meta } = clusterLabelCopy(count, atInfinity, selectedTitle);
  const titleWidth = estimateLineWidth(title, 16);
  const metaWidth = estimateLineWidth(meta, 12.5);
  return Math.min(292, Math.max(150, Math.max(titleWidth, metaWidth) + 26));
}

function isWithinMarkerBounds(x: number, y: number, metrics: ViewportMetrics): boolean {
  return (
    x >= -MAP_MARKER_MARGIN &&
    x <= metrics.width + MAP_MARKER_MARGIN &&
    y >= -MAP_MARKER_MARGIN &&
    y <= metrics.height + MAP_MARKER_MARGIN
  );
}

function clampNum(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

type FrozenCluster = {
  key: string;
  ids: string[];
  atInfinity: boolean;
  singleIndex: number;
  cx: number;
  cy: number;
  cz: number;
};

type FastClusters = {
  count: number;
  centerX: Float64Array;
  centerY: Float64Array;
  counts: Int32Array;
  infinityCounts: Int32Array;
  firstIndex: Int32Array;
  assignment: Int32Array;
};

/** Greedy screen-space clustering over flat projection arrays (no per-point objects). */
function clusterProjectedFast(
  xs: Float64Array,
  ys: Float64Array,
  flags: Uint8Array,
  radiusPx: number,
  metrics: ViewportMetrics,
): FastClusters {
  const n = xs.length;
  const radius = Math.max(1, radiusPx);
  const radius2 = radius * radius;
  const cell = radius;
  const buckets = new Map<number, number[]>();
  const centerX = new Float64Array(n);
  const centerY = new Float64Array(n);
  const counts = new Int32Array(n);
  const infinityCounts = new Int32Array(n);
  const firstIndex = new Int32Array(n);
  const assignment = new Int32Array(n);
  assignment.fill(-1);
  let count = 0;
  const key = (cx: number, cy: number) => (cx + 4096) * 8192 + (cy + 4096);

  for (let i = 0; i < n; i += 1) {
    if ((flags[i] & 1) === 0) continue;
    const x = xs[i];
    const y = ys[i];
    if (
      x < -MAP_MARKER_MARGIN ||
      x > metrics.width + MAP_MARKER_MARGIN ||
      y < -MAP_MARKER_MARGIN ||
      y > metrics.height + MAP_MARKER_MARGIN
    ) continue;
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    let best = -1;
    let bestD2 = radius2;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const bucket = buckets.get(key(cx + dx, cy + dy));
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const k = bucket[bi];
          const ddx = centerX[k] - x;
          const ddy = centerY[k] - y;
          const d2 = ddx * ddx + ddy * ddy;
          if (d2 <= bestD2) {
            bestD2 = d2;
            best = k;
          }
        }
      }
    }
    if (best >= 0) {
      assignment[i] = best;
      counts[best] += 1;
      // Keep the marker at the running centroid of its members.
      centerX[best] += (x - centerX[best]) / counts[best];
      centerY[best] += (y - centerY[best]) / counts[best];
      if ((flags[i] & 2) !== 0) infinityCounts[best] += 1;
    } else {
      const k = count;
      count += 1;
      centerX[k] = x;
      centerY[k] = y;
      firstIndex[k] = i;
      counts[k] = 1;
      infinityCounts[k] = (flags[i] & 2) !== 0 ? 1 : 0;
      assignment[i] = k;
      const bucketKey = key(cx, cy);
      const bucket = buckets.get(bucketKey);
      if (bucket) bucket.push(k);
      else buckets.set(bucketKey, [k]);
    }
  }
  return { count, centerX, centerY, counts, infinityCounts, firstIndex, assignment };
}

class LabelSpatialIndex {
  private readonly cell: number;
  private readonly buckets = new Map<string, LabelBox[]>();
  private visit = 0;

  constructor(cell: number) {
    this.cell = cell;
  }

  insert(box: LabelBox): void {
    const x0 = Math.floor(box.x / this.cell);
    const x1 = Math.floor((box.x + box.w) / this.cell);
    const y0 = Math.floor(box.y / this.cell);
    const y1 = Math.floor((box.y + box.h) / this.cell);
    for (let cx = x0; cx <= x1; cx += 1) {
      for (let cy = y0; cy <= y1; cy += 1) {
        const key = `${cx},${cy}`;
        const bucket = this.buckets.get(key);
        if (bucket) bucket.push(box);
        else this.buckets.set(key, [box]);
      }
    }
  }

  forEachNear(rect: LabelBox, callback: (box: LabelBox) => void): void {
    this.visit += 1;
    const stamp = this.visit;
    const x0 = Math.floor(rect.x / this.cell);
    const x1 = Math.floor((rect.x + rect.w) / this.cell);
    const y0 = Math.floor(rect.y / this.cell);
    const y1 = Math.floor((rect.y + rect.h) / this.cell);
    for (let cx = x0; cx <= x1; cx += 1) {
      for (let cy = y0; cy <= y1; cy += 1) {
        const bucket = this.buckets.get(`${cx},${cy}`);
        if (!bucket) continue;
        for (const box of bucket) {
          if (box._visit === stamp) continue;
          box._visit = stamp;
          callback(box);
        }
      }
    }
  }
}

function computeLabelPlacements(
  items: LabelItem[],
  metrics: ViewportMetrics,
  markerObstacles: { x: number; y: number }[] = [],
): Map<string, LabelOffset> {
  const result = new Map<string, LabelOffset>();
  const placedIndex = new LabelSpatialIndex(LABEL_INDEX_CELL);
  const pointIndex = new LabelSpatialIndex(LABEL_INDEX_CELL);
  markerObstacles.forEach((marker, index) => {
    placedIndex.insert({
      key: `marker:${index}`,
      x: marker.x - 18,
      y: marker.y - 18,
      w: 36,
      h: 36,
    });
  });
  for (const item of items) {
    pointIndex.insert({
      key: item.key,
      x: item.x - 11,
      y: item.y - 11,
      w: 22,
      h: 22,
    });
  }
  const safeRight = metrics.cx * 2 - 10;
  const safeTop = 82;
  const safeBottom = metrics.height - 14;

  const ordered = [...items].sort(
    (a, b) =>
      (a.priority ?? 5) - (b.priority ?? 5) ||
      a.y - b.y ||
      a.x - b.x,
  );
  for (const item of ordered) {
    const w = item.w;
    const h = item.h;
    const candidates: LabelOffset[] =
      item.kind === 'anchor'
        ? [
            { dx: 18, dy: -h / 2 },
            { dx: -18 - w, dy: -h / 2 },
            { dx: -w / 2, dy: 18 },
            { dx: -w / 2, dy: -h - 18 },
            { dx: 44, dy: -h - 8 },
            { dx: -44 - w, dy: -h - 8 },
            { dx: 44, dy: 8 },
            { dx: -44 - w, dy: 8 },
          ]
        : item.kind === 'cluster'
          ? [
              { dx: 22, dy: -h / 2 },
              { dx: -22 - w, dy: -h / 2 },
              { dx: -w / 2, dy: 22 },
              { dx: -w / 2, dy: -h - 22 },
              { dx: 56, dy: -h - 8 },
              { dx: -56 - w, dy: -h - 8 },
              { dx: 56, dy: 8 },
              { dx: -56 - w, dy: 8 },
            ]
          : [
              { dx: 17, dy: -30 },
              { dx: 17, dy: 14 },
              { dx: -17 - w, dy: -30 },
              { dx: -17 - w, dy: 14 },
              { dx: -w / 2, dy: -h - 20 },
              { dx: -w / 2, dy: 20 },
              { dx: 54, dy: -h / 2 },
              { dx: -54 - w, dy: -h / 2 },
              { dx: -w / 2, dy: -h - 46 },
              { dx: -w / 2, dy: 46 },
            ];

    let best = candidates[0];
    let bestCost = Number.POSITIVE_INFINITY;
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      const rect: LabelBox = {
        x: item.x + candidate.dx,
        y: item.y + candidate.dy,
        w,
        h,
      };
      let cost = index * 12;
      if (rect.x < 8) cost += 5000 + (8 - rect.x) * 30;
      if (rect.x + rect.w > safeRight) cost += 5000 + (rect.x + rect.w - safeRight) * 30;
      if (rect.y < safeTop) cost += 5000 + (safeTop - rect.y) * 30;
      if (rect.y + rect.h > safeBottom) cost += 5000 + (rect.y + rect.h - safeBottom) * 30;

      placedIndex.forEachNear(rect, (other) => {
        const overlapX = Math.min(rect.x + rect.w, other.x + other.w) - Math.max(rect.x, other.x);
        const overlapY = Math.min(rect.y + rect.h, other.y + other.h) - Math.max(rect.y, other.y);
        if (overlapX > 0 && overlapY > 0) {
          cost += 20000 + overlapX * overlapY * 5;
        }
      });
      pointIndex.forEachNear(rect, (pointBox) => {
        if (pointBox.key === item.key) return;
        const overlapX = Math.min(rect.x + rect.w, pointBox.x + pointBox.w) - Math.max(rect.x, pointBox.x);
        const overlapY = Math.min(rect.y + rect.h, pointBox.y + pointBox.h) - Math.max(rect.y, pointBox.y);
        if (overlapX > 0 && overlapY > 0) {
          cost += 1200 + overlapX * overlapY * 18;
        }
      });

      if (cost < bestCost) {
        bestCost = cost;
        best = candidate;
      }
    }

    // Ordinary crowded labels are hidden instead of drawn on top of each other.
    // Selected, hovered, open-cluster and anchor labels stay forced on top.
    if (bestCost >= 5000 && (item.priority ?? 5) >= 3) continue;

    result.set(item.key, best);
    placedIndex.insert({ key: item.key, x: item.x + best.dx, y: item.y + best.dy, w, h });
  }
  return result;
}

/* ---------- Real-time projected grid on the Riemann sphere ---------- */

const MAGNITUDE_RINGS = [0.25, 0.5, 1, 2, 4, 10];
const DIAGONAL_MERIDIANS = [Math.PI / 4, (3 * Math.PI) / 4];

function buildProjectedPath(
  points: Vec3[],
  camera: Camera,
  metrics: ViewportMetrics,
  closed: boolean,
): string {
  const parts: string[] = [];
  const maxJump = Math.max(metrics.width, metrics.height) * 0.75;
  const total = closed ? points.length + 1 : points.length;
  let penDown = false;
  let prevX = 0;
  let prevY = 0;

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
    parts.push(`${penDown ? 'L' : 'M'} ${proj.x.toFixed(1)} ${proj.y.toFixed(1)}`);
    prevX = proj.x;
    prevY = proj.y;
    penDown = true;
  }

  return parts.join(' ');
}

function sampleGreatCircle(azimuth: number, steps = 144): Vec3[] {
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

function sampleGreatCircleArc(azimuth: number, start: number, end: number, steps = 96): Vec3[] {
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

const AXIS_POS_RGB = [142, 193, 172];
const AXIS_NEG_RGB = [208, 163, 155];
const AXIS_NEUTRAL_RGB = [176, 190, 184];
const AXIS_POS_LABEL = '#a5d1be';
const AXIS_NEG_LABEL = '#dcb3aa';
const AXIS_GRADIENT_BANDS = 24;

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

function sampleMagnitudeRing(magnitude: number, steps = 120): Vec3[] {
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
  { key: 'x-pos', points: sampleGreatCircleArc(0, 0, Math.PI), tone: 'pos' as const },
  { key: 'x-neg', points: sampleGreatCircleArc(0, 0, -Math.PI), tone: 'neg' as const },
  { key: 'y-pos', points: sampleGreatCircleArc(Math.PI / 2, 0, Math.PI), tone: 'pos' as const },
  { key: 'y-neg', points: sampleGreatCircleArc(Math.PI / 2, 0, -Math.PI), tone: 'neg' as const },
];
const DIAGONAL_CIRCLES = DIAGONAL_MERIDIANS.map((angle) => sampleGreatCircle(angle, 128));
const RING_SAMPLES = MAGNITUDE_RINGS.map((m) => ({
  m,
  equator: m === 1,
  points: sampleMagnitudeRing(m, 120),
}));

const ORIGIN_POLE: Vec3 = { x: 0, y: 0, z: -1 };
const INFINITY_POLE: Vec3 = { x: 0, y: 0, z: 1 };

function MapChart({
  camera,
  metrics,
  dimX,
  dimY,
}: {
  camera: Camera;
  metrics: ViewportMetrics;
  dimX: Dimension;
  dimY: Dimension;
}) {
  const grid = useMemo(() => {
    const axisRays = AXIS_RAYS.map((ray) => {
      const points = ray.points;
      const lastIndex = points.length - 1;
      const bands: { key: string; d: string; stroke: string }[] = [];
      for (let band = 0; band < AXIS_GRADIENT_BANDS; band += 1) {
        const startIndex = Math.floor((band * lastIndex) / AXIS_GRADIENT_BANDS);
        const endIndex = Math.floor(((band + 1) * lastIndex) / AXIS_GRADIENT_BANDS);
        const slice = points.slice(startIndex, endIndex + 1);
        if (slice.length < 2) continue;
        const d = buildProjectedPath(slice, camera, metrics, false);
        if (!d) continue;
        const fraction = (band + 0.5) / AXIS_GRADIENT_BANDS;
        bands.push({
          key: `${ray.key}-${band}`,
          d,
          stroke: axisStroke(ray.tone, fraction),
        });
      }
      return bands;
    });
    const diagonals = DIAGONAL_CIRCLES.map((pts, index) => ({
      key: `diag-${index}`,
      d: buildProjectedPath(pts, camera, metrics, true),
    }));
    const rings = RING_SAMPLES.map((ring) => ({
      key: `ring-${ring.m}`,
      m: ring.m,
      equator: ring.equator,
      d: buildProjectedPath(ring.points, camera, metrics, true),
    }));

    const origin = projectSphereToScreen(ORIGIN_POLE, camera, metrics);
    const infinity = projectSphereToScreen(INFINITY_POLE, camera, metrics);

    const axisLabels = [
      { key: 'px', label: `+${dimX.name} (1)`, tone: 'pos' as const, ...projectSphereToScreen(pairToSphere(1, 0), camera, metrics) },
      { key: 'nx', label: `−${dimX.name} (-1)`, tone: 'neg' as const, ...projectSphereToScreen(pairToSphere(-1, 0), camera, metrics) },
      { key: 'py', label: `+${dimY.name} (1)`, tone: 'pos' as const, ...projectSphereToScreen(pairToSphere(0, 1), camera, metrics) },
      { key: 'ny', label: `−${dimY.name} (-1)`, tone: 'neg' as const, ...projectSphereToScreen(pairToSphere(0, -1), camera, metrics) },
    ];

    const ringTicks = [0.5, 2].map((m) => ({
      key: `tick-${m}`,
      label: `m=${m}`,
      ...projectSphereToScreen(pairToSphere(m, 0), camera, metrics),
    }));

    return { axisRays, diagonals, rings, origin, infinity, axisLabels, ringTicks };
  }, [camera, metrics, dimX.name, dimY.name]);

  const inScreen = (x: number, y: number) =>
    x >= 10 && x <= metrics.width - 10 && y >= 10 && y <= metrics.height - 10;

  return (
    <svg
      className="map-svg"
      width={metrics.width}
      height={metrics.height}
      viewBox={`0 0 ${metrics.width} ${metrics.height}`}
      aria-label="动态球极投影地图"
    >
      <g className="projection-grid">
        {grid.diagonals.map((item) => (
          <path
            key={item.key}
            d={item.d}
            fill="none"
            stroke="rgba(196, 212, 204, 0.08)"
            strokeWidth={0.85}
          />
        ))}
        {grid.rings.map((ring) => (
          <path
            key={ring.key}
            d={ring.d}
            fill="none"
            stroke={
              ring.equator
                ? 'rgba(196, 212, 204, 0.17)'
                : 'rgba(196, 212, 204, 0.085)'
            }
            strokeWidth={ring.equator ? 1 : 0.85}
            strokeDasharray={ring.equator ? undefined : '3 5'}
          />
        ))}
        {grid.axisRays.map((bands) =>
          bands.map((band) => (
            <path
              key={band.key}
              d={band.d}
              fill="none"
              stroke={band.stroke}
              strokeWidth={1.8}
              strokeLinecap="round"
            />
          )),
        )}
      </g>

      {grid.origin.visible && inScreen(grid.origin.x, grid.origin.y) && (
        <g transform={`translate(${grid.origin.x.toFixed(1)} ${grid.origin.y.toFixed(1)})`}>
          <line x1={-8} y1={0} x2={8} y2={0} stroke="rgba(222, 234, 228, 0.52)" strokeWidth={1.3} />
          <line x1={0} y1={-8} x2={0} y2={8} stroke="rgba(222, 234, 228, 0.52)" strokeWidth={1.3} />
          <text
            x={12}
            y={5}
            fontSize="15"
            fill="rgba(202, 216, 209, 0.72)"
            style={{ pointerEvents: 'none', userSelect: 'none' }}
          >
            原点 (±大数)
          </text>
        </g>
      )}

      {grid.infinity.visible && inScreen(grid.infinity.x, grid.infinity.y) && (
        <g transform={`translate(${grid.infinity.x.toFixed(1)} ${grid.infinity.y.toFixed(1)})`}>
          <circle
            cx={0}
            cy={0}
            r={6}
            fill="none"
            stroke="rgba(222, 234, 228, 0.58)"
            strokeWidth={1.4}
          />
          <text
            x={12}
            y={5}
            fontSize="16"
            fontWeight="600"
            fill="rgba(220, 232, 226, 0.82)"
            style={{ pointerEvents: 'none', userSelect: 'none' }}
          >
            ∞ (0, 0)
          </text>
        </g>
      )}

      {grid.axisLabels.map((item) => {
        if (!item.visible || !inScreen(item.x, item.y)) return null;
        const nearTop = item.y < 112;
        const nearBottom = item.y > metrics.height - 74;
        const centered = nearTop || nearBottom;
        const labelX = centered ? item.x : item.x + 10;
        const labelY = nearTop
          ? Math.max(item.y + 46, 96)
          : nearBottom
            ? item.y - 14
            : item.y - 8;
        return (
          <text
            key={item.key}
            x={labelX}
            y={labelY}
            fontSize="14.5"
            fontWeight="600"
            textAnchor={centered ? 'middle' : 'start'}
            fill={item.tone === 'pos' ? AXIS_POS_LABEL : AXIS_NEG_LABEL}
            style={{ pointerEvents: 'none', userSelect: 'none' }}
          >
            {item.label}
          </text>
        );
      })}

      {grid.ringTicks.map((item) =>
        item.visible && inScreen(item.x, item.y) ? (
          <text
            key={item.key}
            x={item.x + 8}
            y={item.y + 14}
            fontSize="12.5"
            fill="rgba(182, 198, 191, 0.56)"
            style={{ pointerEvents: 'none', userSelect: 'none' }}
          >
            {item.label}
          </text>
        ) : null,
      )}
    </svg>
  );
}

const PIXEL_CELL = 2;

/**
 * Pixel/density field with level of detail:
 * - while moving or at overview zoom: draw a coarse subsample first;
 * - once still and zoomed in: refine to every visible card at pixel resolution.
 */
function PixelFieldCanvas({
  projection,
  metrics,
  zoom,
  moving,
}: {
  projection: { xs: Float64Array; ys: Float64Array; flags: Uint8Array };
  metrics: ViewportMetrics;
  zoom: number;
  moving: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bufferRef = useRef<{
    counts: Int32Array;
    touched: Int32Array;
    touchedCount: number;
    cols: number;
    rows: number;
  } | null>(null);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = 1;
    const deviceW = Math.max(1, Math.round(metrics.width));
    const deviceH = Math.max(1, Math.round(metrics.height));
    if (canvas.width !== deviceW) canvas.width = deviceW;
    if (canvas.height !== deviceH) canvas.height = deviceH;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, deviceW, deviceH);

    const { xs, ys, flags } = projection;
    const n = xs.length;
    const refined = !moving && zoom >= 1.05;
    const cell = moving ? 4 : refined ? PIXEL_CELL : 3;
    const targetSamples = moving ? 650 : refined ? n : 2200;
    const stride = refined ? 1 : Math.max(1, Math.ceil(n / targetSamples));

    const cols = Math.ceil(metrics.width / cell);
    const rows = Math.ceil(metrics.height / cell);
    const total = cols * rows;
    let buffer = bufferRef.current;
    if (!buffer || buffer.counts.length < total) {
      buffer = {
        counts: new Int32Array(total),
        touched: new Int32Array(total),
        touchedCount: 0,
        cols,
        rows,
      };
      bufferRef.current = buffer;
    }
    const counts = buffer.counts;
    const touched = buffer.touched;
    for (let t = 0; t < buffer.touchedCount; t += 1) counts[touched[t]] = 0;
    buffer.touchedCount = 0;
    buffer.cols = cols;
    buffer.rows = rows;

    const width = metrics.width;
    const height = metrics.height;
    for (let i = 0; i < n; i += stride) {
      if ((flags[i] & 1) === 0) continue;
      const x = xs[i];
      const y = ys[i];
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      const col = Math.floor(x / cell);
      const row = Math.floor(y / cell);
      if (col < 0 || col >= cols || row < 0 || row >= rows) continue;
      const idx = row * cols + col;
      if (counts[idx] === 0) touched[buffer.touchedCount++] = idx;
      counts[idx] += 1;
    }

    ctx.scale(dpr, dpr);
    const logMax = Math.log(80);
    for (let t = 0; t < buffer.touchedCount; t += 1) {
      const idx = touched[t];
      const effectiveCount = counts[idx] * stride;
      const col = idx % cols;
      const row = (idx / cols) | 0;
      const depth = Math.min(1, Math.log(effectiveCount) / logMax);
      // Low density: muted teal. High overlap: deeper/warmer and slightly larger.
      let r: number;
      let g: number;
      let b: number;
      if (depth < 0.55) {
        const k = depth / 0.55;
        r = Math.round(108 + (176 - 108) * k);
        g = Math.round(138 + (207 - 138) * k);
        b = Math.round(127 + (195 - 127) * k);
      } else {
        const k = (depth - 0.55) / 0.45;
        r = Math.round(176 + (242 - 176) * k);
        g = Math.round(207 + (224 - 207) * k);
        b = Math.round(195 + (192 - 195) * k);
      }
      const alpha = (moving ? 0.5 : 0.55) + depth * 0.42;
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
      const size = effectiveCount >= 24 ? cell + 1 : cell;
      ctx.fillRect(col * cell, row * cell, size, size);
    }
  }, [projection, metrics, zoom, moving]);

  return (
    <canvas
      ref={canvasRef}
      className="pixel-field"
      style={{ width: metrics.width, height: metrics.height }}
      aria-hidden="true"
    />
  );
}

function TextMarkerView({
  text,
  point,
  dimX,
  dimY,
  selected,
  highlighted,
  placement,
  onPointerDown,
}: {
  text: TextItem;
  point: MarkerPointView;
  dimX: Dimension;
  dimY: Dimension;
  selected: boolean;
  highlighted: boolean;
  placement: LabelOffset | null;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>, text: TextItem) => void;
}) {
  if (!point.visible) return null;

  const color = markerColorForText(text.id);

  return (
    <div
      className={`map-text-marker${selected ? ' is-selected' : ''}${highlighted ? ' is-highlighted' : ''}`}
      data-interactive
      data-node-type="text"
      data-text-id={text.id}
      style={{ left: point.x, top: point.y, zIndex: selected ? 44 : highlighted ? 38 : 24 }}
      onPointerDown={(event) => onPointerDown(event, text)}
      title={text.title || '未命名卡片'}
    >
      <span className="marker-dot" style={{ background: color }} />
      {placement && (
        <div className="marker-label" style={{ left: placement.dx, top: placement.dy }}>
          <div className="marker-title">{text.title || '未命名卡片'}</div>
          <div className="marker-meta">
            {dimX.name} {formatValue(point.a)} · {dimY.name} {formatValue(point.b)}
            {point.atInfinity ? ' · ∞' : ''}
          </div>
        </div>
      )}
    </div>
  );
}

function ClusterMarkerView({
  ids,
  x,
  y,
  atInfinity,
  selected,
  selectedTitle,
  placement,
  onSelect,
}: {
  ids: string[];
  x: number;
  y: number;
  atInfinity: boolean;
  selected: boolean;
  selectedTitle: string | null;
  placement: LabelOffset | null;
  onSelect: () => void;
}) {
  const copy = clusterLabelCopy(ids.length, atInfinity, selectedTitle);
  const countLabel = ids.length > 999 ? '999+' : String(ids.length);

  return (
    <div
      className={`map-cluster-marker${selected ? ' is-selected' : ''}`}
      data-interactive
      data-node-type="cluster"
      style={{ left: x, top: y, zIndex: selected ? 43 : 26 }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        onSelect();
      }}
      role="button"
      title={`${copy.title} · 屏幕拥挤折叠，不代表主题相关，点击展开列表`}
      aria-label={`${copy.title}，${copy.meta}`}
    >
      <span className="cluster-badge">
        <span className="cluster-badge-count">{countLabel}</span>
      </span>
      {placement && (
        <div
          className="marker-label cluster-label"
          style={{ left: placement.dx, top: placement.dy }}
        >
          <div className="marker-title cluster-title">{copy.title}</div>
          <div className="marker-meta">{copy.meta}</div>
        </div>
      )}
    </div>
  );
}

function AnchorPinView({
  agent,
  dimX,
  dimY,
  screenX,
  screenY,
  visible,
  selected,
  placement,
  onPointerDown,
}: {
  agent: AgentAnchor;
  dimX: Dimension;
  dimY: Dimension;
  screenX: number;
  screenY: number;
  visible: boolean;
  selected: boolean;
  placement: LabelOffset | null;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>, agent: AgentAnchor) => void;
}) {
  if (!visible) return null;

  return (
    <div
      className={`anchor-wrap${selected ? ' is-selected' : ''}`}
      data-interactive
      data-anchor-id={agent.id}
      style={{ left: screenX, top: screenY, zIndex: selected ? 46 : 30 }}
      onPointerDown={(event) => onPointerDown(event, agent)}
      aria-label={`${agent.name} 访问锚点`}
    >
      <span className="anchor-hit" />
      <span className="anchor-orb" aria-hidden="true" />
      {placement && (
        <div className="anchor-label" style={{ left: placement.dx, top: placement.dy }}>
          <span className="anchor-name">{agent.name}</span>
          <span className="anchor-pair">
            {dimX.name} × {dimY.name}
          </span>
        </div>
      )}
    </div>
  );
}

function CopyPathButton({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  const value = path.trim();
  const handleCopy = async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };
  return (
    <button
      type="button"
      className="icon-btn subtle path-copy-btn"
      onClick={() => void handleCopy()}
      disabled={!value}
      title={copied ? '已复制 path' : '复制 path'}
      aria-label={copied ? '已复制 path' : '复制 path'}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

export default function App() {
  const [state, setState] = useState<CanvasState>(() => createDefaultState());
  const [dbReady, setDbReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const skipNextSaveRef = useRef(true);
  const savedStateRef = useRef<CanvasState | null>(null);
  const savingRef = useRef(false);
  const saveQueuedRef = useRef(false);
  const [globalSearchQuery, setGlobalSearchQuery] = useState('');
  const [globalSearchResults, setGlobalSearchResults] = useState<RemoteCard[]>([]);
  const [globalSearchTotal, setGlobalSearchTotal] = useState(0);
  const [globalSearchLoading, setGlobalSearchLoading] = useState(false);
  const [globalSearchError, setGlobalSearchError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  const [selectedClusterIds, setSelectedClusterIds] = useState<string[] | null>(null);
  const [clusterQuery, setClusterQuery] = useState('');
  const [clusterListLimit, setClusterListLimit] = useState(MAX_CLUSTER_LIST_ROWS);
  const [recallLimit, setRecallLimit] = useState(50);
  const [camera, setCamera] = useState<Camera>(() => createInitialCamera());
  const [rotationDirection, setRotationDirection] = useState<RotationDirection | null>(null);
  const [movingCanvas, setMovingCanvas] = useState(false);
  const [cameraMoving, setCameraMoving] = useState(false);
  const [wheelMoving, setWheelMoving] = useState(false);
  const frozenClustersRef = useRef<FrozenCluster[] | null>(null);
  const wheelTimerRef = useRef<number | null>(null);
  const wheelFactorRef = useRef(1);
  const wheelRafRef = useRef<number | null>(null);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1440,
    height: typeof window !== 'undefined' ? window.innerHeight : 900,
  }));
  const [hoverTextId, setHoverTextId] = useState<string | null>(null);
  const [dimsOpen, setDimsOpen] = useState(false);
  const [newDimName, setNewDimName] = useState('');
  const canvasRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const runSave = async () => {
    if (savingRef.current) {
      saveQueuedRef.current = true;
      return;
    }
    savingRef.current = true;
    try {
      for (let guard = 0; guard < 100; guard += 1) {
        const saved = savedStateRef.current;
        if (!saved) break;
        const next = stateRef.current;
        if (saved === next) break;
        const diff = diffCanvasState(saved, next);
        if (!hasCanvasDiff(diff)) {
          savedStateRef.current = next;
          continue;
        }
        setSaveStatus('saving');
        setSaveError(null);
        await applyCanvasDiff(diff, next.dimensions);
        savedStateRef.current = next;
        if (savedStateRef.current === stateRef.current) break;
      }
      if (savedStateRef.current === stateRef.current) setSaveStatus('saved');
    } catch (error: unknown) {
      setSaveStatus('error');
      setSaveError(error instanceof Error ? error.message : '保存失败');
    } finally {
      savingRef.current = false;
      if (saveQueuedRef.current) {
        saveQueuedRef.current = false;
        if (savedStateRef.current !== stateRef.current) void runSave();
      }
    }
  };

  // Load the canvas from the local SQLite service; never fall back to localStorage.
  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    fetchCanvasState(controller.signal)
      .then((remote) => {
        const normalized = normalizeState(remote);
        skipNextSaveRef.current = true;
        savedStateRef.current = normalized;
        setState(normalized);
        setSaveStatus('idle');
        setSaveError(null);
        setDbReady(true);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(error instanceof Error ? error.message : '无法连接本地数据库服务');
        setDbReady(false);
      });
    return () => controller.abort();
  }, [loadAttempt]);

  // Debounced incremental writes go to the local SQLite service.
  useEffect(() => {
    if (!dbReady) return;
    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false;
      return;
    }
    const handle = window.setTimeout(() => {
      void runSave();
    }, 320);
    return () => window.clearTimeout(handle);
  }, [state, dbReady]);

  useEffect(() => {
    if (!dbReady) return;
    const flush = () => {
      if (savingRef.current) return;
      const saved = savedStateRef.current;
      if (!saved) return;
      const next = stateRef.current;
      if (saved === next) return;
      const diff = diffCanvasState(saved, next);
      if (!hasCanvasDiff(diff)) {
        savedStateRef.current = next;
        return;
      }
      savedStateRef.current = next;
      void applyCanvasDiff(diff, next.dimensions, { keepalive: true }).catch(() => undefined);
    };
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
    };
  }, [dbReady]);

  // Search the full local knowledge-card library through the SQLite API.
  useEffect(() => {
    if (!dbReady) return;
    const query = globalSearchQuery.trim();
    if (!query) {
      setGlobalSearchResults([]);
      setGlobalSearchTotal(0);
      setGlobalSearchError(null);
      setGlobalSearchLoading(false);
      return;
    }
    const controller = new AbortController();
    setGlobalSearchLoading(true);
    setGlobalSearchError(null);
    const handle = window.setTimeout(() => {
      searchCards(query, { limit: 40, signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return;
          setGlobalSearchResults(result.items);
          setGlobalSearchTotal(result.total);
          setGlobalSearchLoading(false);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setGlobalSearchError(error instanceof Error ? error.message : '搜索失败');
          setGlobalSearchLoading(false);
        });
    }, 180);
    return () => {
      window.clearTimeout(handle);
      controller.abort();
    };
  }, [globalSearchQuery, dbReady]);

  useEffect(() => {
    if (!rotationDirection) return;
    let frameId = 0;
    let lastTime = performance.now();
    const radiansPerSecond = (Math.PI * 2) / SLOW_ROTATION_SECONDS;
    const tick = (now: number) => {
      frameId = requestAnimationFrame(tick);
      const elapsed = now - lastTime;
      if (elapsed < ROTATION_FRAME_MS) return;
      lastTime = now;
      const deltaSeconds = Math.min(0.1, Math.max(0, elapsed / 1000));
      const angle =
        radiansPerSecond * deltaSeconds * (rotationDirection === 'cw' ? 1 : -1);
      setCamera((current) => rotateCameraByScreenRotation(current, angle));
    };
    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [rotationDirection]);

  useEffect(() => {
    if (selection) setSelectedClusterIds(null);
  }, [selection]);

  useEffect(() => {
    if (!selectedClusterIds) return;
    setClusterQuery('');
    setClusterListLimit(MAX_CLUSTER_LIST_ROWS);
  }, [selectedClusterIds]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setCanvasSize({ width: rect.width, height: rect.height });
      }
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(update);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  const metrics = useMemo(
    () => computeViewportMetrics(canvasSize.width, canvasSize.height),
    [canvasSize.width, canvasSize.height],
  );

  const textById = useMemo(
    () => new Map(state.texts.map((text) => [text.id, text] as const)),
    [state.texts],
  );
  const selectedText =
    selection?.kind === 'text' ? textById.get(selection.id) ?? null : null;
  const selectedAgent =
    selection?.kind === 'agent' ? state.agents.find((agent) => agent.id === selection.id) ?? null : null;
  const selectedAgentId = selection?.kind === 'agent' ? selection.id : null;
  const axisDimX =
    state.dimensions.find((dim) => dim.id === state.view.dimX) ?? state.dimensions[0];
  const axisDimY =
    state.dimensions.find((dim) => dim.id === state.view.dimY) ?? state.dimensions[1];
  const highlightTextId = hoverTextId ?? (selectedText ? selectedText.id : null);

  const axisValues = useMemo(() => {
    const n = state.texts.length;
    const as = new Float64Array(n);
    const bs = new Float64Array(n);
    const sx = new Float64Array(n);
    const sy = new Float64Array(n);
    const sz = new Float64Array(n);
    const dx = state.view.dimX;
    const dy = state.view.dimY;
    for (let i = 0; i < n; i += 1) {
      const values = state.texts[i].values;
      const rawA = values[dx];
      const rawB = values[dy];
      const a = Number.isFinite(rawA) ? rawA : 0;
      const b = Number.isFinite(rawB) ? rawB : 0;
      as[i] = a;
      bs[i] = b;
      const r2 = a * a + b * b;
      if (r2 < 1e-24) {
        sx[i] = 0;
        sy[i] = 0;
        sz[i] = 1;
      } else {
        const denom = 1 + r2;
        sx[i] = (2 * a) / denom;
        sy[i] = (2 * b) / denom;
        sz[i] = (1 - r2) / denom;
      }
    }
    return { as, bs, sx, sy, sz };
  }, [state.texts, state.view.dimX, state.view.dimY]);

  const projection = useMemo(
    () => projectPairField(axisValues.as, axisValues.bs, camera, metrics),
    [axisValues, camera, metrics],
  );

  const projectedAgents = useMemo(
    () =>
      state.agents.map((agent) => ({
        agent,
        proj: projectPair(agent.a, agent.b, camera, metrics),
      })),
    [state.agents, camera, metrics],
  );

  const clusterView = useMemo(() => {
    const n = state.texts.length;
    const { xs, ys, flags } = projection;
    const cameraIsMoving = cameraMoving || wheelMoving || rotationDirection !== null;
    const frozen = frozenClustersRef.current;
    if (cameraIsMoving && frozen) {
      const byId = new Map<string, { text: TextItem; point: MarkerPointView }>();
      const clusters: {
        key: string;
        x: number;
        y: number;
        ids: string[];
        atInfinity: boolean;
      }[] = [];
      for (const item of frozen) {
        const screen = projectSphereToScreen({ x: item.cx, y: item.cy, z: item.cz }, camera, metrics);
        // Keep front-hemisphere markers in the DOM while they glide past the
        // viewport edge (the canvas clips them); only hide once they cross the
        // clipped back pole so nothing pops at the margin mid-drag.
        if (screen.rotated.z >= BACK_POLE_CLIP_Z) continue;
        if (item.singleIndex >= 0) {
          const idx = item.singleIndex;
          byId.set(item.ids[0], {
            text: state.texts[idx],
            point: {
              a: axisValues.as[idx],
              b: axisValues.bs[idx],
              x: screen.x,
              y: screen.y,
              visible: true,
              atInfinity: item.atInfinity,
            },
          });
        }
        clusters.push({
          key: item.key,
          x: screen.x,
          y: screen.y,
          ids: item.ids,
          atInfinity: item.atInfinity,
        });
      }
      return { byId, clusters };
    }
    let inBounds = 0;
    for (let i = 0; i < n; i += 1) {
      if (
        (flags[i] & 1) === 0 ||
        xs[i] < -MAP_MARKER_MARGIN ||
        xs[i] > metrics.width + MAP_MARKER_MARGIN ||
        ys[i] < -MAP_MARKER_MARGIN ||
        ys[i] > metrics.height + MAP_MARKER_MARGIN
      ) continue;
      inBounds += 1;
    }

    // One direct radius estimate avoids repeating the whole clustering pass for
    // every zoom frame. If the estimate is still too dense, step it up at most twice.
    let radius = Math.max(CLUSTER_RADIUS, Math.sqrt(inBounds) * 0.9);
    let built = clusterProjectedFast(xs, ys, flags, radius, metrics);
    for (let attempt = 0; built.count > MAX_MAP_MARKERS && attempt < 2; attempt += 1) {
      radius *= 1.45;
      built = clusterProjectedFast(xs, ys, flags, radius, metrics);
    }

    const idsByCluster: string[][] = new Array(built.count);
    for (let k = 0; k < built.count; k += 1) idsByCluster[k] = [];
    const sumSx = new Float64Array(built.count);
    const sumSy = new Float64Array(built.count);
    const sumSz = new Float64Array(built.count);
    for (let i = 0; i < n; i += 1) {
      const k = built.assignment[i];
      if (k >= 0) {
        idsByCluster[k].push(state.texts[i].id);
        sumSx[k] += axisValues.sx[i];
        sumSy[k] += axisValues.sy[i];
        sumSz[k] += axisValues.sz[i];
      }
    }

    const byId = new Map<string, { text: TextItem; point: MarkerPointView }>();
    const clusters = new Array<{
      key: string;
      x: number;
      y: number;
      ids: string[];
      atInfinity: boolean;
    }>(built.count);
    for (let k = 0; k < built.count; k += 1) {
      const ids = idsByCluster[k];
      const x = built.centerX[k];
      const y = built.centerY[k];
      const atInfinity = built.infinityCounts[k] === built.counts[k];
      const key = ids.length === 1 ? `text:${ids[0]}` : `cluster:${ids[0]}`;
      if (ids.length === 1) {
        const idx = built.firstIndex[k];
        byId.set(ids[0], {
          text: state.texts[idx],
          point: {
            a: axisValues.as[idx],
            b: axisValues.bs[idx],
            x,
            y,
            visible: true,
            atInfinity,
          },
        });
      }
      clusters[k] = { key, x, y, ids, atInfinity };
    }

    // Snapshot cluster membership and the anchor sphere point of each cluster;
    // while the camera moves we project these fixed anchors so cluster markers
    // glide with the sphere instead of re-shuffling every frame.
    const snap: FrozenCluster[] = new Array(built.count);
    for (let k = 0; k < built.count; k += 1) {
      const idx = built.firstIndex[k];
      const len = Math.hypot(sumSx[k], sumSy[k], sumSz[k]);
      const hasMean = len > 1e-9;
      snap[k] = {
        key: clusters[k].key,
        ids: clusters[k].ids,
        atInfinity: clusters[k].atInfinity,
        singleIndex: clusters[k].ids.length === 1 ? idx : -1,
        cx: hasMean ? sumSx[k] / len : axisValues.sx[idx],
        cy: hasMean ? sumSy[k] / len : axisValues.sy[idx],
        cz: hasMean ? sumSz[k] / len : axisValues.sz[idx],
      };
    }
    frozenClustersRef.current = snap;

    return { byId, clusters };
  }, [
    projection,
    state.texts,
    axisValues,
    metrics,
    camera,
    cameraMoving,
    wheelMoving,
    rotationDirection,
  ]);

  const visibleClusters = useMemo(
    () =>
      cameraMoving || wheelMoving || rotationDirection !== null
        ? clusterView.clusters
        : clusterView.clusters.filter((cluster) =>
            isWithinMarkerBounds(cluster.x, cluster.y, metrics),
          ),
    [clusterView.clusters, metrics, cameraMoving, wheelMoving, rotationDirection],
  );

  const visibleAgents = useMemo(
    () =>
      projectedAgents.filter(
        ({ proj }) => proj.visible && isWithinMarkerBounds(proj.x, proj.y, metrics),
      ),
    [projectedAgents, metrics],
  );

  const selectedClusterTexts = useMemo(() => {
    if (!selectedClusterIds) return [] as TextItem[];
    return selectedClusterIds
      .map((id) => textById.get(id))
      .filter((text): text is TextItem => Boolean(text));
  }, [selectedClusterIds, textById]);

  useEffect(() => {
    if (selectedClusterIds && selectedClusterTexts.length === 0) {
      setSelectedClusterIds(null);
    }
  }, [selectedClusterIds, selectedClusterTexts.length]);

  const filteredClusterTexts = useMemo(() => {
    const query = clusterQuery.trim().toLowerCase();
    if (!query) return selectedClusterTexts;
    return selectedClusterTexts.filter(
      (text) =>
        (text.title || '').toLowerCase().includes(query) ||
        (text.path || '').toLowerCase().includes(query) ||
        (text.summary || '').toLowerCase().includes(query),
    );
  }, [selectedClusterTexts, clusterQuery]);

  const showingCluster = !selectedText && !selectedAgent && selectedClusterTexts.length > 0;

  const labelLayout = useMemo(() => {
    // Hide map labels while the sphere is moving so they never bounce between
    // collision candidates mid-drag; they reappear in stable spots on release.
    if (movingCanvas || wheelMoving || rotationDirection !== null) {
      return {
        placements: new Map<string, LabelOffset>(),
        items: [] as LabelItem[],
      };
    }
    const items: LabelItem[] = [];
    const selectedId = selection?.kind === 'text' ? selection.id : null;
    const hoverId = hoverTextId;
    const openClusterFirst = selectedClusterIds?.[0];

    for (const cluster of visibleClusters) {
      if (cluster.ids.length === 1) {
        const entry = clusterView.byId.get(cluster.ids[0]);
        if (!entry) continue;
        const { text, point } = entry;
        items.push({
          key: `text:${text.id}`,
          kind: 'text',
          x: point.x,
          y: point.y,
          w: estimateTextLabelWidth(text, point, axisDimX, axisDimY),
          h: 62,
          priority: selectedId === text.id ? 0 : hoverId === text.id ? 1 : 6,
        });
        continue;
      }

      const containsSelected = selectedId !== null && cluster.ids.includes(selectedId);
      const containsHovered = hoverId !== null && cluster.ids.includes(hoverId);
      const isOpenCluster =
        openClusterFirst !== undefined && cluster.ids.includes(openClusterFirst);
      const selectedTitle =
        containsSelected && selectedText ? selectedText.title || '未命名卡片' : null;
      if (!containsSelected && !containsHovered && !isOpenCluster) continue;
      items.push({
        key: cluster.key,
        kind: 'cluster',
        x: cluster.x,
        y: cluster.y,
        w: estimateClusterLabelWidth(cluster.ids.length, cluster.atInfinity, selectedTitle),
        h: 62,
        priority: containsSelected ? 0 : containsHovered || isOpenCluster ? 1 : 3,
      });
    }

    for (const { agent, proj } of visibleAgents) {
      const dimX =
        state.dimensions.find((dim) => dim.id === agent.dimX) ??
        state.dimensions[0];
      const dimY =
        state.dimensions.find((dim) => dim.id === agent.dimY) ??
        state.dimensions[1];
      items.push({
        key: `anchor:${agent.id}`,
        kind: 'anchor',
        x: proj.x,
        y: proj.y,
        w: estimateAnchorLabelWidth(agent, dimX, dimY),
        h: 32,
        priority: selectedAgent?.id === agent.id ? 0 : 2,
      });
    }

    let limited = items;
    if (items.length > MAX_MAP_LABELS) {
      limited = [...items]
        .sort((a, b) => {
          const byPriority = (a.priority ?? 5) - (b.priority ?? 5);
          if (byPriority !== 0) return byPriority;
          const da = Math.hypot(a.x - metrics.cx, a.y - metrics.cy);
          const db = Math.hypot(b.x - metrics.cx, b.y - metrics.cy);
          return da - db;
        })
        .slice(0, MAX_MAP_LABELS);
    }

    return {
      placements: computeLabelPlacements(
        limited,
        metrics,
        visibleClusters.map((cluster) => ({ x: cluster.x, y: cluster.y })),
      ),
      items: limited,
    };
  }, [
    visibleClusters,
    clusterView.byId,
    visibleAgents,
    state.dimensions,
    axisDimX,
    axisDimY,
    metrics,
    selection,
    selectedText,
    selectedAgent,
    hoverTextId,
    selectedClusterIds,
    movingCanvas,
    wheelMoving,
    rotationDirection,
  ]);

  const leaderLines = useMemo(() => {
    const lines: { key: string; x1: number; y1: number; x2: number; y2: number }[] = [];
    for (const item of labelLayout.items) {
      const placement = labelLayout.placements.get(item.key);
      if (!placement) continue;
      const rectX = item.x + placement.dx;
      const rectY = item.y + placement.dy;
      const nx = clampNum(item.x, rectX, rectX + item.w);
      const ny = clampNum(item.y, rectY, rectY + item.h);
      if (Math.hypot(item.x - nx, item.y - ny) > 19) {
        lines.push({ key: item.key, x1: item.x, y1: item.y, x2: nx, y2: ny });
      }
    }
    return lines;
  }, [labelLayout]);

  const stopDragListeners = (
    move: (event: PointerEvent) => void,
    up: (event?: PointerEvent) => void,
    cameraDrag = false,
  ) => {
    const cleanup = (event?: Event) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      document.body.classList.remove('is-dragging');
      setMovingCanvas(false);
      setCameraMoving(false);
      up(event instanceof PointerEvent ? event : undefined);
    };
    setMovingCanvas(true);
    setCameraMoving(cameraDrag);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
    document.body.classList.add('is-dragging');
  };

  const clientToCanvas = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: metrics.cx, y: metrics.cy };
    return {
      x: clientX - rect.left,
      y: clientY - rect.top,
    };
  };

  const handlePanPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as Element;
    if (target.closest('[data-interactive]') || target.closest('button,input,textarea,select')) return;

    const startX = event.clientX;
    const startY = event.clientY;
    let lastX = startX;
    let lastY = startY;
    let moved = false;
    let rafId: number | null = null;
    let pendingDx = 0;
    let pendingDy = 0;
    const flushDrag = () => {
      if (pendingDx === 0 && pendingDy === 0) return;
      const dx = pendingDx;
      const dy = pendingDy;
      pendingDx = 0;
      pendingDy = 0;
      setCamera((current) => rotateCameraByDrag(current, dx, dy, metrics.baseScale));
    };

    stopDragListeners(
      (moveEvent) => {
        if (!moved && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > 3) {
          moved = true;
          setRotationDirection(null);
        }
        const dx = moveEvent.clientX - lastX;
        const dy = moveEvent.clientY - lastY;
        lastX = moveEvent.clientX;
        lastY = moveEvent.clientY;
        if (dx !== 0 || dy !== 0) {
          // Coalesce high-frequency mouse moves into one camera update per frame.
          pendingDx += dx;
          pendingDy += dy;
          if (rafId === null) {
            rafId = requestAnimationFrame(() => {
              rafId = null;
              flushDrag();
            });
          }
        }
      },
      (upEvent) => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        flushDrag();
        if (!moved && upEvent) {
          const pos = clientToCanvas(upEvent.clientX, upEvent.clientY);
          let bestIndex = -1;
          let bestD2 = 15 * 15;
          const { xs, ys, flags } = projection;
          for (let i = 0; i < xs.length; i += 1) {
            if ((flags[i] & 1) === 0) continue;
            const dx = xs[i] - pos.x;
            const dy = ys[i] - pos.y;
            const d2 = dx * dx + dy * dy;
            if (d2 <= bestD2) {
              bestD2 = d2;
              bestIndex = i;
            }
          }
          if (bestIndex >= 0) {
            const textId = state.texts[bestIndex].id;
            const hitCluster = visibleClusters.find((cluster) => cluster.ids.includes(textId));
            if (hitCluster) {
              if (hitCluster.ids.length === 1) {
                setSelectedClusterIds(null);
                setSelection({ kind: 'text', id: textId });
              } else {
                setSelection(null);
                setSelectedClusterIds(hitCluster.ids);
              }
              setHoverTextId(null);
              return;
            }
          }
          let bestCluster: (typeof visibleClusters)[number] | null = null;
          let bestClusterD2 = 22 * 22;
          for (const cluster of visibleClusters) {
            const dx = cluster.x - pos.x;
            const dy = cluster.y - pos.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestClusterD2) {
              bestClusterD2 = d2;
              bestCluster = cluster;
            }
          }
          if (bestCluster && bestCluster.ids.length > 1) {
            setSelection(null);
            setSelectedClusterIds(bestCluster.ids);
            setHoverTextId(null);
            return;
          }
          setSelection(null);
          setSelectedClusterIds(null);
        }
      },
      true,
    );
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const factor = Math.exp(-event.deltaY * 0.0012);
    setWheelMoving(true);
    wheelFactorRef.current *= factor;
    if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
    wheelTimerRef.current = window.setTimeout(() => {
      wheelTimerRef.current = null;
      setWheelMoving(false);
    }, 160);
    if (wheelRafRef.current === null) {
      wheelRafRef.current = requestAnimationFrame(() => {
        wheelRafRef.current = null;
        const pending = wheelFactorRef.current;
        wheelFactorRef.current = 1;
        setCamera((current) => ({
          ...current,
          zoom: clampZoom(current.zoom * pending),
        }));
      });
    }
  };

  const startDragText = (event: ReactPointerEvent<HTMLDivElement>, text: TextItem) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    setRotationDirection(null);
    setSelection({ kind: 'text', id: text.id });
    setHoverTextId(text.id);

    const dimX = state.view.dimX;
    const dimY = state.view.dimY;
    const startPointer = clientToCanvas(event.clientX, event.clientY);
    const startProj = projectPair(getValue(text, dimX), getValue(text, dimY), camera, metrics);
    const offsetX = startProj.x - startPointer.x;
    const offsetY = startProj.y - startPointer.y;
    const activeCamera = camera;
    let rafId: number | null = null;
    let pendingPair: { a: number; b: number } | null = null;
    const flushTextDrag = () => {
      if (!pendingPair) return;
      const pair = pendingPair;
      pendingPair = null;
      setState((current) => {
        const index = current.texts.findIndex((item) => item.id === text.id);
        if (index < 0) return current;
        const texts = current.texts.slice();
        const existing = texts[index];
        texts[index] = {
          ...existing,
          values: {
            ...existing.values,
            [dimX]: pair.a,
            [dimY]: pair.b,
          },
        };
        return { ...current, texts };
      });
    };

    stopDragListeners(
      (moveEvent) => {
        const pos = clientToCanvas(moveEvent.clientX, moveEvent.clientY);
        pendingPair = inversePair(pos.x + offsetX, pos.y + offsetY, activeCamera, metrics);
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            flushTextDrag();
          });
        }
      },
      () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        flushTextDrag();
        setHoverTextId(null);
      },
    );
  };

  const selectAnchor = (agent: AgentAnchor) => {
    setSelection({ kind: 'agent', id: agent.id });
    setState((current) => ({
      ...current,
      view: { dimX: agent.dimX, dimY: agent.dimY },
    }));
  };

  const startDragAnchor = (event: ReactPointerEvent<HTMLDivElement>, agent: AgentAnchor) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    setRotationDirection(null);
    selectAnchor(agent);

    const startPointer = clientToCanvas(event.clientX, event.clientY);
    const startProj = projectPair(agent.a, agent.b, camera, metrics);
    const offsetX = startProj.x - startPointer.x;
    const offsetY = startProj.y - startPointer.y;
    const activeCamera = camera;
    let rafId: number | null = null;
    let pendingPair: { a: number; b: number } | null = null;
    const flushAnchorDrag = () => {
      if (!pendingPair) return;
      const pair = pendingPair;
      pendingPair = null;
      setState((current) => {
        const index = current.agents.findIndex((item) => item.id === agent.id);
        if (index < 0) return current;
        const agents = current.agents.slice();
        agents[index] = { ...agents[index], a: pair.a, b: pair.b };
        return { ...current, agents };
      });
    };

    stopDragListeners(
      (moveEvent) => {
        const pos = clientToCanvas(moveEvent.clientX, moveEvent.clientY);
        pendingPair = inversePair(pos.x + offsetX, pos.y + offsetY, activeCamera, metrics);
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            flushAnchorDrag();
          });
        }
      },
      () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        flushAnchorDrag();
      },
    );
  };

  const changeViewDim = (slot: 'dimX' | 'dimY', dimId: string) => {
    setState((current) => {
      let dimX = current.view.dimX;
      let dimY = current.view.dimY;
      if (slot === 'dimX') {
        if (dimId === dimY) dimY = dimX;
        dimX = dimId;
      } else {
        if (dimId === dimX) dimX = dimY;
        dimY = dimId;
      }
      const view = { dimX, dimY };
      const agents =
        selection?.kind === 'agent'
          ? current.agents.map((agent) =>
              agent.id === selection.id ? { ...agent, dimX, dimY } : agent,
            )
          : current.agents;
      return { ...current, view, agents };
    });
  };

  const focusSpherePoint = (p: Vec3) => {
    setCamera((current) => cameraLookingAt(p, current.zoom));
  };

  const focusSearchCard = (card: RemoteCard) => {
    const text = state.texts.find((item) => item.id === card.id);
    if (!text) return;
    setRotationDirection(null);
    setSelection({ kind: 'text', id: text.id });
    setSelectedClusterIds(null);
    setHoverTextId(null);
    focusSpherePoint(
      pairToSphere(
        getValue(text, state.view.dimX),
        getValue(text, state.view.dimY),
      ),
    );
  };

  const addText = () => {
    const text = createEmptyText(state.dimensions);
    setState((current) => ({ ...current, texts: [...current.texts, text] }));
    setSelection({ kind: 'text', id: text.id });
    setSelectedClusterIds(null);
    setHoverTextId(null);
    focusSpherePoint(INFINITY_POLE);
  };

  const selectCluster = (ids: string[]) => {
    setSelection(null);
    setSelectedClusterIds(ids);
    setHoverTextId(null);
  };

  const addAnchor = () => {
    const jitter = ((state.agents.length % 4) - 1.5) * 28;
    const pair = inversePair(metrics.cx + jitter, metrics.cy + 24, camera, metrics);
    const anchor = createAgentAnchor(
      state.dimensions,
      pair.a,
      pair.b,
      state.agents.length,
      state.view,
    );
    setState((current) => ({ ...current, agents: [...current.agents, anchor] }));
    setSelection({ kind: 'agent', id: anchor.id });
  };

  const toggleRotation = (direction: RotationDirection) => {
    setRotationDirection((current) => (current === direction ? null : direction));
  };

  const resetView = () => {
    setRotationDirection(null);
    setCamera(createInitialCamera());
  };

  const lookAtInfinity = () => {
    setRotationDirection(null);
    setCamera((current) => cameraLookingAt(INFINITY_POLE, current.zoom));
  };

  const updateText = (textId: string, patch: Partial<TextItem>) => {
    setState((current) => ({
      ...current,
      texts: current.texts.map((text) =>
        text.id === textId ? { ...text, ...patch } : text,
      ),
    }));
  };

  const updateTextValue = (textId: string, dimId: string, value: number) => {
    setState((current) => ({
      ...current,
      texts: current.texts.map((text) =>
        text.id === textId
          ? { ...text, values: { ...text.values, [dimId]: roundValue(value) } }
          : text,
      ),
    }));
  };

  const updateAgentName = (agentId: string, name: string) => {
    setState((current) => ({
      ...current,
      agents: current.agents.map((agent) =>
        agent.id === agentId ? { ...agent, name } : agent,
      ),
    }));
  };

  const deleteText = (textId: string) => {
    setState((current) => ({
      ...current,
      texts: current.texts.filter((text) => text.id !== textId),
    }));
    setSelection(null);
    setHoverTextId(null);
  };

  const deleteAgent = (agentId: string) => {
    setState((current) => ({
      ...current,
      agents: current.agents.filter((agent) => agent.id !== agentId),
    }));
    setSelection(null);
  };

  const addDimension = () => {
    const name = newDimName.trim();
    if (!name) return;
    if (state.dimensions.some((dim) => dim.name === name)) return;
    const id = `dim-${Math.random().toString(36).slice(2, 10)}`;
    const color = dimensionColorAt(state.dimensions.length);
    setState((current) =>
      addDimensionToState(current, { id, name, color }),
    );
    setNewDimName('');
  };

  const renameDimension = (dimId: string, name: string) => {
    setState((current) => ({
      ...current,
      dimensions: current.dimensions.map((dim) =>
        dim.id === dimId ? { ...dim, name } : dim,
      ),
    }));
  };

  const removeDimension = (dimId: string) => {
    setState((current) => {
      if (current.dimensions.length <= 2) return current;
      const dimensions = current.dimensions.filter((dim) => dim.id !== dimId);
      const texts = current.texts.map((text) => {
        const values = { ...text.values };
        delete values[dimId];
        return { ...text, values };
      });
      const agents = current.agents.map((agent) => ({
        ...agent,
        ...ensureDistinctPair(dimensions, agent.dimX, agent.dimY),
      }));
      const view = ensureDistinctPair(dimensions, current.view.dimX, current.view.dimY);
      return { dimensions, texts, agents, view };
    });
  };

  const resetSample = () => {
    if (!window.confirm('重置为示例地图？数据库里的知识卡片、访问锚点和维度都会被替换。')) return;
    const fresh = createDefaultState();
    setState(normalizeState(fresh));
    setSelection(null);
    setSelectedClusterIds(null);
    setClusterQuery('');
    setHoverTextId(null);
    setRotationDirection(null);
    setCamera(createInitialCamera());
    setDimsOpen(false);
  };

  const recallRows = useMemo(
    () => (selectedAgent ? computeAnchorRecall(state, selectedAgent) : []),
    [selectedAgent, state.texts, state.view.dimX, state.view.dimY],
  );

  useEffect(() => {
    setRecallLimit(50);
  }, [selectedAgentId, state.view.dimX, state.view.dimY]);

  return (
    <div className="app">
      {!dbReady && (
        <div className="db-gate" role="alert">
          <div className="db-gate-card">
            <div className="eyebrow">LOCAL SQLITE</div>
            <h2>{loadError ? '本地数据库未连接' : '正在连接本地数据库…'}</h2>
            {loadError ? (
              <>
                <p>{loadError}</p>
                <p className="db-gate-hint">
                  请确认本地服务已启动（在项目目录运行 <code>npm run local</code>），再重试。
                </p>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => {
                    setLoadError(null);
                    setLoadAttempt((attempt) => attempt + 1);
                  }}
                >
                  重新连接
                </button>
              </>
            ) : (
              <p>正在从本地 SQLite 读取知识卡片、访问锚点和坐标。</p>
            )}
          </div>
        </div>
      )}
      <div
        ref={canvasRef}
        className="canvas-root"
        onPointerDown={handlePanPointerDown}
        onWheel={handleWheel}
      >
        <MapChart camera={camera} metrics={metrics} dimX={axisDimX} dimY={axisDimY} />
        <PixelFieldCanvas
          projection={projection}
          metrics={metrics}
          zoom={camera.zoom}
          moving={movingCanvas || wheelMoving || rotationDirection !== null}
        />

        <svg
          className="leader-svg"
          width={metrics.width}
          height={metrics.height}
          viewBox={`0 0 ${metrics.width} ${metrics.height}`}
          aria-hidden="true"
        >
          {leaderLines.map((line) => (
            <line
              key={`leader-${line.key}`}
              x1={line.x1.toFixed(1)}
              y1={line.y1.toFixed(1)}
              x2={line.x2.toFixed(1)}
              y2={line.y2.toFixed(1)}
            />
          ))}
        </svg>

        {visibleClusters.map((cluster) => {
          if (cluster.ids.length === 1) {
            const entry = clusterView.byId.get(cluster.ids[0]);
            if (!entry) return null;
            const { text, point } = entry;
            return (
              <TextMarkerView
                key={text.id}
                text={text}
                point={point}
                dimX={axisDimX}
                dimY={axisDimY}
                selected={selection?.kind === 'text' && selection.id === text.id}
                highlighted={highlightTextId === text.id}
                placement={labelLayout.placements.get(`text:${text.id}`) ?? null}
                onPointerDown={startDragText}
              />
            );
          }

          const selectedInCluster =
            selectedText !== null && cluster.ids.includes(selectedText.id);
          const clusterIsOpen =
            selectedClusterIds !== null &&
            cluster.ids.includes(selectedClusterIds[0]);
          // Ordinary folds are drawn as pixels on the canvas; only show a DOM
          // marker when this fold is selected/open so labels and count stay light.
          if (!selectedInCluster && !clusterIsOpen) return null;
          return (
            <ClusterMarkerView
              key={cluster.key}
              ids={cluster.ids}
              x={cluster.x}
              y={cluster.y}
              atInfinity={cluster.atInfinity}
              selected={selectedInCluster || clusterIsOpen}
              selectedTitle={
                selectedInCluster && selectedText
                  ? selectedText.title || '未命名卡片'
                  : null
              }
              placement={labelLayout.placements.get(cluster.key) ?? null}
              onSelect={() => selectCluster(cluster.ids)}
            />
          );
        })}

        {visibleAgents.map(({ agent, proj }) => (
          <AnchorPinView
            key={agent.id}
            agent={agent}
            dimX={
              state.dimensions.find((dim) => dim.id === agent.dimX) ??
              state.dimensions[0]
            }
            dimY={
              state.dimensions.find((dim) => dim.id === agent.dimY) ??
              state.dimensions[1]
            }
            screenX={proj.x}
            screenY={proj.y}
            visible={proj.visible}
            selected={selection?.kind === 'agent' && selection.id === agent.id}
            placement={labelLayout.placements.get(`anchor:${agent.id}`) ?? null}
            onPointerDown={startDragAnchor}
          />
        ))}
      </div>

      <header className="topbar" data-interactive>
        <div className="brand">
          <div className="brand-mark">
            <span className="brand-orbit" />
          </div>
          <div>
            <h1>文本召回画布</h1>
            <p>知识卡片地图 · 球极投影</p>
          </div>
        </div>
        <div className="topbar-right">
          <div className="axis-picker" data-interactive>
            <label className="axis-select">
              <span className="axis-key">X</span>
              <select
                value={state.view.dimX}
                onChange={(event) => changeViewDim('dimX', event.target.value)}
                aria-label="映射第一坐标维度"
              >
                {state.dimensions.map((dim) => (
                  <option key={dim.id} value={dim.id}>
                    {dim.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="axis-select">
              <span className="axis-key">Y</span>
              <select
                value={state.view.dimY}
                onChange={(event) => changeViewDim('dimY', event.target.value)}
                aria-label="映射第二坐标维度"
              >
                {state.dimensions.map((dim) => (
                  <option key={dim.id} value={dim.id}>
                    {dim.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="toolbar">
            <button type="button" className="btn primary" onClick={addText}>
              <Plus size={15} /> 知识卡片
            </button>
            <button type="button" className="btn" onClick={addAnchor}>
              <MapPin size={15} /> 访问锚点
            </button>
            <button type="button" className="btn" onClick={() => setDimsOpen(true)}>
              <Layers size={15} /> 维度
            </button>
            <button
              type="button"
              className="btn"
              onClick={lookAtInfinity}
              title="旋转球面查看 ∞ (0, 0) 点"
            >
              <Compass size={15} /> 看 ∞
            </button>
            <button
              type="button"
              className="btn icon-only"
              onClick={resetView}
              title="回到原点视角"
              aria-label="回到原点视角"
            >
              <Maximize2 size={15} />
            </button>
          </div>
        </div>
      </header>

      <div className="canvas-legend" aria-label="画布图例">
        <div className="canvas-legend-title">怎么看这张图</div>
        <div className="canvas-legend-row">
          <span className="legend-density" />
          <span>每个像素点 = 一张卡片；<b>越亮越厚 = 叠在这里的卡片越多</b></span>
        </div>
        <div className="canvas-legend-row">
          <span className="legend-dot" />
          <span>点击像素点 = 展开该处折叠的卡片列表（视觉合并，不是主题分类）</span>
        </div>
        <div className="canvas-legend-row">
          <span className="legend-anchor-small" />
          <span>小锚点 = 访问锚点（agent 召回位置）；滚轮放大可看单张标题</span>
        </div>
      </div>

      <div className="canvas-hint">
        拖空白处旋转 · 滚轮缩放 · 点击像素点展开折叠
      </div>

      <div className="rotate-controls" role="group" aria-label="缓慢旋转">
        <button
          type="button"
          className={`btn rotation-btn${rotationDirection === 'cw' ? ' is-active' : ''}`}
          onClick={() => toggleRotation('cw')}
          title={
            rotationDirection === 'cw'
              ? '停止顺时针旋转'
              : '缓慢顺时针旋转'
          }
          aria-label="顺时针缓慢旋转"
          aria-pressed={rotationDirection === 'cw'}
        >
          <RotateCw size={15} /> 顺时针
        </button>
        <button
          type="button"
          className={`btn rotation-btn${rotationDirection === 'ccw' ? ' is-active' : ''}`}
          onClick={() => toggleRotation('ccw')}
          title={
            rotationDirection === 'ccw'
              ? '停止逆时针旋转'
              : '缓慢逆时针旋转'
          }
          aria-label="逆时针缓慢旋转"
          aria-pressed={rotationDirection === 'ccw'}
        >
          <RotateCcw size={15} /> 逆时针
        </button>
      </div>

      <aside className="inspector" data-panel>
        <div className="inspector-head">
          <div>
            <div className="eyebrow">
              {selectedText
                ? 'KNOWLEDGE CARD'
                : selectedAgent
                  ? 'ACCESS ANCHOR'
                  : showingCluster
                    ? 'VISUAL FOLD'
                    : 'OVERVIEW'}
            </div>
            <h2>
              {selectedText
                ? '知识卡片'
                : selectedAgent
                  ? '访问锚点'
                  : showingCluster
                    ? '折叠卡片'
                    : '怎么看这张图'}
            </h2>
          </div>
          {(selection || selectedClusterIds) && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                setSelection(null);
                setSelectedClusterIds(null);
              }}
              title="取消选中"
              aria-label="取消选中"
            >
              <X size={16} />
            </button>
          )}
        </div>

        {showingCluster && (
          <div className="inspector-body">
            <p className="lead">
              这些卡片只是在这个视角下屏幕位置靠得太近，被折叠成一个数字圆点，<b>不代表同一主题</b>。放大画布或换一对 X / Y 维度就会分开；点击下面的卡片可查看或编辑。
            </p>
            <div className="cluster-summary">
              <b>{selectedClusterTexts.length}</b> 张卡片 · 屏幕拥挤折叠 · {axisDimX.name} × {axisDimY.name}
            </div>
            <input
              className="cluster-search-input"
              type="text"
              value={clusterQuery}
              onChange={(event) => {
                setClusterQuery(event.target.value);
                setClusterListLimit(MAX_CLUSTER_LIST_ROWS);
              }}
              placeholder={`搜索折叠里的 ${selectedClusterTexts.length} 张卡片：标题 / path / 短说明`}
              aria-label="搜索折叠卡片"
            />
            <div className="section-title">
              <span>折叠内的卡片</span>
              <span className="section-meta">
                {filteredClusterTexts.length} / {selectedClusterTexts.length}
              </span>
            </div>
            <div className="recall-list cluster-list">
              {filteredClusterTexts.length === 0 && (
                <div className="empty-note">
                  {clusterQuery.trim() ? '没有匹配的卡片。' : '折叠里没有可显示的卡片。'}
                </div>
              )}
              {filteredClusterTexts.slice(0, clusterListLimit).map((text, index) => (
                <button
                  type="button"
                  key={text.id}
                  className="recall-row cluster-row"
                  onClick={() => setSelection({ kind: 'text', id: text.id })}
                  onPointerEnter={() => setHoverTextId(text.id)}
                  onPointerLeave={() => setHoverTextId(null)}
                >
                  <div className="recall-row-top">
                    <span className="recall-rank">
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    <span className="recall-title">
                      {text.title || '未命名知识卡片'}
                    </span>
                  </div>
                  {text.path.trim() && (
                    <span className="cluster-row-path">{text.path.trim()}</span>
                  )}
                  {text.summary.trim() && (
                    <span className="cluster-row-body">
                      {text.summary.trim().slice(0, 90)}
                    </span>
                  )}
                  <div className="recall-pair">
                    <span>
                      <i style={{ background: axisDimX.color }} />
                      {axisDimX.name} {formatValue(getValue(text, state.view.dimX))}
                    </span>
                    <span>
                      <i style={{ background: axisDimY.color }} />
                      {axisDimY.name} {formatValue(getValue(text, state.view.dimY))}
                    </span>
                    <span className="cluster-open-hint">点击查看 / 编辑</span>
                  </div>
                </button>
              ))}
            </div>
            {filteredClusterTexts.length > clusterListLimit && (
              <button
                type="button"
                className="btn ghost show-more-btn"
                onClick={() => setClusterListLimit((value) => value + MAX_CLUSTER_LIST_ROWS)}
              >
                显示更多 · 已显示 {clusterListLimit} / {filteredClusterTexts.length}
              </button>
            )}
          </div>
        )}

        {!selectedText && !selectedAgent && !showingCluster && (
          <div className="inspector-body">
            <p className="lead">
              每张知识卡片按 X / Y 两个维度放到球面上，再投影到屏幕：<b>两个维度值越接近，卡片在图上越近</b>。
            </p>

            <div className="legend-card">
              <div className="legend-row">
                <span className="legend-density" />
                <span>每个像素点 = 一张知识卡片；颜色越亮越暖、像素稍厚，表示叠在这里的卡片越多</span>
              </div>
              <div className="legend-row">
                <span className="legend-dot" />
                <span>点击像素点 = 展开该处折叠的卡片列表；只是屏幕拥挤合并，不是语义分类</span>
              </div>
              <div className="legend-row">
                <span className="legend-anchor-small" />
                <span>小锚点 = 访问锚点（agent 的召回位置）</span>
              </div>
            </div>

            <details className="formula-details">
              <summary>投影公式（不了解数学可跳过）</summary>
              <div className="formula-card">
                <div className="formula-row">
                  <span className="formula-key">S²</span>
                  <code>(2a, 2b, 1−r²) / (1+r²)</code>
                </div>
                <div className="formula-row">
                  <span className="formula-key">视角</span>
                  <code>P&apos; = R(q)·P</code>
                </div>
                <div className="formula-row">
                  <span className="formula-key">投影</span>
                  <code>x = cx + k·X&apos;/(1−Z&apos;), y = cy − k·Y&apos;/(1−Z&apos;)</code>
                </div>
                <div className="formula-foot">
                  (0, 0) → 北极 ∞ 点；±大数 → 南极原点；拖动旋转球面实时重算网格与点位
                </div>
              </div>
            </details>

            <div className="stat-grid">
              <div className="stat-cell">
                <strong>{state.texts.length}</strong>
                <span>知识卡片</span>
              </div>
              <div className="stat-cell">
                <strong>{state.agents.length}</strong>
                <span>访问锚点</span>
              </div>
              <div className="stat-cell">
                <strong>{state.dimensions.length}</strong>
                <span>维度</span>
              </div>
            </div>

            <div className="card-search-block">
              <div className="card-search-input-wrap">
                <Search size={15} />
                <input
                  type="text"
                  value={globalSearchQuery}
                  onChange={(event) => setGlobalSearchQuery(event.target.value)}
                  placeholder="搜索全部知识卡片：标题 / path / 短说明"
                  aria-label="搜索全部知识卡片"
                />
              </div>
              {globalSearchQuery.trim() && (
                <div className="card-search-results">
                  <div className="section-title">
                    <span>搜索结果</span>
                    <span className="section-meta">
                      {globalSearchLoading
                        ? '搜索中…'
                        : `${globalSearchTotal} 张匹配`}
                    </span>
                  </div>
                  {globalSearchError && (
                    <div className="empty-note">{globalSearchError}</div>
                  )}
                  {!globalSearchLoading &&
                    !globalSearchError &&
                    globalSearchResults.length === 0 && (
                      <div className="empty-note">没有匹配的卡片。</div>
                    )}
                  {globalSearchResults.map((card) => (
                    <button
                      type="button"
                      key={card.id}
                      className="card-search-row"
                      onClick={() => focusSearchCard(card)}
                    >
                      <span className="card-search-title">
                        {card.title || '未命名知识卡片'}
                      </span>
                      {card.path && (
                        <span className="card-search-path">{card.path}</span>
                      )}
                      {card.summary && (
                        <span className="card-search-summary">{card.summary}</span>
                      )}
                    </button>
                  ))}
                  {globalSearchTotal > globalSearchResults.length && (
                    <div className="section-meta search-more-note">
                      仅显示前 {globalSearchResults.length} 张，请输入更精确的关键词。
                    </div>
                  )}
                </div>
              )}
            </div>

            {state.agents.length > 0 && (
              <>
                <div className="section-title">
                  <span>访问锚点</span>
                  <span className="section-meta">点击切换该锚点视图</span>
                </div>
                <div className="anchor-list">
                  {state.agents.map((agent) => {
                    const dimX =
                      state.dimensions.find((dim) => dim.id === agent.dimX) ??
                      state.dimensions[0];
                    const dimY =
                      state.dimensions.find((dim) => dim.id === agent.dimY) ??
                      state.dimensions[1];
                    return (
                      <button
                        type="button"
                        className="anchor-list-row"
                        key={agent.id}
                        onClick={() => {
                          selectAnchor(agent);
                          focusSpherePoint(pairToSphere(agent.a, agent.b));
                        }}
                      >
                        <MapPin size={14} />
                        <span className="anchor-list-info">
                          <b>{agent.name}</b>
                          <small>
                            {dimX.name} × {dimY.name}
                          </small>
                        </span>
                        <span className="anchor-coords">
                          {formatValue(agent.a)}, {formatValue(agent.b)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            <div className="hint-block">
              <div className="hint-line">
                <b>拖空白处</b>：旋转球面，看看其他方向的卡片分布。
              </div>
              <div className="hint-line">
                <b>滚轮</b>：放大局部；被折叠的卡片会散开，单张卡片显示标题。
              </div>
              <div className="hint-line">
                <b>点像素点</b>：展开该处因屏幕拥挤而被折叠的卡片列表。
              </div>
              <div className="hint-line">
                <b>访问锚点</b>：agent 的召回位置，用小球形锚点标记。
              </div>
            </div>

            <div className="quick-actions">
              <button type="button" className="btn" onClick={addText}>
                <Plus size={14} /> 添加知识卡片
              </button>
              <button type="button" className="btn" onClick={addAnchor}>
                <MapPin size={14} /> 添加锚点
              </button>
              <button type="button" className="btn" onClick={() => setDimsOpen(true)}>
                <Layers size={14} /> 管理维度
              </button>
            </div>
          </div>
        )}

        {selectedText && (
          <div className="inspector-body">
            <label className="field">
              <span>标题</span>
              <input
                type="text"
                value={selectedText.title}
                onChange={(event) =>
                  updateText(selectedText.id, { title: event.target.value, updatedAt: Date.now() })
                }
                placeholder="知识卡片标题"
              />
            </label>
            <label className="field">
              <span>原文 path</span>
              <div className="path-field">
                <input
                  type="text"
                  value={selectedText.path}
                  onChange={(event) =>
                    updateText(selectedText.id, { path: event.target.value, updatedAt: Date.now() })
                  }
                  placeholder="notes/example.md"
                />
                <CopyPathButton path={selectedText.path} />
              </div>
            </label>
            <label className="field">
              <span>
                短说明
                <em className="field-count">
                  {selectedText.summary.length}/{CARD_SUMMARY_MAX_LENGTH}
                </em>
              </span>
              <textarea
                rows={2}
                maxLength={CARD_SUMMARY_MAX_LENGTH}
                value={selectedText.summary}
                onChange={(event) =>
                  updateText(selectedText.id, {
                    summary: event.target.value.slice(0, CARD_SUMMARY_MAX_LENGTH),
                    updatedAt: Date.now(),
                  })
                }
                placeholder="一句话说明；长文本留在 path 指向的原文里"
              />
            </label>

            <div className="section-title">
              <span>全部维度</span>
              <span className="section-meta">0 = ∞</span>
            </div>
            <div className="dim-editor-list">
              {state.dimensions.map((dim) => {
                const value = getValue(selectedText, dim.id);
                return (
                  <div className="dim-editor-row" key={dim.id}>
                    <div className="dim-editor-name">
                      <i style={{ background: dim.color }} />
                      <span>{dim.name}</span>
                      {dim.id === state.view.dimX && (
                        <em className="axis-flag">X</em>
                      )}
                      {dim.id === state.view.dimY && (
                        <em className="axis-flag">Y</em>
                      )}
                    </div>
                    <div className="dim-editor-input">
                      <EditableNumber
                        value={value}
                        onChange={(next) =>
                          updateTextValue(selectedText.id, dim.id, next)
                        }
                        ariaLabel={`${selectedText.title} 的 ${dim.name}`}
                      />
                      {value === 0 && (
                        <span className="infinity-badge" title="0 对应无穷远点">
                          ∞
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="micro-note">
              当前映射：{axisDimX.name}（X） × {axisDimY.name}（Y）。
              拖动地图上的知识卡片会反向修改这两个坐标；其余维度不进入坐标，只在这里显示数值。
            </p>

            <div className="danger-row">
              <button
                type="button"
                className="btn"
                onClick={() =>
                  focusSpherePoint(
                    pairToSphere(
                      getValue(selectedText, state.view.dimX),
                      getValue(selectedText, state.view.dimY),
                    ),
                  )
                }
              >
                <Compass size={14} /> 居中查看
              </button>
              <button
                type="button"
                className="btn danger"
                onClick={() => deleteText(selectedText.id)}
              >
                <Trash2 size={14} /> 删除文本
              </button>
            </div>
          </div>
        )}

        {selectedAgent && (
          <div className="inspector-body">
            <label className="field">
              <span>名称</span>
              <input
                type="text"
                value={selectedAgent.name}
                onChange={(event) =>
                  updateAgentName(selectedAgent.id, event.target.value)
                }
                placeholder="访问锚点名称"
              />
            </label>
            <div className="meta-line">
              锚点坐标 <b>{formatValue(selectedAgent.a)}, {formatValue(selectedAgent.b)}</b>{' '}
              · 拖动地图上的小锚点可反算修改
            </div>

            <div className="section-title">
              <span>该 agent 查看的坐标（仅 2 个）</span>
              <span className="section-meta">球极投影</span>
            </div>
            <div className="map-select-grid">
              <label className="field compact">
                <span>横轴 X · 向右为正</span>
                <select
                  value={selectedAgent.dimX}
                  onChange={(event) =>
                    changeViewDim('dimX', event.target.value)
                  }
                >
                  {state.dimensions.map((dim) => (
                    <option key={dim.id} value={dim.id}>
                      {dim.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field compact">
                <span>纵轴 Y · 向上为正</span>
                <select
                  value={selectedAgent.dimY}
                  onChange={(event) =>
                    changeViewDim('dimY', event.target.value)
                  }
                >
                  {state.dimensions.map((dim) => (
                    <option key={dim.id} value={dim.id}>
                      {dim.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="micro-note">
              选中该 agent 时，画布切到它查看的这两个坐标。其余{' '}
              {Math.max(0, state.dimensions.length - 2)} 个维度不映射为坐标，在下面每条召回里以数值显示。
            </p>

            <div className="section-title">
              <span>锚点召回</span>
              <span className="section-meta">
                {recallRows.length} 条 · 球面角距由近到远
              </span>
            </div>
            <div className="recall-list">
              {recallRows.length === 0 && (
                <div className="empty-note">地图上还没有知识卡片。</div>
              )}
              {recallRows.slice(0, recallLimit).map((row, index) => {
                const otherDims = state.dimensions.filter(
                  (dim) =>
                    dim.id !== state.view.dimX && dim.id !== state.view.dimY,
                );
                const isHighlighted =
                  highlightTextId === row.text.id ||
                  (selection?.kind === 'text' && selection.id === row.text.id);
                return (
                  <button
                    type="button"
                    key={row.text.id}
                    className={`recall-row${isHighlighted ? ' is-highlighted' : ''}`}
                    onClick={() => {
                      setSelection({ kind: 'text', id: row.text.id });
                      focusSpherePoint(row.sphere);
                    }}
                    onPointerEnter={() => setHoverTextId(row.text.id)}
                    onPointerLeave={() => setHoverTextId(null)}
                  >
                    <div className="recall-row-top">
                      <span className="recall-rank">
                        {String(index + 1).padStart(2, '0')}
                      </span>
                      <span className="recall-title">
                        {row.text.title || '未命名卡片'}
                      </span>
                      <span className="recall-score">
                        {row.distance.toFixed(2)} rad
                      </span>
                    </div>
                    {row.text.path.trim() && (
                      <span className="recall-path">{row.text.path.trim()}</span>
                    )}
                    <div className="recall-pair">
                      <span>
                        <i style={{ background: axisDimX.color }} />
                        {axisDimX.name} {formatValue(row.a)}
                      </span>
                      <span>
                        <i style={{ background: axisDimY.color }} />
                        {axisDimY.name} {formatValue(row.b)}
                      </span>
                      {row.atInfinity && (
                        <span className="recall-infinity-tag">无穷远点</span>
                      )}
                    </div>
                    {otherDims.length > 0 && (
                      <div className="recall-other-dims">
                        {otherDims.map((dim) => (
                          <span key={dim.id} className="mini-dim">
                            <i style={{ background: dim.color }} />
                            {dim.name} {formatValue(getValue(row.text, dim.id))}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
            {recallRows.length > recallLimit && (
              <button
                type="button"
                className="btn ghost show-more-btn"
                onClick={() => setRecallLimit((value) => value + 50)}
              >
                显示更多 · 已显示 {recallLimit} / {recallRows.length}
              </button>
            )}

            <div className="danger-row">
              <button
                type="button"
                className="btn danger"
                onClick={() => deleteAgent(selectedAgent.id)}
              >
                <Trash2 size={14} /> 删除访问锚点
              </button>
            </div>
          </div>
        )}

        <div className="inspector-foot">
          {saveStatus === 'saving'
            ? '本地 SQLite 保存中…'
            : saveStatus === 'error'
              ? `保存失败：${saveError ?? '未知错误'}`
              : '本地 SQLite 自动保存 · 长文本按 path 访问'}
        </div>
      </aside>

      {dimsOpen && (
        <div
          className="modal-backdrop"
          data-interactive
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) setDimsOpen(false);
          }}
        >
          <div className="modal" role="dialog" aria-modal="true" aria-label="维度管理">
            <div className="modal-head">
              <div>
                <div className="eyebrow">DIMENSIONS</div>
                <h2>维度管理</h2>
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setDimsOpen(false)}
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </div>
            <p className="modal-note">
              每个文本默认拥有所有维度（缺省为 0）。画布每次只把其中两个维度球极化映射到 2D 平面；更多维度只显示数值，不映射。维度数量不设上限，颜色会自动延展。
            </p>
            <div className="dim-manage-list">
              {state.dimensions.map((dim) => (
                <div className="dim-manage-row" key={dim.id}>
                  <span className="dim-swatch" style={{ background: dim.color }} />
                  <input
                    type="text"
                    value={dim.name}
                    maxLength={12}
                    onChange={(event) => renameDimension(dim.id, event.target.value)}
                    aria-label="维度名称"
                  />
                  <button
                    type="button"
                    className="icon-btn subtle"
                    onClick={() => removeDimension(dim.id)}
                    disabled={state.dimensions.length <= 2}
                    title={
                      state.dimensions.length <= 2
                        ? '至少保留 2 个维度'
                        : '删除维度'
                    }
                    aria-label="删除维度"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
            <form
              className="add-dim-form"
              onSubmit={(event) => {
                event.preventDefault();
                addDimension();
              }}
            >
              <input
                type="text"
                value={newDimName}
                maxLength={12}
                placeholder="新维度名称"
                onChange={(event) => setNewDimName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    addDimension();
                  }
                }}
              />
              <button
                type="submit"
                className="btn primary"
                disabled={!newDimName.trim()}
              >
                <Plus size={14} /> 添加维度
              </button>
            </form>
            <div className="modal-actions">
              <button type="button" className="btn ghost" onClick={resetSample}>
                <RotateCcw size={14} /> 重置示例
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => setDimsOpen(false)}
              >
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}