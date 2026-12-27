import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  Layers,
  MapPin,
  Maximize2,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import {
  clampZoom,
  computeAnchorRecall,
  createAgentAnchor,
  createDefaultState,
  createEmptyText,
  DIMENSION_COLORS,
  ensureDistinctPair,
  formatValue,
  getValue,
  inversePair,
  loadState,
  markerColorForText,
  MAP_RADIUS,
  normalizeState,
  projectPair,
  projectText,
  roundValue,
  saveState,
  STORAGE_KEY,
  type AgentAnchor,
  type CanvasState,
  type Dimension,
  type Selection,
  type TextItem,
  type TextMapPoint,
  type Viewport,
} from './model';

function createInitialViewport(): Viewport {
  const width = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const height = typeof window !== 'undefined' ? window.innerHeight : 900;
  const visibleWidth = Math.max(540, width - 410);
  const topInset = 100;
  const bottomInset = 145;
  const usableHeight = Math.max(320, height - topInset - bottomInset);
  const zoom = clampZoom(
    Math.min(
      1,
      visibleWidth / (2 * MAP_RADIUS + 170),
      usableHeight / (2 * MAP_RADIUS + 40),
    ),
  );
  return {
    x: Math.round(visibleWidth / 2),
    y: Math.round(topInset + usableHeight / 2),
    zoom,
  };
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

const GRID_VALUES = [-16, -8, -4, -2, -1, -0.5, -0.25, 0.25, 0.5, 1, 2, 4, 8, 16];
const GRID_SAMPLES = 97;

function sampleInfiniteAxis(t: number): number {
  const sign = t < 0 ? -1 : 1;
  return sign * (Math.exp(Math.abs(t) * 3.8) - 1);
}

function buildGraticulePath(fixed: number, mode: 'a' | 'b', radius: number): string {
  const segments: string[] = [];
  for (let index = 0; index < GRID_SAMPLES; index += 1) {
    const t = -1 + (2 * index) / (GRID_SAMPLES - 1);
    const varying = sampleInfiniteAxis(t);
    const point =
      mode === 'a'
        ? projectPair(fixed, varying, radius)
        : projectPair(varying, fixed, radius);
    segments.push(`${index === 0 ? 'M' : 'L'} ${point.dx.toFixed(1)} ${point.dy.toFixed(1)}`);
  }
  return segments.join(' ');
}

const GRATICULE_PATHS = GRID_VALUES.flatMap((value) => [
  {
    key: `a-${value}`,
    d: buildGraticulePath(value, 'a', MAP_RADIUS),
    major: Math.abs(value) === 0.25 || Math.abs(value) === 1 || Math.abs(value) === 4,
  },
  {
    key: `b-${value}`,
    d: buildGraticulePath(value, 'b', MAP_RADIUS),
    major: Math.abs(value) === 0.25 || Math.abs(value) === 1 || Math.abs(value) === 4,
  },
]);

function MapChart({ dimX, dimY }: { dimX: Dimension; dimY: Dimension }) {
  const xTicks = GRID_VALUES.filter((value) => Math.abs(value) <= 8).map((value) => ({
    value,
    point: projectPair(value, 0, MAP_RADIUS),
  }));
  const yTicks = GRID_VALUES.filter((value) => Math.abs(value) <= 8).map((value) => ({
    value,
    point: projectPair(0, value, MAP_RADIUS),
  }));

  return (
    <svg
      className="map-svg"
      viewBox="-680 -520 1360 1040"
      width={1360}
      height={1040}
      style={{ left: -680, top: -520 }}
      aria-label="2D 投影地图"
    >
      <g className="projection-grid">
        {GRATICULE_PATHS.map((path) => (
          <path
            key={path.key}
            d={path.d}
            fill="none"
            stroke={
              path.major
                ? 'rgba(205, 220, 213, 0.22)'
                : 'rgba(205, 220, 213, 0.12)'
            }
            strokeWidth={path.major ? 1 : 0.8}
          />
        ))}
      </g>

      <line
        x1={-MAP_RADIUS}
        y1={0}
        x2={MAP_RADIUS}
        y2={0}
        stroke="rgba(216, 228, 222, 0.42)"
        strokeWidth="1.1"
      />
      <line
        x1={0}
        y1={-MAP_RADIUS}
        x2={0}
        y2={MAP_RADIUS}
        stroke="rgba(216, 228, 222, 0.42)"
        strokeWidth="1.1"
      />

      {xTicks.map(({ value, point }) => (
        <line
          key={`tx-${value}`}
          x1={point.dx}
          y1={-3.5}
          x2={point.dx}
          y2={3.5}
          stroke="rgba(210, 223, 217, 0.48)"
          strokeWidth="1"
        />
      ))}
      {yTicks.map(({ value, point }) => (
        <line
          key={`ty-${value}`}
          x1={-3.5}
          y1={point.dy}
          x2={3.5}
          y2={point.dy}
          stroke="rgba(210, 223, 217, 0.48)"
          strokeWidth="1"
        />
      ))}

      <path d={`M ${MAP_RADIUS} 0 l -10 -5 v 10 z`} fill="rgba(216, 228, 222, 0.62)" />
      <path d={`M 0 ${-MAP_RADIUS} l -5 10 h 10 z`} fill="rgba(216, 228, 222, 0.62)" />

      <g transform={`translate(0 ${-MAP_RADIUS})`}>
        <text
          x={9}
          y={5}
          fontSize="15"
          fontWeight="600"
          fill="rgba(231, 238, 235, 0.76)"
          style={{ pointerEvents: 'none', userSelect: 'none' }}
        >
          ∞
        </text>
      </g>

      <g className="map-origin-mark">
        <line
          x1={-8}
          y1={0}
          x2={8}
          y2={0}
          stroke="rgba(214, 226, 220, 0.55)"
          strokeWidth="1"
        />
        <line
          x1={0}
          y1={-8}
          x2={0}
          y2={8}
          stroke="rgba(214, 226, 220, 0.55)"
          strokeWidth="1"
        />
        <circle cx={0} cy={0} r={2.4} fill="rgba(230, 238, 234, 0.9)" />
        <text
          x={12}
          y={21}
          fontSize="13"
          fill="rgba(218, 229, 223, 0.82)"
          style={{ pointerEvents: 'none', userSelect: 'none' }}
        >
          原点 · 大值汇聚
        </text>
      </g>

      <text
        x={MAP_RADIUS + 28}
        y={-14}
        textAnchor="start"
        fontSize="17"
        fontWeight="600"
        fill="rgba(242, 246, 244, 0.98)"
        style={{ pointerEvents: 'none', userSelect: 'none' }}
      >
        X · {dimX.name} +
      </text>
      <text
        x={-MAP_RADIUS - 28}
        y={-14}
        textAnchor="end"
        fontSize="15"
        fill="rgba(210, 220, 215, 0.78)"
        style={{ pointerEvents: 'none', userSelect: 'none' }}
      >
        X · {dimX.name} −
      </text>
      <text
        x={-MAP_RADIUS - 28}
        y={-MAP_RADIUS + 4}
        textAnchor="start"
        fontSize="17"
        fontWeight="600"
        fill="rgba(242, 246, 244, 0.98)"
        style={{ pointerEvents: 'none', userSelect: 'none' }}
      >
        Y · {dimY.name} +
      </text>
      <text
        x={-MAP_RADIUS - 28}
        y={MAP_RADIUS + 4}
        textAnchor="start"
        fontSize="15"
        fill="rgba(210, 220, 215, 0.78)"
        style={{ pointerEvents: 'none', userSelect: 'none' }}
      >
        Y · {dimY.name} −
      </text>
    </svg>
  );
}

function TextMarkerView({
  text,
  point,
  dimX,
  dimY,
  selected,
  highlighted,
  labelScale,
  onPointerDown,
  onHover,
}: {
  text: TextItem;
  point: TextMapPoint;
  dimX: Dimension;
  dimY: Dimension;
  selected: boolean;
  highlighted: boolean;
  labelScale: number;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>, text: TextItem) => void;
  onHover: (textId: string | null) => void;
}) {
  const color = markerColorForText(text.id);
  let labelPos: 'right' | 'left' | 'below' | 'above' = 'right';
  if (point.atInfinity) labelPos = 'above';
  else if (point.rho < 0.02) labelPos = 'below';
  else if (point.rho < 0.35) {
    const mostlyHorizontal = Math.abs(point.dx) >= Math.abs(point.dy) * 2.2;
    if (mostlyHorizontal) labelPos = point.dx < 0 ? 'left' : 'right';
    else labelPos = point.dy < 0 ? 'above' : 'below';
  }
  else if (point.dy > MAP_RADIUS * 0.82) labelPos = 'above';
  else if (point.dy < -MAP_RADIUS * 0.82) labelPos = 'below';
  else if (point.dx < -MAP_RADIUS * 0.28) labelPos = 'left';

  return (
    <div
      className={`map-text-marker${selected ? ' is-selected' : ''}${highlighted ? ' is-highlighted' : ''}`}
      data-interactive
      data-node-type="text"
      data-text-id={text.id}
      style={{ left: point.dx, top: point.dy, zIndex: selected ? 44 : highlighted ? 38 : 24 }}
      onPointerDown={(event) => onPointerDown(event, text)}
      onPointerEnter={() => onHover(text.id)}
      onPointerLeave={() => onHover(null)}
    >
      <div
        className="marker-inner"
        style={{ transform: `scale(${labelScale})` }}
      >
        <span className="marker-halo" style={{ background: color }} />
        <span className="marker-dot" style={{ background: color }} />
        <div className={`marker-label pos-${labelPos}`}>
          <div className="marker-title">{text.title || '未命名文本'}</div>
          <div className="marker-meta">
            {dimX.name} {formatValue(point.a)} · {dimY.name} {formatValue(point.b)}
            {point.atInfinity ? ' · ∞' : ''}
          </div>
        </div>
      </div>
    </div>
  );
}

