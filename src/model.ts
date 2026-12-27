export type Dimension = {
  id: string;
  name: string;
  color: string;
};

export type TextItem = {
  id: string;
  title: string;
  body: string;
  values: Record<string, number>;
  createdAt: number;
};

/**
 * Agents are not canvas nodes. Each one is only an access anchor (a pin with
 * an orb) placed at a canvas coordinate on the shared 2D map.
 */
export type AgentAnchor = {
  id: string;
  name: string;
  x: number;
  y: number;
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
  /** The ONE pair of coordinates currently mapped onto the 2D map. */
  view: ViewDims;
};

export type Selection =
  | { kind: 'text'; id: string }
  | { kind: 'agent'; id: string }
  | null;

export type Viewport = {
  x: number;
  y: number;
  zoom: number;
};

export type Projection = {
  magnitude: number;
  rho: number;
  angle: number;
  atInfinity: boolean;
  /** Offset in world px relative to the map origin (screen y is down). */
  dx: number;
  dy: number;
};

export const STORAGE_KEY = 'text-recall-map-v1';
export const MAP_RADIUS = 410;
export const MIN_ZOOM = 0.35;
export const MAX_ZOOM = 2.6;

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

/**
 * Spherical-polar map for ONE pair of coordinates (a, b) on the shared 2D map.
 *
 *   m = sqrt(a² + b²)
 *   rho = R / (1 + m)      →  large |v| (both signs) collapses to the origin
 *   angle = atan2(b, a)    →  direction preserved; sign flip goes opposite
 *   (a, b) = (0, 0)        →  the designated infinity point on the map rim
 *
 * Only two coordinates are ever projected. All other dimensions stay numeric.
 */
export function projectPair(a: number, b: number, radius: number): Projection {
  const safeA = Number.isFinite(a) ? a : 0;
  const safeB = Number.isFinite(b) ? b : 0;
  const magnitude = Math.hypot(safeA, safeB);

  if (magnitude < 1e-12) {
    return {
      magnitude: 0,
      rho: 1,
      angle: Math.PI / 2,
      atInfinity: true,
      dx: 0,
      dy: -radius,
    };
  }

  const rho = 1 / (1 + magnitude);
  const angle = Math.atan2(safeB, safeA);
  return {
    magnitude,
    rho,
    angle,
    atInfinity: false,
    dx: radius * rho * Math.cos(angle),
    dy: -radius * rho * Math.sin(angle),
  };
}

/**
 * Inverse of projectPair, used while dragging a text marker on the 2D map.
 * The outer rim is reserved for the infinity point (0, 0).
 */
export function inversePair(dx: number, dy: number, radius: number): { a: number; b: number } {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || radius <= 0) {
    return { a: 0, b: 0 };
  }
  const distance = Math.hypot(dx, dy);
  const rho = distance / radius;

  if (rho >= 0.985) return { a: 0, b: 0 };

  const safeRho = clamp(rho, 0.012, 0.985);
  const magnitude = 1 / safeRho - 1;
  const angle = Math.atan2(-dy, dx);
  return {
    a: roundValue(magnitude * Math.cos(angle)),
    b: roundValue(magnitude * Math.sin(angle)),
  };
}

export function markerColorForText(textId: string): string {
  let hash = 0;
  for (let i = 0; i < textId.length; i += 1) {
    hash = (hash * 31 + textId.charCodeAt(i)) >>> 0;
  }
  return TEXT_MARKER_COLORS[hash % TEXT_MARKER_COLORS.length];
}

export type TextMapPoint = Projection & {
  text: TextItem;
  a: number;
  b: number;
};

export function projectText(text: TextItem, dimX: string, dimY: string): TextMapPoint {
  const a = getValue(text, dimX);
  const b = getValue(text, dimY);
  return { text, a, b, ...projectPair(a, b, MAP_RADIUS) };
}

