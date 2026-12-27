import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  clampSummary,
  createDefaultState,
  ensureDistinctPair,
  type AgentAnchor,
  type CanvasState,
  type Dimension,
  type TextItem,
} from '../src/model.ts';

export type StoredCard = TextItem & { archived: boolean };

export type CardPatch = {
  title?: string;
  path?: string;
  summary?: string;
  sourceHash?: string;
  updatedAt?: number;
  archived?: boolean;
  values?: Record<string, number>;
};

export type NewCardInput = {
  id?: string;
  title?: string;
  path?: string;
  summary?: string;
  sourceHash?: string;
  createdAt?: number;
  updatedAt?: number;
  values?: Record<string, number>;
};

export type CardSearchOptions = {
  query?: string;
  limit?: number;
  offset?: number;
  includeArchived?: boolean;
};

export type CardSearchResult = {
  total: number;
  items: StoredCard[];
};

export type AutoDimensionDef = {
  id: string;
  name: string;
  color: string;
  owner?: 'auto' | 'manual';
};

export type SyncCardInput = {
  title: string;
  path: string;
  summary: string;
  sourceHash: string;
  updatedAt: number;
  values: Record<string, number>;
};

export type SyncResult = {
  total: number;
  created: number;
  updated: number;
  renamed: number;
  restored: number;
  archived: number;
  dimensionsAdded: number;
  archivedTotal: number;
};

export type SyncOptions = {
  autoDimensions: AutoDimensionDef[];
  archiveMissing?: boolean;
  defaultView?: { dimX: string; dimY: string };
};

export type CanvasStats = {
  activeCards: number;
  archivedCards: number;
  dimensions: number;
  anchors: number;
};

export type AnchorInput = {
  id?: string;
  name: string;
  a: number;
  b: number;
  dimX?: string;
  dimY?: string;
};