function AnchorPinView({
  agent,
  dimX,
  dimY,
  selected,
  labelScale,
  onPointerDown,
}: {
  agent: AgentAnchor;
  dimX: Dimension;
  dimY: Dimension;
  selected: boolean;
  labelScale: number;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>, agent: AgentAnchor) => void;
}) {
  return (
    <div
      className={`anchor-wrap${selected ? ' is-selected' : ''}`}
      data-interactive
      data-anchor-id={agent.id}
      style={{ left: agent.x, top: agent.y, zIndex: selected ? 46 : 30 }}
      onPointerDown={(event) => onPointerDown(event, agent)}
      aria-label={`${agent.name} 访问锚点`}
    >
      <div
        className="anchor-inner"
        style={{ transform: `scale(${labelScale})` }}
      >
        <span className="anchor-hit" />
        <span className="anchor-orb" aria-hidden="true" />
        <div className="anchor-label">
          <span className="anchor-name">{agent.name}</span>
          <span className="anchor-pair">
            {dimX.name} × {dimY.name}
          </span>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [state, setState] = useState<CanvasState>(() => loadState());
  const [selection, setSelection] = useState<Selection>(null);
  const [viewport, setViewport] = useState<Viewport>(() => createInitialViewport());
  const [hoverTextId, setHoverTextId] = useState<string | null>(null);
  const [dimsOpen, setDimsOpen] = useState(false);
  const [newDimName, setNewDimName] = useState('');
  const canvasRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    saveState(state);
  }, [state]);

  const selectedText =
    selection?.kind === 'text' ? state.texts.find((text) => text.id === selection.id) ?? null : null;
  const selectedAgent =
    selection?.kind === 'agent' ? state.agents.find((agent) => agent.id === selection.id) ?? null : null;
  const axisDimX =
    state.dimensions.find((dim) => dim.id === state.view.dimX) ?? state.dimensions[0];
  const axisDimY =
    state.dimensions.find((dim) => dim.id === state.view.dimY) ?? state.dimensions[1];
  const highlightTextId = hoverTextId ?? (selectedText ? selectedText.id : null);
  const projectedTexts = state.texts.map((text) => ({
    text,
    point: projectText(text, state.view.dimX, state.view.dimY),
  }));

  const stopDragListeners = (move: (event: PointerEvent) => void, up: () => void) => {
    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      document.body.classList.remove('is-dragging');
      up();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
    document.body.classList.add('is-dragging');
  };

  const handlePanPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as Element;
    if (target.closest('[data-interactive]') || target.closest('button,input,textarea,select')) return;

    const startX = event.clientX;
    const startY = event.clientY;
    const startViewportX = viewport.x;
    const startViewportY = viewport.y;
    let moved = false;

    stopDragListeners(
      (moveEvent) => {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > 3) moved = true;
        setViewport((current) => ({
          ...current,
          x: startViewportX + (moveEvent.clientX - startX),
          y: startViewportY + (moveEvent.clientY - startY),
        }));
      },
      () => {
        if (!moved) setSelection(null);
      },
    );
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const pointerX = event.clientX - rect.left;
    const pointerY = event.clientY - rect.top;
    const factor = Math.exp(-event.deltaY * 0.0012);
    setViewport((current) => {
      const nextZoom = clampZoom(current.zoom * factor);
      const worldX = (pointerX - current.x) / current.zoom;
      const worldY = (pointerY - current.y) / current.zoom;
      return {
        zoom: nextZoom,
        x: pointerX - worldX * nextZoom,
        y: pointerY - worldY * nextZoom,
      };
    });
  };

  const clientToWorld = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: (clientX - rect.left - viewport.x) / viewport.zoom,
      y: (clientY - rect.top - viewport.y) / viewport.zoom,
    };
  };

  const startDragText = (event: ReactPointerEvent<HTMLDivElement>, text: TextItem) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    setSelection({ kind: 'text', id: text.id });
    setHoverTextId(text.id);

    const dimX = state.view.dimX;
    const dimY = state.view.dimY;
    const startWorld = clientToWorld(event.clientX, event.clientY);
    const startPoint = projectPair(getValue(text, dimX), getValue(text, dimY), MAP_RADIUS);
    const offsetX = startPoint.dx - startWorld.x;
    const offsetY = startPoint.dy - startWorld.y;

    stopDragListeners(
      (moveEvent) => {
        const world = clientToWorld(moveEvent.clientX, moveEvent.clientY);
        const pair = inversePair(world.x + offsetX, world.y + offsetY, MAP_RADIUS);
        setState((current) => ({
          ...current,
          texts: current.texts.map((item) =>
            item.id === text.id
              ? {
                  ...item,
                  values: {
                    ...item.values,
                    [dimX]: pair.a,
                    [dimY]: pair.b,
                  },
                }
              : item,
          ),
        }));
      },
      () => setHoverTextId(null),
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
    selectAnchor(agent);

    const startWorld = clientToWorld(event.clientX, event.clientY);
    const offsetX = agent.x - startWorld.x;
    const offsetY = agent.y - startWorld.y;

    stopDragListeners(
      (moveEvent) => {
        const world = clientToWorld(moveEvent.clientX, moveEvent.clientY);
        const nextX = Math.round(world.x + offsetX);
        const nextY = Math.round(world.y + offsetY);
        setState((current) => ({
          ...current,
          agents: current.agents.map((item) =>
            item.id === agent.id ? { ...item, x: nextX, y: nextY } : item,
          ),
        }));
      },
      () => undefined,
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

  const addText = () => {
    const text = createEmptyText(state.dimensions);
    setState((current) => ({ ...current, texts: [...current.texts, text] }));
    setSelection({ kind: 'text', id: text.id });
    setHoverTextId(null);
  };

  const addAnchor = () => {
    const width = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const height = typeof window !== 'undefined' ? window.innerHeight : 900;
    const visibleWidth = Math.max(540, width - 410);
    const centerWorldX = (visibleWidth / 2 - viewport.x) / viewport.zoom;
    const centerWorldY = (height / 2 - viewport.y) / viewport.zoom;
    const offset = (state.agents.length % 4) * 46;
    let x = Math.round(centerWorldX - 70 + offset);
    let y = Math.round(centerWorldY + 58);
    const distance = Math.hypot(x, y);
    if (distance > MAP_RADIUS - 34) {
      const scale = (MAP_RADIUS - 34) / distance;
      x = Math.round(x * scale);
      y = Math.round(y * scale);
    }
    const anchor = createAgentAnchor(
      state.dimensions,
      x,
      y,
      state.agents.length,
      state.view,
    );
    setState((current) => ({ ...current, agents: [...current.agents, anchor] }));
    setSelection({ kind: 'agent', id: anchor.id });
  };

  const resetView = () => {
    setViewport(createInitialViewport());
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
    const id = `dim-${Math.random().toString(36).slice(2, 10)}`;
    const color = DIMENSION_COLORS[state.dimensions.length % DIMENSION_COLORS.length];
    setState((current) => ({
      ...current,
      dimensions: [...current.dimensions, { id, name, color }],
      texts: current.texts.map((text) => ({
        ...text,
        values: { ...text.values, [id]: 0 },
      })),
    }));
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
    if (!window.confirm('重置为示例地图？当前文本、访问锚点和维度都会被替换。')) return;
    window.localStorage.removeItem(STORAGE_KEY);
    const fresh = createDefaultState();
    setState(normalizeState(fresh));
    setSelection(null);
    setHoverTextId(null);
    setViewport(createInitialViewport());
    setDimsOpen(false);
  };

  const recallRows = selectedAgent ? computeAnchorRecall(state, selectedAgent) : [];
  const labelScale = 1 / viewport.zoom;

  return (
    <div className="app">
      <div
        ref={canvasRef}
        className="canvas-root"
        onPointerDown={handlePanPointerDown}
        onWheel={handleWheel}
      >
        <div
          className="world"
          style={{
            transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
          }}
        >
          <div className="map-chart">
            <MapChart dimX={axisDimX} dimY={axisDimY} />
          </div>

          {projectedTexts.map(({ text, point }) => (
            <TextMarkerView
              key={text.id}
              text={text}
              point={point}
              dimX={axisDimX}
              dimY={axisDimY}
              selected={selection?.kind === 'text' && selection.id === text.id}
              highlighted={highlightTextId === text.id}
              labelScale={labelScale}
              onPointerDown={startDragText}
              onHover={setHoverTextId}
            />
          ))}

          {state.agents.map((agent) => (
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
              selected={selection?.kind === 'agent' && selection.id === agent.id}
              labelScale={labelScale}
              onPointerDown={startDragAnchor}
            />
          ))}
        </div>
      </div>

      <header className="topbar" data-interactive>
        <div className="brand">
          <div className="brand-mark">
            <span className="brand-orbit" />
          </div>
          <div>
            <h1>文本召回画布</h1>
            <p>2D 投影地图 · 所有文本标记在同一张坐标图上</p>
          </div>
        </div>
        <div className="topbar-right">
          <div className="axis-picker" data-interactive>
            <label className="axis-select">
              <span className="axis-key">X</span>
              <select
                value={state.view.dimX}
                onChange={(event) => changeViewDim('dimX', event.target.value)}
                aria-label="映射横轴维度"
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
                aria-label="映射纵轴维度"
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
              <Plus size={15} /> 文本节点
            </button>
            <button type="button" className="btn" onClick={addAnchor}>
              <MapPin size={15} /> 访问锚点
            </button>
            <button type="button" className="btn" onClick={() => setDimsOpen(true)}>
              <Layers size={15} /> 维度
            </button>
            <button
              type="button"
              className="btn icon-only"
              onClick={resetView}
              title="重置视图"
              aria-label="重置视图"
            >
              <Maximize2 size={15} />
            </button>
          </div>
        </div>
      </header>

      <div className="map-legend" data-panel>
        <div className="legend-title">2D 投影规则</div>
        <div className="legend-formula">ρ = R / (1 + √(a² + b²)) · θ = atan2(b, a)</div>
        <div className="legend-note">
          曲线网格由映射逐点计算 · (0, 0) → ∞ 边界 · ±大数 → 原点附近 · 只映射这两个坐标
        </div>
      </div>

      <div className="canvas-hint">
        滚轮缩放 · 拖空白平移 · 拖文本标记反改映射坐标 · 拖锚点设置访问位置
      </div>

      <aside className="inspector" data-panel>
        <div className="inspector-head">
          <div>
            <div className="eyebrow">
              {selectedText ? 'TEXT NODE' : selectedAgent ? 'ACCESS ANCHOR' : 'OVERVIEW'}
            </div>
            <h2>{selectedText ? '文本节点' : selectedAgent ? '访问锚点' : '地图概览'}</h2>
          </div>
          {selection && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setSelection(null)}
              title="取消选中"
              aria-label="取消选中"
            >
              <X size={16} />
            </button>
          )}
        </div>

        {!selectedText && !selectedAgent && (
          <div className="inspector-body">
            <p className="lead">
              这是一张 2D 地图：所有 text 都按当前映射的两个坐标标记在图上；agent
              不占文本节点，只以一个小球锚点出现在地图上。
            </p>

            <div className="formula-card">
              <div className="formula-row">
                <span className="formula-key">ρ</span>
                <code>R / (1 + √(a² + b²))</code>
              </div>
              <div className="formula-row">
                <span className="formula-key">θ</span>
                <code>atan2(b, a)</code>
              </div>
              <div className="formula-foot">
                (0, 0) → 边界 ∞；+大数 / -大数 → 原点附近；拖动用逆映射改坐标；网格按此式计算
              </div>
            </div>

            <div className="stat-grid">
              <div className="stat-cell">
                <strong>{state.texts.length}</strong>
                <span>文本标记</span>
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
                        onClick={() => selectAnchor(agent)}
                      >
                        <MapPin size={14} />
                        <span className="anchor-list-info">
                          <b>{agent.name}</b>
                          <small>
                            {dimX.name} × {dimY.name}
                          </small>
                        </span>
                        <span className="anchor-coords">
                          {Math.round(agent.x)}, {Math.round(agent.y)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            <div className="hint-block">
              <div className="hint-line">
                <b>拖文本标记</b>：按逆映射修改当前地图的两个坐标。
              </div>
              <div className="hint-line">
                <b>拖访问锚点</b>：设置 agent 的 canvas 坐标；点击锚点会切换到它查看的两个
                维度。
              </div>
              <div className="hint-line">
                <b>更多维度</b>：不映射为坐标，只在文本面板与锚点召回列表里显示数值。
              </div>
            </div>

            <div className="quick-actions">
              <button type="button" className="btn" onClick={addText}>
                <Plus size={14} /> 添加文本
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
                  updateText(selectedText.id, { title: event.target.value })
                }
                placeholder="文本标题"
              />
            </label>
            <label className="field">
              <span>内容</span>
              <textarea
                rows={4}
                value={selectedText.body}
                onChange={(event) =>
                  updateText(selectedText.id, { body: event.target.value })
                }
                placeholder="写入文本内容"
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
              当前地图映射：{axisDimX.name}（X） × {axisDimY.name}（Y）。
              拖动地图上的文本标记会反向修改这两个坐标；其余维度不进入坐标，只在这里显示数值。
            </p>

            <div className="danger-row">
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
              锚点坐标 <b>{Math.round(selectedAgent.x)}, {Math.round(selectedAgent.y)}</b>{' '}
              · 拖动地图上的小球锚点可修改
            </div>

            <div className="section-title">
              <span>该 agent 查看的坐标（仅 2 个）</span>
              <span className="section-meta">2D 投影</span>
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
              选中该 agent 时，2D 地图会切到它查看的这两个坐标。其余{' '}
              {Math.max(0, state.dimensions.length - 2)} 个维度不映射为坐标，在下面每条召回里以数值显示。
            </p>

            <div className="section-title">
              <span>锚点召回</span>
              <span className="section-meta">
                {recallRows.length} 条 · 地图距离由近到远
              </span>
            </div>
            <div className="recall-list">
              {recallRows.length === 0 && (
                <div className="empty-note">地图上还没有文本节点。</div>
              )}
              {recallRows.map((row, index) => {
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
                    onClick={() =>
                      setSelection({ kind: 'text', id: row.text.id })
                    }
                    onPointerEnter={() => setHoverTextId(row.text.id)}
                    onPointerLeave={() => setHoverTextId(null)}
                  >
                    <div className="recall-row-top">
                      <span className="recall-rank">
                        {String(index + 1).padStart(2, '0')}
                      </span>
                      <span className="recall-title">
                        {row.text.title || '未命名文本'}
                      </span>
                      <span className="recall-score">
                        距离 {Math.round(row.distance)}
                      </span>
                    </div>
                    <div className="recall-pair">
                      <span>
                        <i style={{ background: axisDimX.color }} />
                        {axisDimX.name} {formatValue(row.point.a)}
                      </span>
                      <span>
                        <i style={{ background: axisDimY.color }} />
                        {axisDimY.name} {formatValue(row.point.b)}
                      </span>
                      {row.point.atInfinity && (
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
          本地自动保存 · 只有文本节点，agent 仅显示为访问锚点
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
              每个文本默认拥有所有维度（缺省为 0）。地图每次只把其中两个维度映射成 2D
              坐标；更多维度只显示数值，不映射。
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