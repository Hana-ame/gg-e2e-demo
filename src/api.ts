import type {
  AgentAnchor,
  CanvasState,
  Dimension,
  TextItem,
} from './model';
import type { CanvasDiff } from './sync';

export type RemoteCard = TextItem & {
  archived?: boolean;
  tags?: string[];
  inLinks?: number;
  outLinks?: number;
  relatedScore?: number;
  reasons?: string[];
};

export type RelatedCardsResponse = {
  total: number;
  items: RemoteCard[];
};

export type CardContentResponse = {
  id: string;
  title: string;
  path: string;
  content: string;
  bytes: number;
  truncated: boolean;
};

export type CardSearchResponse = {
  total: number;
  items: RemoteCard[];
};

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { error?: unknown };
    if (typeof data.error === 'string' && data.error.trim()) return data.error;
  } catch {
    // Fall through to the status code.
  }
  return `HTTP ${response.status}`;
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  failurePrefix: string,
): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(`${failurePrefix}：${await readErrorMessage(response)}`);
  }
  return (await response.json()) as T;
}

export type SeedTopicResponse = {
  dimensionId: string;
  topic: string;
  matched: number;
  total: number;
};

export async function seedDimensionTopic(
  dimensionId: string,
  topic?: string,
): Promise<SeedTopicResponse> {
  return requestJson<SeedTopicResponse>(
    `/api/dimensions/${encodeURIComponent(dimensionId)}/seed-topic`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(topic === undefined ? {} : { topic }),
    },
    '按话题重算 ELO 失败',
  );
}

export async function fetchCanvasState(signal?: AbortSignal): Promise<CanvasState> {
  return requestJson<CanvasState>(
    '/api/state',
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal,
    },
    '本地数据库请求失败',
  );
}

export async function putCanvasState(
  state: CanvasState,
  options: { keepalive?: boolean } = {},
): Promise<void> {
  await requestJson<{ ok: boolean }>(
    '/api/state',
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
      keepalive: options.keepalive === true,
    },
    '本地数据库保存失败',
  );
}

export async function searchCards(
  query: string,
  options: { limit?: number; offset?: number; signal?: AbortSignal } = {},
): Promise<CardSearchResponse> {
  const params = new URLSearchParams();
  params.set('q', query);
  params.set('limit', String(options.limit ?? 40));
  if (options.offset) params.set('offset', String(options.offset));
  return requestJson<CardSearchResponse>(
    `/api/cards?${params.toString()}`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: options.signal,
    },
    '搜索知识卡片失败',
  );
}

export async function fetchRelatedCards(
  id: string,
  limit = 8,
  signal?: AbortSignal,
): Promise<RelatedCardsResponse> {
  const params = new URLSearchParams();
  params.set('limit', String(limit));
  return requestJson<RelatedCardsResponse>(
    `/api/cards/${encodeURIComponent(id)}/related?${params.toString()}`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal,
    },
    '读取相关卡片失败',
  );
}

export async function fetchCardContent(
  id: string,
  signal?: AbortSignal,
): Promise<CardContentResponse> {
  return requestJson<CardContentResponse>(
    `/api/cards/${encodeURIComponent(id)}/content`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal,
    },
    '读取卡片正文失败',
  );
}

function cleanValues(
  values: Record<string, number>,
  dimensions: Dimension[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const dim of dimensions) {
    const value = values[dim.id];
    out[dim.id] = Number.isFinite(value) ? value : 0;
  }
  return out;
}

/**
 * Sends only the incremental changes between the last saved snapshot and the
 * current canvas state. Dragging one card is a single small PATCH, not a full
 * state upload, so the canvas stays usable with a large local card library.
 */
export async function applyCanvasDiff(
  diff: CanvasDiff,
  dimensions: Dimension[],
  options: { keepalive?: boolean } = {},
): Promise<void> {
  const keepalive = options.keepalive === true;

  if (diff.dimensionsChanged) {
    await requestJson<{ dimensions: Dimension[] }>(
      '/api/dimensions',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dimensions }),
        keepalive,
      },
      '保存维度失败',
    );
  }

  for (const card of diff.createdCards) {
    await requestJson<RemoteCard>(
      '/api/cards',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: card.id,
          title: card.title,
          path: card.path,
          summary: card.summary,
          sourceHash: card.sourceHash,
          createdAt: card.createdAt,
          updatedAt: card.updatedAt,
          values: cleanValues(card.values, dimensions),
        }),
        keepalive,
      },
      '创建知识卡片失败',
    );
  }

  for (const card of diff.updatedCards) {
    await requestJson<RemoteCard>(
      `/api/cards/${encodeURIComponent(card.id)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: card.title,
          path: card.path,
          summary: card.summary,
          sourceHash: card.sourceHash,
          updatedAt: card.updatedAt,
          values: cleanValues(card.values, dimensions),
        }),
        keepalive,
      },
      '保存知识卡片失败',
    );
  }

  for (const id of diff.deletedCardIds) {
    await requestJson<{ ok: boolean }>(
      `/api/cards/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        keepalive,
      },
      '删除知识卡片失败',
    );
  }

  if (diff.anchorsChanged) {
    await requestJson<{ anchors: AgentAnchor[] }>(
      '/api/anchors',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ anchors: diff.anchors }),
        keepalive,
      },
      '保存访问锚点失败',
    );
  }

  if (diff.viewChanged) {
    await requestJson<{ view: CanvasState['view'] }>(
      '/api/view',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(diff.view),
        keepalive,
      },
      '保存视角失败',
    );
  }
}