export type CanvasDb = {
  getState(): CanvasState;
  saveState(state: CanvasState): void;
  setDimensions(dimensions: Dimension[]): Dimension[];
  setView(view: { dimX: string; dimY: string }): CanvasState['view'];
  replaceAnchors(anchors: AgentAnchor[]): AgentAnchor[];
  upsertAnchor(input: AnchorInput): AgentAnchor;
  searchCards(options?: CardSearchOptions): CardSearchResult;
  getCard(idOrPath: string): StoredCard | null;
  createCard(input: NewCardInput): StoredCard;
  updateCard(idOrPath: string, patch: CardPatch): StoredCard;
  deleteCard(idOrPath: string): boolean;
  applySync(cards: SyncCardInput[], options: SyncOptions): SyncResult;
  getStats(): CanvasStats;
  close(): void;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dimensions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT 'manual',
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  source_hash TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS card_values (
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  dimension_id TEXT NOT NULL REFERENCES dimensions(id) ON DELETE CASCADE,
  value REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (card_id, dimension_id)
);

CREATE TABLE IF NOT EXISTS anchors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  a REAL NOT NULL,
  b REAL NOT NULL,
  dim_x TEXT NOT NULL,
  dim_y TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cards_path ON cards(path);
CREATE INDEX IF NOT EXISTS idx_cards_archived ON cards(archived);
CREATE INDEX IF NOT EXISTS idx_cards_hash ON cards(source_hash);
CREATE INDEX IF NOT EXISTS idx_card_values_dim ON card_values(dimension_id);
`;

type DimensionRow = {
  id: string;
  name: string;
  color: string;
  owner: string;
};

type CardRow = {
  id: string;
  title: string;
  path: string;
  summary: string;
  source_hash: string;
  archived: number;
  created_at: number;
  updated_at: number;
  position: number;
};

type ValueRow = {
  card_id: string;
  dimension_id: string;
  value: number;
};

type AnchorRow = {
  id: string;
  name: string;
  a: number;
  b: number;
  dim_x: string;
  dim_y: string;
};

type SettingRow = {
  value: string;
};

type RunResult = {
  changes: number | bigint;
};

function httpError(statusCode: number, message: string): Error {
  const error = new Error(message) as Error & { statusCode?: number };
  error.statusCode = statusCode;
  return error;
}

export function normalizeCardPath(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

export function cardIdForPath(path: string): string {
  return `card-${createHash('sha1').update(path).digest('hex').slice(0, 10)}`;
}

function escapeLike(query: string): string {
  return query.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Opens the local SQLite database that owns canvas state. The long Markdown
 * bodies stay on disk under the knowledge base; cards only keep title, path,
 * short summary and dimension values.
 */
export function openCanvasDb(dbPath: string, options: { seed?: boolean } = {}): CanvasDb {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const selectDims = db.prepare(
    'SELECT id, name, color, owner FROM dimensions ORDER BY position ASC, id ASC',
  );
  const selectActiveCards = db.prepare(
    'SELECT id, title, path, summary, source_hash, archived, created_at, updated_at, position FROM cards WHERE archived = 0 ORDER BY position ASC, id ASC',
  );
  const selectAllCards = db.prepare(
    'SELECT id, title, path, summary, source_hash, archived, created_at, updated_at, position FROM cards ORDER BY archived ASC, updated_at DESC, id ASC',
  );
  const selectAnchors = db.prepare(
    'SELECT id, name, a, b, dim_x, dim_y FROM anchors ORDER BY position ASC, id ASC',
  );
  const selectSetting = db.prepare('SELECT value FROM settings WHERE key = ?');

  const insertDimension = db.prepare(
    'INSERT INTO dimensions (id, name, color, owner, position) VALUES (?, ?, ?, ?, ?)',
  );
  const upsertDimension = db.prepare(
    `INSERT INTO dimensions (id, name, color, owner, position) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color, owner = excluded.owner, position = excluded.position`,
  );
  const deleteDimension = db.prepare('DELETE FROM dimensions WHERE id = ?');

  const insertCard = db.prepare(
    'INSERT INTO cards (id, title, path, summary, source_hash, archived, created_at, updated_at, position) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)',
  );
  const upsertValue = db.prepare(
    `INSERT INTO card_values (card_id, dimension_id, value) VALUES (?, ?, ?)
     ON CONFLICT(card_id, dimension_id) DO UPDATE SET value = excluded.value`,
  );
  const insertAnchor = db.prepare(
    'INSERT INTO anchors (id, name, a, b, dim_x, dim_y, position) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const upsertSetting = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );

  function readDimensions(): Dimension[] {
    return (selectDims.all() as DimensionRow[]).map((row) => ({
      id: row.id,
      name: row.name,
      color: row.color,
      owner: row.owner === 'auto' ? 'auto' : 'manual',
    }));
  }

  function readValuesForCards(cardIds: string[], dimensions: Dimension[]): Map<string, Record<string, number>> {
    const valuesByCard = new Map<string, Record<string, number>>();
    for (const id of cardIds) {
      const values: Record<string, number> = {};
      for (const dim of dimensions) values[dim.id] = 0;
      valuesByCard.set(id, values);
    }
    for (const group of chunks(cardIds, 500)) {
      if (group.length === 0) continue;
      const placeholders = group.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT card_id, dimension_id, value FROM card_values WHERE card_id IN (${placeholders})`)
        .all(...group) as ValueRow[];
      for (const row of rows) {
        const values = valuesByCard.get(row.card_id);
        if (values && row.dimension_id in values) {
          values[row.dimension_id] = Number.isFinite(row.value) ? row.value : 0;
        }
      }
    }
    return valuesByCard;
  }

  function toTextItem(
    row: CardRow,
    dimensions: Dimension[],
    valuesByCard: Map<string, Record<string, number>>,
  ): StoredCard {
    return {
      id: row.id,
      title: row.title,
      path: row.path,
      summary: row.summary,
      sourceHash: row.source_hash,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archived: row.archived === 1,
      values:
        valuesByCard.get(row.id) ??
        Object.fromEntries(dimensions.map((dim) => [dim.id, 0])),
    };
    }

  function readView(dimensions: Dimension[]): CanvasState['view'] {
    const rawView = selectSetting.get('view') as SettingRow | undefined;
    let requestedX = dimensions[0].id;
    let requestedY = dimensions[1].id;
    if (rawView) {
      try {
        const parsed = JSON.parse(rawView.value) as { dimX?: unknown; dimY?: unknown };
        if (typeof parsed.dimX === 'string') requestedX = parsed.dimX;
        if (typeof parsed.dimY === 'string') requestedY = parsed.dimY;
      } catch {
        // Fall through to the first two dimensions.
      }
    }
    return ensureDistinctPair(dimensions, requestedX, requestedY);
  }

  function findCardRow(idOrPath: string): CardRow | undefined {
    const needle = String(idOrPath ?? '').trim();
    if (!needle) return undefined;
    const normalizedPath = normalizeCardPath(needle);
    return db
      .prepare(
        `SELECT id, title, path, summary, source_hash, archived, created_at, updated_at, position
         FROM cards
         WHERE id = ? OR path = ? OR path = ?
         ORDER BY archived ASC, updated_at DESC, position ASC
         LIMIT 1`,
      )
      .get(needle, needle, normalizedPath) as CardRow | undefined;
  }

  function validateValues(
    values: Record<string, number> | undefined,
    dimensions: Dimension[],
  ): Array<[string, number]> {
    if (!values) return [];
    const valid = new Set(dimensions.map((dim) => dim.id));
    const entries: Array<[string, number]> = [];
    for (const [dimId, value] of Object.entries(values)) {
      if (!valid.has(dimId)) {
        throw httpError(400, `Unknown dimension: ${dimId}`);
      }
      if (!Number.isFinite(value)) {
        throw httpError(400, `Invalid value for dimension ${dimId}`);
      }
      entries.push([dimId, value]);
    }
    return entries;
  }

  function writeDimensions(dimensions: Dimension[]): void {
    if (dimensions.length < 2) throw httpError(400, 'At least two dimensions are required.');
    const incoming = new Set(dimensions.map((dim) => dim.id));
    const existing = readDimensions();
    for (const dim of existing) {
      if (!incoming.has(dim.id)) deleteDimension.run(dim.id);
    }
    dimensions.forEach((dim, index) => {
      upsertDimension.run(
        dim.id,
        dim.name,
        dim.color,
        dim.owner === 'auto' ? 'auto' : 'manual',
        index,
      );
    });
  }

  function getState(): CanvasState {
    const dimensions = readDimensions();
    if (dimensions.length < 2) return createDefaultState();

    const rows = selectActiveCards.all() as CardRow[];
    const valuesByCard = new Map<string, Record<string, number>>();
    const dimIds = new Set(dimensions.map((dim) => dim.id));
    for (const row of rows) {
      const values: Record<string, number> = {};
      for (const dim of dimensions) values[dim.id] = 0;
      valuesByCard.set(row.id, values);
    }
    if (rows.length > 0) {
      const allValueRows = db
        .prepare(
          `SELECT cv.card_id, cv.dimension_id, cv.value
           FROM card_values cv
           INNER JOIN cards c ON c.id = cv.card_id
           WHERE c.archived = 0`,
        )
        .all() as ValueRow[];
      for (const vrow of allValueRows) {
        if (!dimIds.has(vrow.dimension_id)) continue;
        const values = valuesByCard.get(vrow.card_id);
        if (values) {
          values[vrow.dimension_id] = Number.isFinite(vrow.value) ? vrow.value : 0;
        }
      }
    }

    const texts: TextItem[] = rows.map((row) => ({
      id: row.id,
      title: row.title,
      path: row.path,
      summary: row.summary,
      sourceHash: row.source_hash,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      values:
        valuesByCard.get(row.id) ??
        Object.fromEntries(dimensions.map((dim) => [dim.id, 0])),
    }));

    const agents: AgentAnchor[] = (selectAnchors.all() as AnchorRow[]).map((row) => {
      const pair = ensureDistinctPair(dimensions, row.dim_x, row.dim_y);
      return {
        id: row.id,
        name: row.name,
        a: row.a,
        b: row.b,
        dimX: pair.dimX,
        dimY: pair.dimY,
      };
    });

    return {
      dimensions,
      texts,
      agents,
      view: readView(dimensions),
    };
  }

  function saveState(state: CanvasState): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      writeDimensions(state.dimensions);

      // Active cards are fully owned by the snapshot; archived rows are kept for
      // sync history and rename/restore checks.
      db.exec('DELETE FROM cards WHERE archived = 0;');
      state.texts.forEach((text, index) => {
        insertCard.run(
          text.id,
          text.title,
          normalizeCardPath(text.path),
          clampSummary(text.summary ?? ''),
          text.sourceHash ?? '',
          text.createdAt,
          text.updatedAt ?? text.createdAt,
          index,
        );
        for (const dim of state.dimensions) {
          const value = text.values[dim.id];
          insertValueSafe(text.id, dim.id, value);
        }
      });

      db.exec('DELETE FROM anchors;');
      state.agents.forEach((agent, index) => {
        const pair = ensureDistinctPair(state.dimensions, agent.dimX, agent.dimY);
        insertAnchor.run(agent.id, agent.name, agent.a, agent.b, pair.dimX, pair.dimY, index);
      });

      upsertSetting.run('view', JSON.stringify(ensureDistinctPair(state.dimensions, state.view.dimX, state.view.dimY)));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function insertValueSafe(cardId: string, dimId: string, value: number): void {
    upsertValue.run(cardId, dimId, Number.isFinite(value) ? value : 0);
  }

  function setDimensions(dimensions: Dimension[]): Dimension[] {
    db.exec('BEGIN IMMEDIATE');
    try {
      writeDimensions(dimensions);
      const next = readDimensions();
      upsertSetting.run('view', JSON.stringify(readView(next)));
      db.exec('COMMIT');
      return next;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function setView(view: { dimX: string; dimY: string }): CanvasState['view'] {
    const dimensions = readDimensions();
    const pair = ensureDistinctPair(dimensions, view.dimX, view.dimY);
    upsertSetting.run('view', JSON.stringify(pair));
    return pair;
  }

  function readAnchors(dimensions: Dimension[]): AgentAnchor[] {
    return (selectAnchors.all() as AnchorRow[]).map((row) => {
      const pair = ensureDistinctPair(dimensions, row.dim_x, row.dim_y);
      return {
        id: row.id,
        name: row.name,
        a: row.a,
        b: row.b,
        dimX: pair.dimX,
        dimY: pair.dimY,
      };
    });
  }

  function replaceAnchors(anchors: AgentAnchor[]): AgentAnchor[] {
    const dimensions = readDimensions();
    if (dimensions.length < 2) throw httpError(400, 'Dimensions are not initialized.');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM anchors;');
      anchors.forEach((agent, index) => {
        const pair = ensureDistinctPair(dimensions, agent.dimX, agent.dimY);
        insertAnchor.run(agent.id, agent.name, Number(agent.a) || 0, Number(agent.b) || 0, pair.dimX, pair.dimY, index);
      });
      db.exec('COMMIT');
      return readAnchors(dimensions);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function upsertAnchor(input: AnchorInput): AgentAnchor {
    const dimensions = readDimensions();
    if (dimensions.length < 2) throw httpError(400, 'Dimensions are not initialized.');
    const name = String(input.name ?? '').trim();
    if (!name) throw httpError(400, 'Anchor name is required.');
    const existing = input.id
      ? (db.prepare('SELECT id, name, a, b, dim_x, dim_y FROM anchors WHERE id = ?').get(input.id) as AnchorRow | undefined)
      : (db.prepare('SELECT id, name, a, b, dim_x, dim_y FROM anchors WHERE name = ? LIMIT 1').get(name) as AnchorRow | undefined);
    const pair = ensureDistinctPair(dimensions, input.dimX ?? existing?.dim_x ?? '', input.dimY ?? existing?.dim_y ?? '');
    const id = existing?.id ?? input.id ?? `anchor-${randomUUID().slice(0, 8)}`;
    const a = Number.isFinite(input.a) ? input.a : (existing?.a ?? 0);
    const b = Number.isFinite(input.b) ? input.b : (existing?.b ?? 0);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (existing) {
        db.prepare('UPDATE anchors SET name = ?, a = ?, b = ?, dim_x = ?, dim_y = ? WHERE id = ?').run(
          name,
          a,
          b,
          pair.dimX,
          pair.dimY,
          id,
        );
      } else {
        const row = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM anchors').get() as { next: number };
        insertAnchor.run(id, name, a, b, pair.dimX, pair.dimY, row.next);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const saved = db.prepare('SELECT id, name, a, b, dim_x, dim_y FROM anchors WHERE id = ?').get(id) as AnchorRow;
    return { id: saved.id, name: saved.name, a: saved.a, b: saved.b, dimX: saved.dim_x, dimY: saved.dim_y };
  }

  function searchCards(options: CardSearchOptions = {}): CardSearchResult {
    const dimensions = readDimensions();
    const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 50)));
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const query = String(options.query ?? '').trim();
    const includeArchived = options.includeArchived === true;

    const where: string[] = [];
    const params: Array<string | number> = [];
    if (!includeArchived) where.push('archived = 0');
    if (query) {
      const like = `%${escapeLike(query)}%`;
      where.push("(title LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS n FROM cards ${clause}`)
      .get(...params) as { n: number };
    const rows = db
      .prepare(
        `SELECT id, title, path, summary, source_hash, archived, created_at, updated_at, position
         FROM cards ${clause}
         ORDER BY archived ASC, updated_at DESC, position ASC, id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as CardRow[];
    const valuesByCard = readValuesForCards(rows.map((row) => row.id), dimensions);
    return {
      total: totalRow.n,
      items: rows.map((row) => toTextItem(row, dimensions, valuesByCard)),
    };
  }

  function getCard(idOrPath: string): StoredCard | null {
    const dimensions = readDimensions();
    const row = findCardRow(idOrPath);
    if (!row) return null;
    const valuesByCard = readValuesForCards([row.id], dimensions);
    return toTextItem(row, dimensions, valuesByCard);
  }

  function createCard(input: NewCardInput): StoredCard {
    const dimensions = readDimensions();
    if (dimensions.length < 2) throw httpError(400, 'Dimensions are not initialized.');
    const title = String(input.title ?? '').trim() || '未命名知识卡片';
    const path = normalizeCardPath(input.path);
    const summary = clampSummary(String(input.summary ?? '').trim());
    const values = validateValues(input.values, dimensions);
    let id = String(input.id ?? '').trim();
    if (id && findCardRow(id)) throw httpError(409, `Card already exists: ${id}`);
    if (!id) id = `card-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const createdAt = Number.isFinite(input.createdAt) ? Math.trunc(input.createdAt as number) : now;
    const updatedAt = Number.isFinite(input.updatedAt) ? Math.trunc(input.updatedAt as number) : createdAt;
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM cards').get() as { next: number };
      insertCard.run(id, title, path, summary, input.sourceHash ?? '', createdAt, updatedAt, row.next);
      for (const dim of dimensions) insertValueSafe(id, dim.id, 0);
      for (const [dimId, value] of values) insertValueSafe(id, dimId, value);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return getCard(id) as StoredCard;
  }

  function updateCard(idOrPath: string, patch: CardPatch): StoredCard {
    const dimensions = readDimensions();
    const row = findCardRow(idOrPath);
    if (!row) throw httpError(404, `Card not found: ${idOrPath}`);
    const values = validateValues(patch.values, dimensions);
    const title =
      patch.title !== undefined
        ? String(patch.title).trim() || '未命名知识卡片'
        : row.title;
    const path = patch.path !== undefined ? normalizeCardPath(patch.path) : row.path;
    const summary =
      patch.summary !== undefined ? clampSummary(String(patch.summary).trim()) : row.summary;
    const archived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : row.archived;
    const sourceHash = patch.sourceHash !== undefined ? String(patch.sourceHash) : row.source_hash;
    const updatedAt = Number.isFinite(patch.updatedAt)
      ? Math.trunc(patch.updatedAt as number)
      : Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `UPDATE cards SET title = ?, path = ?, summary = ?, source_hash = ?, archived = ?, updated_at = ? WHERE id = ?`,
      ).run(title, path, summary, sourceHash, archived, updatedAt, row.id);
      for (const [dimId, value] of values) insertValueSafe(row.id, dimId, value);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return getCard(row.id) as StoredCard;
  }

  function deleteCard(idOrPath: string): boolean {
    const row = findCardRow(idOrPath);
    if (!row) return false;
    const result = db.prepare('DELETE FROM cards WHERE id = ?').run(row.id) as RunResult;
    return Number(result.changes) > 0;
  }

  function applySync(cards: SyncCardInput[], options: SyncOptions): SyncResult {
    const incoming = [...cards].sort((a, b) => a.path.localeCompare(b.path));
    let created = 0;
    let updated = 0;
    let renamed = 0;
    let restored = 0;
    let archived = 0;
    let dimensionsAdded = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      let dimensions = readDimensions();
      let initialized = false;
      if (dimensions.length < 2) {
        const initial = options.autoDimensions.length >= 2
          ? options.autoDimensions.map((def) => ({
              id: def.id,
              name: def.name,
              color: def.color,
              owner: def.owner === 'manual' ? ('manual' as const) : ('auto' as const),
            }))
          : createDefaultState().dimensions;
        writeDimensions(initial);
        dimensions = readDimensions();
        initialized = true;
      }
      const dimensionIds = new Set(dimensions.map((dim) => dim.id));
      const autoIds = new Set<string>();
      for (const def of options.autoDimensions) {
        autoIds.add(def.id);
        if (!dimensionIds.has(def.id)) {
          const nextPosition = dimensions.length;
          insertDimension.run(def.id, def.name, def.color, def.owner === 'manual' ? 'manual' : 'auto', nextPosition);
          dimensions = [...dimensions, { id: def.id, name: def.name, color: def.color, owner: def.owner === 'manual' ? 'manual' : 'auto' }];
          dimensionIds.add(def.id);
          dimensionsAdded += 1;
        } else {
          db.prepare('UPDATE dimensions SET name = ?, color = ?, owner = ? WHERE id = ?').run(
            def.name,
            def.color,
            def.owner === 'manual' ? 'manual' : 'auto',
            def.id,
          );
        }
      }

      const existingRows = selectAllCards.all() as CardRow[];
      const byPath = new Map<string, CardRow>();
      const byHash = new Map<string, CardRow[]>();
      for (const row of existingRows) {
        const key = normalizeCardPath(row.path);
        if (key && !byPath.has(key)) byPath.set(key, row);
        if (row.source_hash) {
          const bucket = byHash.get(row.source_hash) ?? [];
          bucket.push(row);
          byHash.set(row.source_hash, bucket);
        }
      }
      const matchedIds = new Set<string>();
      const nextPositionRow = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM cards').get() as { next: number };
      let nextPosition = nextPositionRow.next;
      const startedAt = Date.now();

      const updateCardRow = db.prepare(
        `UPDATE cards SET title = ?, path = ?, summary = ?, source_hash = ?, archived = 0, updated_at = ?, position = ? WHERE id = ?`,
      );
      const archiveRow = db.prepare('UPDATE cards SET archived = 1, updated_at = ? WHERE id = ?');

      for (const card of incoming) {
        const path = normalizeCardPath(card.path);
        if (!path) continue;
        let row = byPath.get(path);
        let renamedHere = false;
        if (!row && card.sourceHash) {
          const candidates = (byHash.get(card.sourceHash) ?? []).filter((c) => !matchedIds.has(c.id));
          row = candidates[0];
          if (row) renamedHere = normalizeCardPath(row.path) !== path;
        }
        if (row && matchedIds.has(row.id)) row = undefined;

        let cardId: string;
        if (row) {
          cardId = row.id;
          matchedIds.add(cardId);
          updateCardRow.run(
            card.title,
            path,
            clampSummary(card.summary),
            card.sourceHash,
            Math.trunc(card.updatedAt),
            row.position,
            row.id,
          );
          if (row.archived === 1) restored += 1;
          if (renamedHere) renamed += 1;
          else updated += 1;
        } else {
          const baseId = cardIdForPath(path);
          let id = baseId;
          let suffix = 1;
          while (db.prepare('SELECT 1 FROM cards WHERE id = ?').get(id)) {
            id = `${baseId}-${suffix++}`;
          }
          insertCard.run(
            id,
            card.title,
            path,
            clampSummary(card.summary),
            card.sourceHash,
            startedAt,
            Math.trunc(card.updatedAt),
            nextPosition++,
          );
          for (const dim of dimensions) insertValueSafe(id, dim.id, 0);
          matchedIds.add(id);
          cardId = id;
          created += 1;
          updated += 1;
        }

        for (const [dimId, value] of Object.entries(card.values)) {
          if (!autoIds.has(dimId)) continue;
          if (!Number.isFinite(value)) continue;
          insertValueSafe(cardId, dimId, value);
        }
      }

      if (options.archiveMissing !== false) {
        for (const row of existingRows) {
          if (row.archived === 0 && !matchedIds.has(row.id)) {
            archiveRow.run(startedAt, row.id);
            archived += 1;
          }
        }
      }

      if ((dimensionsAdded > 0 || initialized) && options.defaultView && dimensions.length >= 2) {
        const pair = ensureDistinctPair(dimensions, options.defaultView.dimX, options.defaultView.dimY);
        upsertSetting.run('view', JSON.stringify(pair));
      }

      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    const archivedRow = db.prepare('SELECT COUNT(*) AS n FROM cards WHERE archived = 1').get() as { n: number };
    return {
      total: incoming.length,
      created,
      updated,
      renamed,
      restored,
      archived,
      dimensionsAdded,
      archivedTotal: archivedRow.n,
    };
  }

  function getStats(): CanvasStats {
    const dimensionRow = db.prepare('SELECT COUNT(*) AS n FROM dimensions').get() as { n: number };
    const activeRow = db.prepare('SELECT COUNT(*) AS n FROM cards WHERE archived = 0').get() as { n: number };
    const archivedRow = db.prepare('SELECT COUNT(*) AS n FROM cards WHERE archived = 1').get() as { n: number };
    const anchorRow = db.prepare('SELECT COUNT(*) AS n FROM anchors').get() as { n: number };
    return {
      activeCards: activeRow.n,
      archivedCards: archivedRow.n,
      dimensions: dimensionRow.n,
      anchors: anchorRow.n,
    };
  }

  const countRow = db.prepare('SELECT COUNT(*) AS n FROM dimensions').get() as { n: number };
  if (countRow.n === 0 && options.seed !== false) {
    saveState(createDefaultState());
  }

  return {
    getState,
    saveState,
    setDimensions,
    setView,
    replaceAnchors,
    upsertAnchor,
    searchCards,
    getCard,
    createCard,
    updateCard,
    deleteCard,
    applySync,
    getStats,
    close: () => db.close(),
  };
}