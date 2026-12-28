import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import {
  applyCenteredElo,
  pairToSphere,
  sphericalDistance,
  valueSpaceDistance,
  type EloStance,
  type RecallMetric,
} from '../src/model.ts';
import { openCanvasDb, type CanvasDb, type CardPatch, type StoredCard } from './db.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DB_PATH = process.env.TEXT_RECALL_DB || resolve(ROOT, 'data', 'text-recall.db');

type JsonObject = Record<string, unknown>;
type JsonRpcRequest = {
  jsonrpc?: string;
  id?: unknown;
  method?: string;
  params?: unknown;
};

function asObject(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function toolError(message: string): Error {
  return new Error(message);
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function formatCard(card: StoredCard): JsonObject {
  return {
    id: card.id,
    title: card.title,
    path: card.path,
    summary: card.summary,
    sourceHash: card.sourceHash,
    archived: card.archived,
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
    tags: card.tags,
    inLinks: card.inLinks,
    outLinks: card.outLinks,
    values: card.values,
  };
}

function parseRecallMetric(raw: unknown): RecallMetric {
  const value = asString(raw)?.trim().toLowerCase();
  if (value === 'sphere') return 'sphere';
  return 'value';
}

function rankNearPair(
  db: CanvasDb,
  dimX: string,
  dimY: string,
  a: number,
  b: number,
  topK: number,
  metric: RecallMetric = 'value',
): JsonObject[] {
  const state = db.getState();
  const dimIds = new Set(state.dimensions.map((dim) => dim.id));
  if (!dimIds.has(dimX)) throw toolError(`Unknown dimension: ${dimX}`);
  if (!dimIds.has(dimY)) throw toolError(`Unknown dimension: ${dimY}`);
  if (dimX === dimY) throw toolError('dimX and dimY must be different dimensions');
  const target = pairToSphere(a, b);
  const scored = state.texts.map((text) => {
    const valueX = Number.isFinite(text.values[dimX]) ? text.values[dimX] : 0;
    const valueY = Number.isFinite(text.values[dimY]) ? text.values[dimY] : 0;
    const sphereDist = sphericalDistance(pairToSphere(valueX, valueY), target);
    const valDist = valueSpaceDistance(valueX, valueY, a, b);
    const distance = metric === 'sphere' ? sphereDist : valDist;
    return { text, distance, sphereDist, valDist };
  });
  scored.sort((left, right) => {
    if (Math.abs(left.distance - right.distance) > 1e-9) return left.distance - right.distance;
    return left.text.title.localeCompare(right.text.title);
  });
  const safeTopK = Math.min(50, Math.max(1, Math.trunc(topK || 10)));
  return scored.slice(0, safeTopK).map(({ text, distance, sphereDist, valDist }) => ({
    id: text.id,
    title: text.title,
    path: text.path,
    summary: text.summary,
    metric,
    distance: round4(distance),
    value_distance: round4(valDist),
    distance_rad: round4(sphereDist),
    values: text.values,
  }));
}

const TOOLS = [
  {
    name: 'list_anchors',
    description: 'List all dimensions and named access anchors stored in the local knowledge-card database.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'recall_by_anchor',
    description: 'Recall the nearest knowledge cards from a named anchor. Defaults to monotonic value/rank distance (metric="value") so opposite extremes (+large vs -large) are not collapsed together; pass metric="sphere" for Riemann-sphere great-circle distance. Long bodies stay on disk; use the returned path to read them.',
    inputSchema: {
      type: 'object',
      properties: {
        anchor: { type: 'string', description: 'Anchor name or id' },
        top_k: { type: 'number', description: 'Number of cards to return (1-50, default 10)' },
        metric: {
          type: 'string',
          enum: ['value', 'sphere'],
          description: 'Distance metric: "value" (default, monotonic rank space) or "sphere" (Riemann great-circle angle)',
        },
      },
      required: ['anchor'],
      additionalProperties: false,
    },
  },
  {
    name: 'recall_at',
    description: 'Recall the nearest knowledge cards from any two topic axes and a coordinate pair (a, b) (zero-centered ELO). Defaults to monotonic value distance (metric="value") so ±large extremes stay separated; pass metric="sphere" for Riemann-sphere great-circle distance.',
    inputSchema: {
      type: 'object',
      properties: {
        dimX: { type: 'string' },
        dimY: { type: 'string' },
        a: { type: 'number' },
        b: { type: 'number' },
        top_k: { type: 'number', description: '1-50, default 10' },
        metric: {
          type: 'string',
          enum: ['value', 'sphere'],
          description: 'Distance metric: "value" (default, monotonic rank space) or "sphere" (Riemann great-circle angle)',
        },
      },
      required: ['dimX', 'dimY', 'a', 'b'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_cards',
    description: 'Search local knowledge cards by title, path, summary or tags (SQLite FTS5). Supports facet filters: tag, path_prefix, kind (note/index), updated_after, sort (relevance/updated/links).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number', description: '1-500, default 50' },
        offset: { type: 'number', default: 0 },
        include_archived: { type: 'boolean', default: false },
        tag: { type: 'string', description: 'Only cards carrying this tag' },
        path_prefix: { type: 'string', description: 'Only cards whose path starts with this prefix, e.g. indexes/' },
        kind: { type: 'string', enum: ['note', 'index'] },
        updated_after: { type: 'number', description: 'Minimum updatedAt epoch milliseconds' },
        sort: { type: 'string', enum: ['relevance', 'updated', 'links'] },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_related_cards',
    description: 'Get cards related to a card by real links, backlinks, 2-hop links, shared tags and co-citation. Long bodies stay on disk; use the returned path to read them.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        path: { type: 'string' },
        limit: { type: 'number', description: '1-50, default 15' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_card',
    description: 'Get one card metadata record (all dimension values, title, path, short summary) by card id or path.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        path: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_card',
    description: 'Create a lightweight knowledge card in the local SQLite database. It stores a pointer (title, path, short summary, dimensions), never the long body.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        path: { type: 'string' },
        summary: { type: 'string', description: 'At most 120 chars' },
        values: { type: 'object', additionalProperties: { type: 'number' } },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_card',
    description: 'Modify a card in the local SQLite database: title, summary, path, archived flag, or dimension values. Identify it by id or path.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        path: { type: 'string', description: 'Card selector path' },
        title: { type: 'string' },
        summary: { type: 'string' },
        new_path: { type: 'string', description: 'Rename the card pointer path' },
        archived: { type: 'boolean' },
        values: { type: 'object', additionalProperties: { type: 'number' } },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'set_card_position',
    description: 'Set a card position on two dimensions, equivalent to dragging the card on the canvas.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        path: { type: 'string' },
        dimX: { type: 'string' },
        dimY: { type: 'string' },
        a: { type: 'number' },
        b: { type: 'number' },
      },
      required: ['dimX', 'dimY', 'a', 'b'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_card',
    description: 'Delete a card permanently from the local SQLite database. Prefer archived=true on update_card for recoverable hiding.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        path: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'upsert_anchor',
    description: 'Create or modify a named access anchor (agent view bookmark) in the local SQLite database.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        a: { type: 'number' },
        b: { type: 'number' },
        dimX: { type: 'string' },
        dimY: { type: 'string' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_axis_topic',
    description: 'Select/change the topic of an ELO axis (dimension). Coordinates are zero-centered ELO ratings: >0 关注, 0 正交/中心, <0 反向关注. Pass reseed=true to recompute initial positive ratings from this topic.',
    inputSchema: {
      type: 'object',
      properties: {
        dimension: { type: 'string', description: 'Dimension id, name or current topic' },
        topic: { type: 'string', description: 'Topic query, e.g. "livestream 直播"' },
        name: { type: 'string', description: 'Optional display name for the axis' },
        reseed: { type: 'boolean', default: false },
      },
      required: ['dimension', 'topic'],
      additionalProperties: false,
    },
  },
  {
    name: 'seed_axis_from_topic',
    description: 'Recompute initial positive (关注) ELO ratings for an axis from its topic. Cards with no topic evidence become 0 (orthogonal/center); explicit negative / oppose votes are overwritten by this reseed.',
    inputSchema: {
      type: 'object',
      properties: {
        dimension: { type: 'string', description: 'Dimension id, name or topic' },
        topic: { type: 'string', description: 'Optional topic override' },
      },
      required: ['dimension'],
      additionalProperties: false,
    },
  },
  {
    name: 'rate_card_topic',
    description: 'Apply a zero-centered ELO vote on a topic axis for one card: stance="support" (关注, positive shift), "oppose" (反向关注, negative shift), or "neutral" (正交, reset to 0 center).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        path: { type: 'string' },
        dimension: { type: 'string', description: 'Dimension id, name or topic' },
        stance: { type: 'string', enum: ['support', 'oppose', 'neutral'] },
        weight: { type: 'number', description: 'Repeated vote count 1-20, default 1' },
      },
      required: ['dimension', 'stance'],
      additionalProperties: false,
    },
  },
] as const;

function parseValues(value: unknown): Record<string, number> | undefined {
  if (value === undefined) return undefined;
  const record = asObject(value);
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(record)) {
    const num = asNumber(raw);
    if (num === undefined) throw toolError(`Invalid numeric value for dimension: ${key}`);
    out[key] = num;
  }
  return out;
}

function selectorFrom(args: JsonObject): string {
  const id = asString(args.id)?.trim();
  const path = asString(args.path)?.trim();
  if (id) return id;
  if (path) return path;
  throw toolError('Provide id or path');
}

function findDimension(
  dimensions: Array<{ id: string; name: string; topic?: string }>,
  key: string,
) {
  const needle = key.trim().toLowerCase();
  const dim = dimensions.find(
    (item) =>
      item.id.toLowerCase() === needle ||
      item.name.toLowerCase() === needle ||
      (item.topic ?? '').toLowerCase() === needle,
  );
  if (!dim) {
    throw toolError(
      `Unknown dimension: ${key}. Available: ${dimensions.map((item) => `${item.id}/${item.name}`).join(', ')}`,
    );
  }
  return dim;
}

function callTool(db: CanvasDb, name: string, rawArgs: unknown): JsonObject {
  const args = asObject(rawArgs);
  switch (name) {
    case 'list_anchors': {
      const state = db.getState();
      return {
        dimensions: state.dimensions.map((dim) => ({
          id: dim.id,
          name: dim.name,
          owner: dim.owner ?? 'manual',
          topic: dim.topic ?? '',
          scale: 'centered-elo',
        })),
        anchors: state.agents.map((anchor) => ({
          id: anchor.id,
          name: anchor.name,
          dimX: anchor.dimX,
          dimY: anchor.dimY,
          a: anchor.a,
          b: anchor.b,
        })),
        stats: db.getStats(),
      };
    }
    case 'recall_by_anchor': {
      const anchorKey = asString(args.anchor)?.trim();
      if (!anchorKey) throw toolError('anchor is required');
      const state = db.getState();
      const anchor = state.agents.find(
        (item) => item.id === anchorKey || item.name.toLowerCase() === anchorKey.toLowerCase(),
      );
      if (!anchor) {
        throw toolError(
          `Anchor not found: ${anchorKey}. Available: ${state.agents.map((item) => item.name).join(', ') || '(none)'}`,
        );
      }
      const metric = parseRecallMetric(args.metric);
      return {
        anchor: {
          id: anchor.id,
          name: anchor.name,
          dimX: anchor.dimX,
          dimY: anchor.dimY,
          a: anchor.a,
          b: anchor.b,
        },
        metric,
        items: rankNearPair(
          db,
          anchor.dimX,
          anchor.dimY,
          anchor.a,
          anchor.b,
          asNumber(args.top_k) ?? 10,
          metric,
        ),
      };
    }
    case 'recall_at': {
      const dimX = asString(args.dimX)?.trim() || '';
      const dimY = asString(args.dimY)?.trim() || '';
      const a = asNumber(args.a);
      const b = asNumber(args.b);
      if (!dimX || !dimY) throw toolError('dimX and dimY are required');
      if (a === undefined || b === undefined) throw toolError('a and b must be finite numbers');
      const metric = parseRecallMetric(args.metric);
      return {
        dimX,
        dimY,
        a,
        b,
        metric,
        items: rankNearPair(db, dimX, dimY, a, b, asNumber(args.top_k) ?? 10, metric),
      };
    }
    case 'search_cards': {
      const query = asString(args.query) ?? '';
      const kindRaw = asString(args.kind);
      const sortRaw = asString(args.sort);
      const result = db.searchCards({
        query,
        limit: asNumber(args.limit) ?? 50,
        offset: asNumber(args.offset) ?? 0,
        includeArchived: asBoolean(args.include_archived) === true,
        tag: asString(args.tag),
        pathPrefix: asString(args.path_prefix),
        kind: kindRaw === 'index' || kindRaw === 'note' ? kindRaw : undefined,
        updatedAfter: asNumber(args.updated_after),
        sort: sortRaw === 'updated' || sortRaw === 'links' || sortRaw === 'relevance' ? sortRaw : undefined,
      });
      return { total: result.total, items: result.items.map(formatCard) };
    }
    case 'get_related_cards': {
      const selector = selectorFrom(args);
      const related = db.getRelatedCards(selector, { limit: asNumber(args.limit) ?? 15 });
      if (related === null) throw toolError('Card not found');
      return {
        source: selector,
        total: related.length,
        items: related.map((entry) => ({
          ...formatCard(entry.card),
          relatedScore: entry.score,
          reasons: entry.reasons,
        })),
      };
    }
    case 'get_card': {
      const card = db.getCard(selectorFrom(args));
      if (!card) throw toolError('Card not found');
      return { card: formatCard(card) };
    }
    case 'create_card': {
      const card = db.createCard({
        title: asString(args.title),
        path: asString(args.path),
        summary: asString(args.summary),
        values: parseValues(args.values),
      });
      return { card: formatCard(card) };
    }
    case 'update_card': {
      const selector = selectorFrom(args);
      const patch: CardPatch = {};
      if (args.title !== undefined) patch.title = asString(args.title) ?? '';
      if (args.summary !== undefined) patch.summary = asString(args.summary) ?? '';
      if (args.new_path !== undefined) patch.path = asString(args.new_path) ?? '';
      if (args.archived !== undefined) patch.archived = asBoolean(args.archived) === true;
      if (args.values !== undefined) patch.values = parseValues(args.values);
      const card = db.updateCard(selector, patch);
      return { card: formatCard(card) };
    }
    case 'set_card_position': {
      const selector = selectorFrom(args);
      const dimX = asString(args.dimX)?.trim() || '';
      const dimY = asString(args.dimY)?.trim() || '';
      const a = asNumber(args.a);
      const b = asNumber(args.b);
      if (!dimX || !dimY) throw toolError('dimX and dimY are required');
      if (a === undefined || b === undefined) throw toolError('a and b must be finite numbers');
      const card = db.updateCard(selector, { values: { [dimX]: a, [dimY]: b } });
      return { card: formatCard(card) };
    }
    case 'delete_card': {
      const selector = selectorFrom(args);
      const deleted = db.deleteCard(selector);
      if (!deleted) throw toolError('Card not found');
      return { deleted: true, selector };
    }
    case 'upsert_anchor': {
      const name = asString(args.name)?.trim();
      if (!name) throw toolError('name is required');
      const anchor = db.upsertAnchor({
        id: asString(args.id)?.trim() || undefined,
        name,
        a: asNumber(args.a) ?? Number.NaN,
        b: asNumber(args.b) ?? Number.NaN,
        dimX: asString(args.dimX)?.trim() || undefined,
        dimY: asString(args.dimY)?.trim() || undefined,
      });
      return { anchor };
    }
    case 'set_axis_topic': {
      const key = asString(args.dimension)?.trim();
      if (!key) throw toolError('dimension is required');
      const topic = asString(args.topic)?.trim();
      if (!topic) throw toolError('topic is required');
      const state = db.getState();
      const dim = findDimension(state.dimensions, key);
      const newName = asString(args.name)?.trim();
      const updated = state.dimensions.map((item) =>
        item.id === dim.id
          ? { ...item, topic, ...(newName ? { name: newName } : {}) }
          : item,
      );
      const saved = db.setDimensions(updated);
      const savedDim = saved.find((item) => item.id === dim.id);
      const dimOwner = state.dimensions.find((item) => item.id === dim.id)?.owner ?? 'manual';
      const seeded = asBoolean(args.reseed) === true ? db.seedDimensionTopic(dim.id, topic) : null;
      return {
        dimension: {
          id: savedDim?.id ?? dim.id,
          name: savedDim?.name ?? dim.name,
          topic: savedDim?.topic ?? topic,
          owner: savedDim?.owner ?? dimOwner,
        },
        seeded,
      };
    }
    case 'seed_axis_from_topic': {
      const key = asString(args.dimension)?.trim();
      if (!key) throw toolError('dimension is required');
      const state = db.getState();
      const dim = findDimension(state.dimensions, key);
      const override = asString(args.topic)?.trim();
      const result = db.seedDimensionTopic(dim.id, override);
      return {
        dimension: {
          id: dim.id,
          name: dim.name,
          topic: result.topic,
        },
        ...result,
      };
    }
    case 'rate_card_topic': {
      const selector = selectorFrom(args);
      const key = asString(args.dimension)?.trim();
      if (!key) throw toolError('dimension is required');
      const stanceRaw = asString(args.stance)?.trim().toLowerCase();
      if (stanceRaw !== 'support' && stanceRaw !== 'oppose' && stanceRaw !== 'neutral') {
        throw toolError('stance must be support, oppose or neutral');
      }
      const stance: EloStance = stanceRaw;
      const state = db.getState();
      const dim = findDimension(state.dimensions, key);
      const card = db.getCard(selector);
      if (!card) throw toolError('Card not found');
      const before = Number.isFinite(card.values[dim.id]) ? card.values[dim.id] : 0;
      const weight = asNumber(args.weight) ?? 1;
      const value = applyCenteredElo(before, stance, weight);
      const updatedCard = db.updateCard(card.id, { values: { [dim.id]: value } });
      return {
        card: {
          id: updatedCard.id,
          title: updatedCard.title,
          path: updatedCard.path,
        },
        dimension: {
          id: dim.id,
          name: dim.name,
          topic: dim.topic ?? '',
        },
        stance,
        before,
        value,
        cardValues: updatedCard.values,
      };
    }
    default:
      throw toolError(`Unknown tool: ${name}`);
  }
}

function send(message: JsonObject): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const db = openCanvasDb(DB_PATH);
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

input.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let request: JsonRpcRequest;
  try {
    request = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const id = request.id;
  const method = request.method;
  if (id === undefined || !method) return; // notification
  const params = asObject(request.params);
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: asString(params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'text-recall-canvas', version: '1.0.0' },
        },
      });
      return;
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const toolName = asString(params.name) || '';
      try {
        const payload = callTool(db, toolName, params.arguments);
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          },
        });
      } catch (error) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: error instanceof Error ? error.message : String(error),
              },
            ],
          },
        });
      }
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (error) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    });
  }
});

input.on('close', () => {
  db.close();
});