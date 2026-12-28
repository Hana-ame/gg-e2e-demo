import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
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
  fetchCardContent,
  fetchRelatedCards,
  searchCards,
  seedDimensionTopic,
  type RemoteCard,
} from './api';
import { diffCanvasState, hasCanvasDiff } from './sync';
import {
  addDimensionToState,
  applyCenteredElo,
  BASE_FOCAL_SCALE,
  buildVisualEncoding,
  CARD_SUMMARY_MAX_LENGTH,
  computeAnchorRecall,
  createAgentAnchor,
  createDefaultState,
  createEmptyText,
  dimensionColorAt,
  ensureDistinctPair,
  formatValue,
  getValue,
  normalizeState,
  pairToSphere,
  roundValue,
  type AgentAnchor,
  type CanvasState,
  type RecallMetric,
  type Selection,
  type TextItem,
  type Vec3,
  type ViewportMetrics,
} from './model';
import { RelatedGraphCanvas } from './RelatedGraphCanvas';
import {
  SphereCanvas,
  type RotationDirection,
  type SphereCanvasHandle,
} from './SphereCanvas';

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
  disabled = false,
}: {
  value: number;
  onChange: (value: number) => void;
  ariaLabel: string;
  disabled?: boolean;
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
      disabled={disabled}
      onChange={(event) => {
        if (disabled) return;
        handleChange(event.target.value);
      }}
      onBlur={handleBlur}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
      }}
    />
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