export function createDefaultState(): CanvasState {
  const dimensions: Dimension[] = [
    { id: 'dim-semantic', name: '语义', color: DIMENSION_COLORS[0] },
    { id: 'dim-time', name: '时间', color: DIMENSION_COLORS[1] },
    { id: 'dim-mood', name: '情绪', color: DIMENSION_COLORS[2] },
    { id: 'dim-link', name: '关联', color: DIMENSION_COLORS[3] },
    { id: 'dim-source', name: '来源', color: DIMENSION_COLORS[4] },
  ];

  const texts: TextItem[] = [
    {
      id: 'text-vector',
      title: '向量召回笔记',
      body: '两个坐标做球极投影，其余维度只做数值检查。',
      createdAt: 1,
      values: {
        'dim-semantic': 8.5,
        'dim-time': 3.2,
        'dim-mood': 0,
        'dim-link': 2.1,
        'dim-source': 1.2,
      },
    },
    {
      id: 'text-polar',
      title: '极坐标与反转',
      body: '把 (x, y) 变成 (ρ, θ)；坐标轴翻转时方向也翻转。',
      createdAt: 2,
      values: {
        'dim-semantic': -6.4,
        'dim-time': 2,
        'dim-mood': 1.5,
        'dim-link': 0,
        'dim-source': -1.8,
      },
    },
    {
      id: 'text-infinity',
      title: '无穷远点 ∞',
      body: '映射的两个坐标同时为 0，落在 2D 地图的无穷远边界。',
      createdAt: 3,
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
      title: '大数坍缩点',
      body: '同号、异号的大数都挤到地图原点附近。',
      createdAt: 4,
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
      body: '很小但非零的坐标：贴近无穷远边界，仍留有一丝信号。',
      createdAt: 5,
      values: {
        'dim-semantic': 0.06,
        'dim-time': 0.08,
        'dim-mood': 0.01,
        'dim-link': 0,
        'dim-source': 0,
      },
    },
    {
      id: 'text-layout',
      title: '另一对维度',
      body: '切换映射的两个坐标，同一批文本会在 2D 地图上重新排布。',
      createdAt: 6,
      values: {
        'dim-semantic': -0.6,
        'dim-time': 1.2,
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
      x: 120,
      y: 75,
      dimX: 'dim-semantic',
      dimY: 'dim-time',
    },
    {
      id: 'agent-b',
      name: '访问锚点 B',
      x: -240,
      y: 120,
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
  return {
    id: nextId('text'),
    title: '新文本',
    body: '在右侧写入内容，并给各个维度填值；0 表示无穷远点。',
    createdAt: Date.now(),
    values,
  };
}

export function createAgentAnchor(
  dimensions: Dimension[],
  x: number,
  y: number,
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
    x,
    y,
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

export type AnchorRecallRow = {
  text: TextItem;
  point: TextMapPoint;
  distance: number;
};

/**
 * Anchor recall is purely spatial on the 2D map: the closer a text marker is
 * to the agent's access anchor, the earlier it is recalled.
 */
export function computeAnchorRecall(state: CanvasState, agent: AgentAnchor): AnchorRecallRow[] {
  const rows: AnchorRecallRow[] = state.texts.map((text) => {
    const point = projectText(text, state.view.dimX, state.view.dimY);
    const distance = Math.hypot(point.dx - agent.x, point.dy - agent.y);
    return { text, point, distance };
  });

  rows.sort((left, right) => {
    if (left.distance !== right.distance) return left.distance - right.distance;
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
        : DIMENSION_COLORS[dimensions.length % DIMENSION_COLORS.length];
    seenDimIds.add(id);
    dimensions.push({ id, name, color });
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
    texts.push({
      id: item.id,
      title: typeof item.title === 'string' ? item.title : '未命名文本',
      body: typeof item.body === 'string' ? item.body : '',
      createdAt:
        typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
      values,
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
      x: typeof item.x === 'number' && Number.isFinite(item.x) ? item.x : 0,
      y: typeof item.y === 'number' && Number.isFinite(item.y) ? item.y : 0,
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

export function loadState(): CanvasState {
  if (typeof window === 'undefined') return createDefaultState();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return createDefaultState();
    return normalizeState(JSON.parse(raw));
  } catch {
    return createDefaultState();
  }
}

export function saveState(state: CanvasState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        dimensions: state.dimensions,
        texts: state.texts,
        agents: state.agents,
        view: state.view,
      }),
    );
  } catch {
    // Storage may be unavailable; the map still works in memory.
  }
}