const MAX_CLUSTER_LIST_ROWS = 60;
const ZERO_POLE: Vec3 = { x: 0, y: 0, z: -1 };
const INFINITY_POLE: Vec3 = { x: 0, y: 0, z: 1 };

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
  const [relatedCards, setRelatedCards] = useState<RemoteCard[]>([]);
  const [scopeMode, setScopeMode] = useState<'all' | 'indexes' | 'related'>('indexes');
  const [relatedViewMode, setRelatedViewMode] = useState<'graph' | 'sphere'>('graph');
  const [recallMetric, setRecallMetric] = useState<RecallMetric>('value');
  const [relatedLoading, setRelatedLoading] = useState(false);
  const [cardPreview, setCardPreview] = useState<{
    id: string;
    loading: boolean;
    content?: string;
    error?: string;
  } | null>(null);
  const [selectedClusterIds, setSelectedClusterIds] = useState<string[] | null>(null);
  const [clusterQuery, setClusterQuery] = useState('');
  const [clusterListLimit, setClusterListLimit] = useState(MAX_CLUSTER_LIST_ROWS);
  const [recallLimit, setRecallLimit] = useState(50);
  const [rotationDirection, setRotationDirection] = useState<RotationDirection>(null);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1440,
    height: typeof window !== 'undefined' ? window.innerHeight : 900,
  }));
  const [hoverTextId, setHoverTextId] = useState<string | null>(null);
  const [dimsOpen, setDimsOpen] = useState(false);
  const [newDimName, setNewDimName] = useState('');
  const [seedingDimId, setSeedingDimId] = useState<string | null>(null);
  const [seedNotice, setSeedNotice] = useState<string | null>(null);
  const canvasRootRef = useRef<HTMLDivElement>(null);
  const sphereRef = useRef<SphereCanvasHandle>(null);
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
        // Fast path: if remote already has valid shape from local SQLite API,
        // avoid allocating 27k duplicate objects in normalizeState.
        const isTrustedShape =
          remote &&
          Array.isArray(remote.dimensions) &&
          remote.dimensions.length >= 2 &&
          Array.isArray(remote.texts) &&
          Array.isArray(remote.agents) &&
          remote.view &&
          typeof remote.view.dimX === 'string' &&
          typeof remote.view.dimY === 'string';
        const loaded: CanvasState = isTrustedShape
          ? {
              dimensions: remote.dimensions,
              texts: remote.texts,
              agents: remote.agents,
              view: ensureDistinctPair(remote.dimensions, remote.view.dimX, remote.view.dimY),
            }
          : normalizeState(remote);
        skipNextSaveRef.current = true;
        savedStateRef.current = loaded;
        setState(loaded);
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
    if (selection) setSelectedClusterIds(null);
  }, [selection]);

  useEffect(() => {
    if (!selectedClusterIds) return;
    setClusterQuery('');
    setClusterListLimit(MAX_CLUSTER_LIST_ROWS);
  }, [selectedClusterIds]);

  useEffect(() => {
    const el = canvasRootRef.current;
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
    selection?.kind === 'agent'
      ? state.agents.find((agent) => agent.id === selection.id) ?? null
      : null;
  const selectedAgentId = selection?.kind === 'agent' ? selection.id : null;
  const axisDimX =
    state.dimensions.find((dim) => dim.id === state.view.dimX) ?? state.dimensions[0];
  const axisDimY =
    state.dimensions.find((dim) => dim.id === state.view.dimY) ?? state.dimensions[1];
  const highlightTextId = hoverTextId ?? (selectedText ? selectedText.id : null);

  useEffect(() => {
    setCardPreview(null);
    if (!selectedText) {
      setRelatedCards([]);
      setRelatedLoading(false);
      return;
    }
    const controller = new AbortController();
    setRelatedLoading(true);
    fetchRelatedCards(selectedText.id, 24, controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) setRelatedCards(response.items);
      })
      .catch(() => {
        if (!controller.signal.aborted) setRelatedCards([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setRelatedLoading(false);
      });
    return () => controller.abort();
  }, [selectedText?.id]);

  const loadSelectedContent = async () => {
    if (!selectedText) return;
    const id = selectedText.id;
    setCardPreview({ id, loading: true });
    try {
      const response = await fetchCardContent(id);
      setCardPreview({ id, loading: false, content: response.content });
    } catch (error) {
      setCardPreview({
        id,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const indexCardCount = useMemo(() => {
    let count = 0;
    for (let i = 0; i < state.texts.length; i += 1) {
      if (state.texts[i].path.startsWith('indexes/')) count += 1;
    }
    return count;
  }, [state.texts]);

  const displayedTexts = useMemo(() => {
    if (scopeMode === 'indexes') {
      return state.texts.filter((text) => text.path.startsWith('indexes/'));
    }
    if (scopeMode === 'related') {
      const ids = new Set<string>();
      if (selectedText) ids.add(selectedText.id);
      for (const card of relatedCards) ids.add(card.id);
      if (ids.size === 0) return state.texts.filter((text) => text.path.startsWith('indexes/'));
      return state.texts.filter((text) => ids.has(text.id));
    }
    return state.texts;
  }, [state.texts, scopeMode, selectedText, relatedCards]);

  const visualEncoding = useMemo(
    () => buildVisualEncoding(displayedTexts),
    [displayedTexts],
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

  const stopRotation = useCallback(() => {
    setRotationDirection(null);
  }, []);

  const selectAnchor = useCallback((agent: AgentAnchor) => {
    setSelection({ kind: 'agent', id: agent.id });
    setState((current) => {
      if (current.view.dimX === agent.dimX && current.view.dimY === agent.dimY) {
        return current;
      }
      return {
        ...current,
        view: { dimX: agent.dimX, dimY: agent.dimY },
      };
    });
  }, []);

  const handleSelectText = useCallback((id: string) => {
    setSelection({ kind: 'text', id });
    setSelectedClusterIds(null);
    setHoverTextId(null);
  }, []);

  const handleSelectCluster = useCallback((ids: string[]) => {
    setSelection(null);
    setSelectedClusterIds(ids);
    setHoverTextId(null);
  }, []);

  const handleClearSelection = useCallback(() => {
    setSelection(null);
    setSelectedClusterIds(null);
  }, []);

  const handleCommitCardPosition = useCallback((id: string, a: number, b: number) => {
    setState((current) => {
      const dimX = current.view.dimX;
      const dimY = current.view.dimY;
      const dimXDef = current.dimensions.find((dim) => dim.id === dimX);
      const dimYDef = current.dimensions.find((dim) => dim.id === dimY);
      if (dimXDef?.owner === 'auto' || dimYDef?.owner === 'auto') return current;
      const idx = current.texts.findIndex((item) => item.id === id);
      if (idx < 0) return current;
      const nextTexts = current.texts.slice();
      const target = nextTexts[idx];
      nextTexts[idx] = {
        ...target,
        updatedAt: Date.now(),
        values: {
          ...target.values,
          [dimX]: roundValue(a),
          [dimY]: roundValue(b),
        },
      };
      return { ...current, texts: nextTexts };
    });
  }, []);

  const handleCommitAnchorPosition = useCallback((id: string, a: number, b: number) => {
    setState((current) => ({
      ...current,
      agents: current.agents.map((item) =>
        item.id === id ? { ...item, a: roundValue(a), b: roundValue(b) } : item,
      ),
    }));
  }, []);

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

  const focusSpherePoint = (p: Vec3, zoom?: number) => {
    sphereRef.current?.lookAt(p, zoom);
  };

  const focusSearchCard = (card: RemoteCard, preserveScope = false) => {
    const text = textById.get(card.id);
    if (!text) return;
    if (!preserveScope) {
      setScopeMode((current) => {
        if (current === 'indexes' && text.path.startsWith('indexes/')) return 'indexes';
        if (current === 'related') return 'related';
        return 'all';
      });
    }
    setRotationDirection(null);
    setSelection({ kind: 'text', id: text.id });
    setSelectedClusterIds(null);
    setHoverTextId(null);
    const currentZoom = sphereRef.current?.getCamera().zoom ?? 1;
    focusSpherePoint(
      pairToSphere(
        getValue(text, state.view.dimX),
        getValue(text, state.view.dimY),
      ),
      Math.max(currentZoom, 1.35),
    );
  };

  const addText = () => {
    const text = createEmptyText(state.dimensions);
    setState((current) => ({ ...current, texts: [...current.texts, text] }));
    setSelection({ kind: 'text', id: text.id });
    setSelectedClusterIds(null);
    setHoverTextId(null);
    focusSpherePoint(ZERO_POLE);
  };

  const addAnchor = () => {
    const jitter = ((state.agents.length % 4) - 1.5) * 28;
    const pair = sphereRef.current?.unprojectCenter(jitter, 24) ?? { a: 1, b: 0 };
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

  const toggleRotation = (direction: 'cw' | 'ccw') => {
    setRotationDirection((current) => (current === direction ? null : direction));
  };

  const resetView = () => {
    setRotationDirection(null);
    sphereRef.current?.resetView();
  };

  const lookAtInfinity = () => {
    setRotationDirection(null);
    focusSpherePoint(INFINITY_POLE);
  };

  const updateText = (textId: string, patch: Partial<TextItem>) => {
    setState((current) => {
      const idx = current.texts.findIndex((text) => text.id === textId);
      if (idx < 0) return current;
      const nextTexts = current.texts.slice();
      nextTexts[idx] = { ...nextTexts[idx], ...patch };
      return { ...current, texts: nextTexts };
    });
  };

  const updateTextValue = (textId: string, dimId: string, value: number) => {
    setState((current) => {
      const idx = current.texts.findIndex((text) => text.id === textId);
      if (idx < 0) return current;
      const nextTexts = current.texts.slice();
      const target = nextTexts[idx];
      nextTexts[idx] = {
        ...target,
        values: { ...target.values, [dimId]: roundValue(value) },
      };
      return { ...current, texts: nextTexts };
    });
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
    setState((current) => addDimensionToState(current, { id, name, color }));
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

  const updateDimensionTopic = (dimId: string, topic: string) => {
    setState((current) => ({
      ...current,
      dimensions: current.dimensions.map((dim) =>
        dim.id === dimId ? { ...dim, topic } : dim,
      ),
    }));
  };

  const seedDimensionFromTopic = async (dimId: string) => {
    const dim = state.dimensions.find((item) => item.id === dimId);
    if (!dim) return;
    const topic = (dim.topic ?? '').trim();
    if (!topic) {
      setSeedNotice('请先给这个轴填写话题。');
      return;
    }
    const ok = window.confirm(
      `按话题「${topic}」重算“${dim.name}”轴的初始 ELO？\n命中话题的卡片得到正分，未命中为 0（中心）；该轴现有手动正负投票会被覆盖。`,
    );
    if (!ok) return;
    setSeedingDimId(dimId);
    setSeedNotice(null);
    try {
      const result = await seedDimensionTopic(dimId, topic);
      const fresh = normalizeState(await fetchCanvasState());
      savedStateRef.current = fresh;
      skipNextSaveRef.current = true;
      setState(fresh);
      setSeedNotice(
        `“${dim.name}”已按话题重算：${result.matched.toLocaleString()} / ${result.total.toLocaleString()} 张卡片获得正分（其余为 0 中心）。`,
      );
    } catch (error) {
      setSeedNotice(`重算失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSeedingDimId(null);
    }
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
    sphereRef.current?.resetView();
    setDimsOpen(false);
  };

  const recallRows = useMemo(
    () => (selectedAgent ? computeAnchorRecall(state, selectedAgent, recallMetric) : []),
    [selectedAgent, state.texts, state.view.dimX, state.view.dimY, recallMetric],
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

      <div ref={canvasRootRef} className="canvas-root">
        {scopeMode === 'related' && selectedText && relatedViewMode === 'graph' ? (
          <RelatedGraphCanvas
            centerText={selectedText}
            relatedCards={relatedCards}
            allTextsById={textById}
            metrics={metrics}
            loading={relatedLoading}
            onSelectText={handleSelectText}
          />
        ) : (
          <SphereCanvas
            ref={sphereRef}
            texts={displayedTexts}
            agents={state.agents}
            dimensions={state.dimensions}
            dimX={axisDimX}
            dimY={axisDimY}
            metrics={metrics}
            selectedTextId={selectedText ? selectedText.id : null}
            selectedAgentId={selectedAgentId}
            highlightTextId={highlightTextId}
            rotationDirection={rotationDirection}
            cardDragEnabled={axisDimX?.owner !== 'auto' && axisDimY?.owner !== 'auto'}
            onStopRotation={stopRotation}
            onSelectText={handleSelectText}
            onSelectCluster={handleSelectCluster}
            onSelectAnchor={selectAnchor}
            onClearSelection={handleClearSelection}
            onCommitCardPosition={handleCommitCardPosition}
            onCommitAnchorPosition={handleCommitAnchorPosition}
          />
        )}
      </div>

      <header className="topbar" data-interactive>
        <div className="brand">
          <div className="brand-mark">
            <span className="brand-orbit" />
          </div>
          <div>
            <h1>文本召回画布</h1>
            <p>动态黎曼球 · 实时球极投影</p>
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
            <label className="axis-select">
              <span className="axis-key">域</span>
              <select
                value={scopeMode}
                onChange={(event) =>
                  setScopeMode(event.target.value as 'all' | 'indexes' | 'related')
                }
                aria-label="画布显示范围"
                title="全部 27k / 索引骨架 / 当前卡片的相关子图"
              >
                <option value="indexes">索引骨架 · {indexCardCount}</option>
                <option value="related">相关子图 · 当前卡</option>
                <option value="all">全部 · {state.texts.length}</option>
              </select>
            </label>
            {scopeMode === 'related' && selectedText && (
              <div className="segmented-mini" role="group" aria-label="相关子图视图">
                <button
                  type="button"
                  className={relatedViewMode === 'graph' ? 'is-active' : ''}
                  onClick={() => setRelatedViewMode('graph')}
                  title="以当前卡为中心的 2D 局部关系图"
                >
                  关系图
                </button>
                <button
                  type="button"
                  className={relatedViewMode === 'sphere' ? 'is-active' : ''}
                  onClick={() => setRelatedViewMode('sphere')}
                  title="在黎曼球面上查看相关子图"
                >
                  球面
                </button>
              </div>
            )}
          </div>
          <div className="toolbar">
            <button type="button" className="btn primary" onClick={addText}>
              <Plus size={15} /> 知识卡片
            </button>
            <button type="button" className="btn" onClick={addAnchor}>
              <MapPin size={15} /> 访问锚点
            </button>
            <button type="button" className="btn" onClick={() => setDimsOpen(true)}>
              <Layers size={15} /> 话题轴
            </button>
            <button
              type="button"
              className="btn"
              onClick={lookAtInfinity}
              title="旋转球面查看 ∞ 极（±大数）"
            >
              <Compass size={15} /> 看 ∞ 极
            </button>
            <button
              type="button"
              className="btn icon-only"
              onClick={resetView}
              title="回到中心 0 视角"
              aria-label="回到中心 0 视角"
            >
              <Maximize2 size={15} />
            </button>
          </div>
        </div>
      </header>

      {visualEncoding.categories.length > 0 && (
        <div className="canvas-legend" aria-label="画布视觉编码图例">
          <div className="legend-items">
            {visualEncoding.categories.map((cat) => (
              <span key={cat.key} className="legend-item">
                <i className="legend-dot" style={{ background: cat.color }} />
                <span>{cat.label}</span>
                <em>{cat.count.toLocaleString()}</em>
              </span>
            ))}
          </div>
          <span className="legend-size-note">
            {scopeMode === 'related' && selectedText && relatedViewMode === 'graph'
              ? '实线=直链 · 虚线=二跳/共引/同标签 · 点大小=入链数'
              : '点大小 = 入链数 (inLinks)'}
          </span>
        </div>
      )}

      <div className="canvas-hint">
        {scopeMode === 'related' && selectedText && relatedViewMode === 'graph'
          ? '拖空白平移 · 滚轮缩放 · 双击复位 · 点击节点切换中心卡 · 悬停节点看详情'
          : '拖空白旋转 · 滚轮以鼠标为中心缩放（马赛克随缩放连贯放缩）· 点像素展开折叠列表 · 拖已选点/锚点反算'}
      </div>

      <div className="rotate-controls" role="group" aria-label="缓慢旋转">
        <button
          type="button"
          className={`btn rotation-btn${rotationDirection === 'cw' ? ' is-active' : ''}`}
          onClick={() => toggleRotation('cw')}
          title={rotationDirection === 'cw' ? '停止顺时针旋转' : '缓慢顺时针旋转'}
          aria-label="顺时针缓慢旋转"
          aria-pressed={rotationDirection === 'cw'}
        >
          <RotateCw size={15} /> 顺时针
        </button>
        <button
          type="button"
          className={`btn rotation-btn${rotationDirection === 'ccw' ? ' is-active' : ''}`}
          onClick={() => toggleRotation('ccw')}
          title={rotationDirection === 'ccw' ? '停止逆时针旋转' : '缓慢逆时针旋转'}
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
                    ? 'FOLDED PIXELS'
                    : 'OVERVIEW'}
            </div>
            <h2>
              {selectedText
                ? '知识卡片'
                : selectedAgent
                  ? '访问锚点'
                  : showingCluster
                    ? '折叠卡片列表'
                    : '投影概览'}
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
              当前点击位置附近共有 {selectedClusterTexts.length} 张卡片在屏幕空间内重叠（视觉折叠，按距离点击点由近到远排序）。
            </p>
            <div className="cluster-summary">
              <b>{selectedClusterTexts.length}</b> 张折叠卡片 · {axisDimX.name} × {axisDimY.name}
            </div>
            <input
              className="cluster-search-input"
              type="text"
              value={clusterQuery}
              onChange={(event) => {
                setClusterQuery(event.target.value);
                setClusterListLimit(MAX_CLUSTER_LIST_ROWS);
              }}
              placeholder={`搜索 ${selectedClusterTexts.length} 张卡片的标题、path 或短说明`}
              aria-label="搜索折叠卡片"
            />
            <div className="section-title">
              <span>附近卡片</span>
              <span className="section-meta">
                {filteredClusterTexts.length} / {selectedClusterTexts.length}
              </span>
            </div>
            <div className="recall-list cluster-list">
              {filteredClusterTexts.length === 0 && (
                <div className="empty-note">
                  {clusterQuery.trim() ? '没有匹配的卡片。' : '没有可显示的卡片。'}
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
              每个轴是一个话题的零中心 ELO：关注为正、反向关注为负、完全正交为 0。选中的两个轴球极化到单位球面后由 Canvas 马赛克点云每帧投影；0 落在画布中心，正负方向沿轴展开。
            </p>

            <div className="formula-card">
              <div className="formula-row">
                <span className="formula-key">S²</span>
                <code>(2u, 2v, r²−1) / (1+r²), u=a/200, v=b/200</code>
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
                (0, 0) 正交 → 中心 0 点；±大数 → ∞ 极；独立 Canvas rAF 渲染，拖动不触发 React 重排
              </div>
            </div>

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
                <b>拖空白区域</b>：独立 Canvas 60fps 四元数旋转球面，零 React 重渲染。
              </div>
              <div className="hint-line">
                <b>点击像素点云</b>：单点直接选中，密集区域展开右侧折叠列表（含中心 0 点）。
              </div>
              <div className="hint-line">
                <b>拖动已选点 / 锚点</b>：实时逆球极投影预览，松手后增量写回 SQLite。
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
                <Layers size={14} /> 管理话题轴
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
                  updateText(selectedText.id, {
                    title: event.target.value,
                    updatedAt: Date.now(),
                  })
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
                    updateText(selectedText.id, {
                      path: event.target.value,
                      updatedAt: Date.now(),
                    })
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
              <span>全部话题轴</span>
              <span className="section-meta">0 = 正交中心 · ELO</span>
            </div>
            <div className="dim-editor-list">
              {state.dimensions.map((dim) => {
                const value = getValue(selectedText, dim.id);
                const isAutoDim = dim.owner === 'auto';
                return (
                  <div className="dim-editor-row" key={dim.id}>
                    <div className="dim-editor-head">
                      <div className="dim-editor-name">
                        <i style={{ background: dim.color }} />
                        <span>{dim.name}</span>
                        {dim.id === state.view.dimX && <em className="axis-flag">X</em>}
                        {dim.id === state.view.dimY && <em className="axis-flag">Y</em>}
                        {isAutoDim && (
                          <em className="axis-flag" title="由 sync:kb 自动计算，页面只读">
                            自动
                          </em>
                        )}
                      </div>
                      <div className="dim-editor-input">
                        <EditableNumber
                          value={value}
                          disabled={isAutoDim}
                          onChange={(next) => updateTextValue(selectedText.id, dim.id, next)}
                          ariaLabel={`${selectedText.title} 的 ${dim.name}`}
                        />
                        {value === 0 && (
                          <span className="center-badge" title="0 = 完全正交 / 画布中心">
                            中心
                          </span>
                        )}
                      </div>
                    </div>
                    <div className={`dim-editor-topic${dim.topic?.trim() ? '' : ' is-empty'}`}>
                      话题：{dim.topic?.trim() || '未选择'}
                    </div>
                    {!isAutoDim && (
                      <div className="elo-vote-row">
                        <button
                          type="button"
                          className="elo-vote-btn pos"
                          title="关注：对该话题投正分"
                          onClick={() =>
                            updateTextValue(
                              selectedText.id,
                              dim.id,
                              applyCenteredElo(value, 'support'),
                            )
                          }
                        >
                          关注 +
                        </button>
                        <button
                          type="button"
                          className="elo-vote-btn neutral"
                          title="完全正交：回到 0 中心"
                          onClick={() => updateTextValue(selectedText.id, dim.id, 0)}
                        >
                          正交 0
                        </button>
                        <button
                          type="button"
                          className="elo-vote-btn neg"
                          title="反向关注：对该话题投负分"
                          onClick={() =>
                            updateTextValue(
                              selectedText.id,
                              dim.id,
                              applyCenteredElo(value, 'oppose'),
                            )
                          }
                        >
                          反向 −
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <p className="micro-note">
              当前映射：{axisDimX.name}（X） × {axisDimY.name}（Y）。每个轴选定一个话题，坐标为以 0 为中心的 ELO：关注为正、反向关注为负、完全正交为 0（画布中心）。
              {axisDimX?.owner === 'auto' || axisDimY?.owner === 'auto'
                ? ' 自动维度由 sync:kb 计算，页面只读；切到两个话题轴后可拖动卡片改坐标。'
                : ' 选中后可直接拖动地图上的高亮圆点反向修改这两个坐标。'}
            </p>

            <div className="section-title">
              <span>相关卡片</span>
              <span className="section-meta">
                {relatedLoading ? '读取中…' : `${relatedCards.length} 张 · 链接 / 标签`}
              </span>
            </div>
            <div className="related-list">
              {relatedCards.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  className="related-row"
                  onClick={() => {
                    setScopeMode('related');
                    focusSearchCard(card, true);
                  }}
                >
                  <span className="related-title">{card.title}</span>
                  <span className="related-meta">
                    {[card.path, ...(card.reasons ?? [])].join(' · ')}
                  </span>
                </button>
              ))}
              {!relatedLoading && relatedCards.length === 0 && (
                <p className="micro-note">没有解析到链接、反链或共享标签。</p>
              )}
            </div>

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
                    Math.max(sphereRef.current?.getCamera().zoom ?? 1, 1.35),
                  )
                }
              >
                <Compass size={14} /> 居中查看
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void loadSelectedContent()}
                disabled={cardPreview?.id === selectedText.id && cardPreview.loading}
              >
                <Search size={14} /> {cardPreview?.id === selectedText.id && cardPreview.content ? '刷新正文' : '读取正文'}
              </button>
              <button
                type="button"
                className="btn danger"
                onClick={() => deleteText(selectedText.id)}
              >
                <Trash2 size={14} /> 删除文本
              </button>
            </div>
            {cardPreview?.id === selectedText.id && (
              <div className="card-preview-block">
                {cardPreview.loading && <p className="micro-note">正在读取 Markdown 原文…</p>}
                {cardPreview.error && <p className="micro-note">{cardPreview.error}</p>}
                {cardPreview.content !== undefined && (
                  <pre className="card-preview">{cardPreview.content}</pre>
                )}
              </div>
            )}
          </div>
        )}

        {selectedAgent && (
          <div className="inspector-body">
            <label className="field">
              <span>名称</span>
              <input
                type="text"
                value={selectedAgent.name}
                onChange={(event) => updateAgentName(selectedAgent.id, event.target.value)}
                placeholder="访问锚点名称"
              />
            </label>
            <div className="meta-line">
              锚点坐标 <b>{formatValue(selectedAgent.a)}, {formatValue(selectedAgent.b)}</b> ·
              拖动地图上的小锚点可反算修改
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
                  onChange={(event) => changeViewDim('dimX', event.target.value)}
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
                  onChange={(event) => changeViewDim('dimY', event.target.value)}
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
              {Math.max(0, state.dimensions.length - 2)} 个话题轴不映射为坐标，在下面每条召回里以 ELO 数值显示。
            </p>

            <div className="section-title">
              <span>锚点召回</span>
              <div className="segmented-mini" role="group" aria-label="召回距离度量">
                <button
                  type="button"
                  className={recallMetric === 'value' ? 'is-active' : ''}
                  onClick={() => setRecallMetric('value')}
                  title="单调分位/数值距离（不会把正负大数混在一起）"
                >
                  数值距离
                </button>
                <button
                  type="button"
                  className={recallMetric === 'sphere' ? 'is-active' : ''}
                  onClick={() => setRecallMetric('sphere')}
                  title="黎曼球面大圆角距"
                >
                  球面角距
                </button>
              </div>
            </div>
            <p className="micro-note">
              {recallMetric === 'value'
                ? `${recallRows.length} 条 · 按 atan 分位距离排序（±大数分离）`
                : `${recallRows.length} 条 · 按黎曼球面大圆角距排序`}
            </p>
            <div className="recall-list">
              {recallRows.length === 0 && (
                <div className="empty-note">地图上还没有知识卡片。</div>
              )}
              {recallRows.slice(0, recallLimit).map((row, index) => {
                const otherDims = state.dimensions.filter(
                  (dim) => dim.id !== state.view.dimX && dim.id !== state.view.dimY,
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
                      focusSpherePoint(
                        row.sphere,
                        Math.max(sphereRef.current?.getCamera().zoom ?? 1, 1.35),
                      );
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
                        {recallMetric === 'value'
                          ? row.distance.toFixed(3)
                          : `${row.distance.toFixed(2)} rad`}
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
                        <span className="recall-infinity-tag">中心 0（正交）</span>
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
          <div className="modal" role="dialog" aria-modal="true" aria-label="话题轴管理">
            <div className="modal-head">
              <div>
                <div className="eyebrow">TOPIC AXES</div>
                <h2>话题轴管理</h2>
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
              每个轴选定一个话题，坐标用零中心 ELO 评分：关注为正分，反向关注为负分，完全正交为 0；0 映射到画布中心。多个话题词用空格分隔。“按话题重算”只给命中话题的卡片正分，其余归 0，并会覆盖该轴现有手动投票。
            </p>
            <div className="dim-manage-list">
              {state.dimensions.map((dim) => (
                <div className="dim-manage-card" key={dim.id}>
                  <div className="dim-manage-row">
                    <span className="dim-swatch" style={{ background: dim.color }} />
                    <input
                      type="text"
                      value={dim.name}
                      maxLength={12}
                      onChange={(event) => renameDimension(dim.id, event.target.value)}
                      aria-label="话题轴名称"
                      placeholder="轴名称（如 直播）"
                    />
                    <button
                      type="button"
                      className="icon-btn subtle"
                      onClick={() => removeDimension(dim.id)}
                      disabled={state.dimensions.length <= 2}
                      title={state.dimensions.length <= 2 ? '至少保留 2 个维度' : '删除维度'}
                      aria-label="删除维度"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  <div className="dim-topic-row">
                    <input
                      type="text"
                      value={dim.topic ?? ''}
                      maxLength={80}
                      placeholder="选定话题（词用空格分隔），如 livestream 直播"
                      onChange={(event) => updateDimensionTopic(dim.id, event.target.value)}
                      aria-label="话题"
                    />
                    <button
                      type="button"
                      className="btn dim-seed-btn"
                      onClick={() => void seedDimensionFromTopic(dim.id)}
                      disabled={seedingDimId === dim.id || !(dim.topic ?? '').trim()}
                      title="按当前话题重算初始正分（覆盖该轴现有投票）"
                    >
                      {seedingDimId === dim.id ? '重算中…' : '按话题重算'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
            {seedNotice && <p className="dim-seed-notice">{seedNotice}</p>}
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
                placeholder="新话题轴名称"
                onChange={(event) => setNewDimName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    addDimension();
                  }
                }}
              />
              <button type="submit" className="btn primary" disabled={!newDimName.trim()}>
                <Plus size={14} /> 添加话题轴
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