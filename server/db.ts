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
import { seedRatingFromEvidence, tokenizeTopic, topicEvidence } from './topic-elo.ts';

export type StoredCard = TextItem & {
  archived: boolean;
  tags: string[];
  inLinks: number;
  outLinks: number;
};

export type CardLinkInput = {
  target: string;
  kind?: 'wikilink' | 'markdown' | 'manual';
};

export type CardPatch = {
  title?: string;
  path?: string;
  summary?: string;
  sourceHash?: string;
  updatedAt?: number;
  archived?: boolean;
  values?: Record<string, number>;
  tags?: string[];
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
  tags?: string[];
};

export type CardSearchOptions = {
  query?: string;
  limit?: number;
  offset?: number;
  includeArchived?: boolean;
  tag?: string;
  pathPrefix?: string;
  kind?: 'note' | 'index';
  updatedAfter?: number;
  sort?: 'relevance' | 'updated' | 'links';
};

export type CardSearchResult = {
  total: number;
  items: StoredCard[];
};

export type RelatedCardResult = {
  card: StoredCard;
  score: number;
  reasons: string[];
};

export type RelatedCardsOptions = {
  limit?: number;
};

export type AutoDimensionDef = {
  id: string;
  name: string;
  color: string;
  owner?: 'auto' | 'manual';
  topic?: string;
};

export type SeedTopicResult = {
  dimensionId: string;
  topic: string;
  matched: number;
  total: number;
};

export type SyncCardInput = {
  title: string;
  path: string;
  summary: string;
  sourceHash: string;
  updatedAt: number;
  values: Record<string, number>;
  tags?: string[];
  links?: CardLinkInput[];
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
  getRelatedCards(idOrPath: string, options?: RelatedCardsOptions): RelatedCardResult[] | null;
  getCard(idOrPath: string): StoredCard | null;
  createCard(input: NewCardInput): StoredCard;
  updateCard(idOrPath: string, patch: CardPatch): StoredCard;
  deleteCard(idOrPath: string): boolean;
  applySync(cards: SyncCardInput[], options: SyncOptions): SyncResult;
  seedDimensionTopic(dimensionId: string, topicOverride?: string): SeedTopicResult;
  getStats(): CanvasStats;
  close(): void;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dimensions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT 'manual',
  position INTEGER NOT NULL DEFAULT 0,
  topic TEXT NOT NULL DEFAULT ''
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

CREATE TABLE IF NOT EXISTS card_links (
  source_card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  target_path TEXT NOT NULL,
  target_card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'wikilink',
  PRIMARY KEY (source_card_id, target_path, kind)
);

CREATE TABLE IF NOT EXISTS card_tags (
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (card_id, tag)
);

CREATE VIRTUAL TABLE IF NOT EXISTS card_fts USING fts5(
  card_id UNINDEXED,
  title,
  path,
  summary,
  tags,
  tokenize='trigram'
);

CREATE INDEX IF NOT EXISTS idx_cards_path ON cards(path);
CREATE INDEX IF NOT EXISTS idx_cards_archived ON cards(archived);
CREATE INDEX IF NOT EXISTS idx_cards_hash ON cards(source_hash);
CREATE INDEX IF NOT EXISTS idx_card_values_dim ON card_values(dimension_id);
CREATE INDEX IF NOT EXISTS idx_card_links_source ON card_links(source_card_id);
CREATE INDEX IF NOT EXISTS idx_card_links_target ON card_links(target_card_id);
CREATE INDEX IF NOT EXISTS idx_card_links_target_path ON card_links(target_path);
CREATE INDEX IF NOT EXISTS idx_card_tags_tag ON card_tags(tag);
`;

type DimensionRow = {
  id: string;
  name: string;
  color: string;
  owner: string;
  topic: string;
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

export function normalizeTag(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/^#+/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function normalizeTags(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const tag = normalizeTag(value);
    if (!tag || tag.length > 80 || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 32) break;
  }
  return out;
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
  const dimensionColumns = db.prepare('PRAGMA table_info(dimensions)').all() as Array<{ name: string }>;
  if (!dimensionColumns.some((col) => col.name === 'topic')) {
    db.exec("ALTER TABLE dimensions ADD COLUMN topic TEXT NOT NULL DEFAULT '';");
  }

  const selectDims = db.prepare(
    'SELECT id, name, color, owner, topic FROM dimensions ORDER BY position ASC, id ASC',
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
    'INSERT INTO dimensions (id, name, color, owner, position, topic) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const upsertDimension = db.prepare(
    `INSERT INTO dimensions (id, name, color, owner, position, topic) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color, owner = excluded.owner, position = excluded.position, topic = excluded.topic`,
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
  const upsertCardStmt = db.prepare(
    `INSERT INTO cards (id, title, path, summary, source_hash, archived, created_at, updated_at, position)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       path = excluded.path,
       summary = excluded.summary,
       source_hash = excluded.source_hash,
       archived = 0,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       position = excluded.position`,
  );
  const insertFts = db.prepare(
    'INSERT INTO card_fts (card_id, title, path, summary, tags) VALUES (?, ?, ?, ?, ?)',
  );
  const deleteFts = db.prepare('DELETE FROM card_fts WHERE card_id = ?');
  const clearLinks = db.prepare("DELETE FROM card_links WHERE kind != 'manual'");
  const clearTags = db.prepare('DELETE FROM card_tags');
  const insertLink = db.prepare(
    `INSERT OR REPLACE INTO card_links (source_card_id, target_path, target_card_id, kind)
     VALUES (?, ?, ?, ?)`,
  );
  const deleteTagsForCard = db.prepare('DELETE FROM card_tags WHERE card_id = ?');
  const insertTag = db.prepare('INSERT OR IGNORE INTO card_tags (card_id, tag) VALUES (?, ?)');
  const selectFtsRow = db.prepare(
    `SELECT c.id, c.title, c.path, c.summary,
            COALESCE((SELECT group_concat(t.tag, ' ') FROM card_tags t WHERE t.card_id = c.id), '') AS tags
     FROM cards c WHERE c.id = ?`,
  );
  const selectAllFtsRows = db.prepare(
    `SELECT c.id, c.title, c.path, c.summary,
            COALESCE((SELECT group_concat(t.tag, ' ') FROM card_tags t WHERE t.card_id = c.id), '') AS tags
     FROM cards c`,
  );

  function writeFtsForCard(cardId: string): void {
    deleteFts.run(cardId);
    const row = selectFtsRow.get(cardId) as
      | { id: string; title: string; path: string; summary: string; tags: string }
      | undefined;
    if (row) insertFts.run(row.id, row.title, row.path, row.summary, row.tags);
  }

  function rebuildFts(): void {
    db.exec('DELETE FROM card_fts;');
    const rows = selectAllFtsRows.all() as Array<{
      id: string;
      title: string;
      path: string;
      summary: string;
      tags: string;
    }>;
    for (const row of rows) insertFts.run(row.id, row.title, row.path, row.summary, row.tags);
  }

  function writeTagsForCard(cardId: string, tags: unknown): void {
    deleteTagsForCard.run(cardId);
    for (const tag of normalizeTags(tags)) insertTag.run(cardId, tag);
  }

  function readTagsForCards(cardIds: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const id of cardIds) out.set(id, []);
    for (const group of chunks(cardIds, 500)) {
      if (group.length === 0) continue;
      const placeholders = group.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT card_id, tag FROM card_tags WHERE card_id IN (${placeholders}) ORDER BY tag ASC`)
        .all(...group) as Array<{ card_id: string; tag: string }>;
      for (const row of rows) {
        const bucket = out.get(row.card_id);
        if (bucket) bucket.push(row.tag);
      }
    }
    return out;
  }

  function readLinkCountsForCards(cardIds: string[]): {
    inLinks: Map<string, number>;
    outLinks: Map<string, number>;
  } {
    const inLinks = new Map<string, number>();
    const outLinks = new Map<string, number>();
    for (const id of cardIds) {
      inLinks.set(id, 0);
      outLinks.set(id, 0);
    }
    for (const group of chunks(cardIds, 500)) {
      if (group.length === 0) continue;
      const placeholders = group.map(() => '?').join(',');
      const outRows = db
        .prepare(
          `SELECT source_card_id AS id, COUNT(*) AS n FROM card_links
           WHERE source_card_id IN (${placeholders}) GROUP BY source_card_id`,
        )
        .all(...group) as Array<{ id: string; n: number }>;
      for (const row of outRows) outLinks.set(row.id, row.n);
      const inRows = db
        .prepare(
          `SELECT target_card_id AS id, COUNT(*) AS n FROM card_links
           WHERE target_card_id IN (${placeholders}) GROUP BY target_card_id`,
        )
        .all(...group) as Array<{ id: string; n: number }>;
      for (const row of inRows) inLinks.set(row.id, row.n);
    }
    return { inLinks, outLinks };
  }

  function readStoredCards(rows: CardRow[], dimensions: Dimension[]): StoredCard[] {
    const ids = rows.map((row) => row.id);
    const valuesByCard = readValuesForCards(ids, dimensions);
    const tagsByCard = readTagsForCards(ids);
    const { inLinks, outLinks } = readLinkCountsForCards(ids);
    return rows.map((row) =>
      toTextItem(row, dimensions, valuesByCard, {
        tags: tagsByCard.get(row.id) ?? [],
        inLinks: inLinks.get(row.id) ?? 0,
        outLinks: outLinks.get(row.id) ?? 0,
      }),
    );
  }

  function readCardRelations(cardId: string): { tags: string[]; inLinks: number; outLinks: number } {
    const tags = readTagsForCards([cardId]).get(cardId) ?? [];
    const counts = readLinkCountsForCards([cardId]);
    return {
      tags,
      inLinks: counts.inLinks.get(cardId) ?? 0,
      outLinks: counts.outLinks.get(cardId) ?? 0,
    };
  }

  function readDimensions(): Dimension[] {
    return (selectDims.all() as DimensionRow[]).map((row) => ({
      id: row.id,
      name: row.name,
      color: row.color,
      owner: row.owner === 'auto' ? 'auto' : 'manual',
      ...(row.topic ? { topic: row.topic } : {}),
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
    relations: { tags: string[]; inLinks: number; outLinks: number } = {
      tags: [],
      inLinks: 0,
      outLinks: 0,
    },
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
      tags: relations.tags,
      inLinks: relations.inLinks,
      outLinks: relations.outLinks,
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
        (dim.topic ?? '').trim(),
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

    const inLinksByCard = new Map<string, number>();
    const outLinksByCard = new Map<string, number>();
    const primaryTagByCard = new Map<string, string>();
    if (rows.length > 0) {
      // One scan over card_links computes both degrees (active source/target only).
      const activeIds = new Set(rows.map((row) => row.id));
      const linkRows = db
        .prepare(
          `SELECT source_card_id, target_card_id
           FROM card_links
           WHERE target_card_id IS NOT NULL`,
        )
        .all() as Array<{ source_card_id: string; target_card_id: string }>;
      for (const link of linkRows) {
        if (activeIds.has(link.source_card_id)) {
          inLinksByCard.set(link.target_card_id, (inLinksByCard.get(link.target_card_id) ?? 0) + 1);
        }
        if (activeIds.has(link.target_card_id)) {
          outLinksByCard.set(link.source_card_id, (outLinksByCard.get(link.source_card_id) ?? 0) + 1);
        }
      }

      // Pick one grouping-friendly primaryTag per card: a non-stop tag (<= max(20, 8% of
      // active corpus)) shared by the most peers. Ubiquitous tags like bilibili/video are
      // skipped entirely so they cannot collapse most of the library into one color.
      const allCardTags = db
        .prepare(
          `SELECT ct.card_id, ct.tag
           FROM card_tags ct
           INNER JOIN cards c ON c.id = ct.card_id AND c.archived = 0`,
        )
        .all() as Array<{ card_id: string; tag: string }>;
      const tagFreq = new Map<string, number>();
      for (const r of allCardTags) {
        tagFreq.set(r.tag, (tagFreq.get(r.tag) ?? 0) + 1);
      }
      const stopCap =
        rows.length > 20 ? Math.max(20, Math.floor(rows.length * 0.08)) : rows.length;
      const bestFreqByCard = new Map<string, number>();
      for (const r of allCardTags) {
        const freq = tagFreq.get(r.tag) ?? 1;
        if (freq > stopCap) continue;
        const prev = bestFreqByCard.get(r.card_id);
        if (
          prev === undefined ||
          freq > prev ||
          (freq === prev && r.tag < (primaryTagByCard.get(r.card_id) ?? ''))
        ) {
          bestFreqByCard.set(r.card_id, freq);
          primaryTagByCard.set(r.card_id, r.tag);
        }
      }
    }

    const texts: TextItem[] = rows.map((row) => {
      const inLinks = inLinksByCard.get(row.id) ?? 0;
      const outLinks = outLinksByCard.get(row.id) ?? 0;
      const primaryTag = primaryTagByCard.get(row.id);
      return {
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
        inLinks,
        outLinks,
        ...(primaryTag ? { primaryTag } : {}),
      };
    });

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

      // Active cards are owned by the snapshot, but links/tags live in side
      // tables keyed by card id. Update rows in place so relations survive UI
      // saves (previously DELETE + INSERT cascaded them away).
      const existingActive = new Map<string, CardRow>();
      for (const row of selectAllCards.all() as CardRow[]) {
        if (row.archived === 0) existingActive.set(row.id, row);
      }
      const incomingIds = new Set<string>();
      state.texts.forEach((text, index) => {
        incomingIds.add(text.id);
        const previous = existingActive.get(text.id);
        upsertCardStmt.run(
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
        const changed =
          !previous ||
          previous.title !== text.title ||
          previous.path !== normalizeCardPath(text.path) ||
          previous.summary !== clampSummary(text.summary ?? '');
        if (changed) writeFtsForCard(text.id);
      });
      const deleteCardStmt = db.prepare('DELETE FROM cards WHERE id = ?');
      for (const id of existingActive.keys()) {
        if (incomingIds.has(id)) continue;
        deleteFts.run(id);
        deleteCardStmt.run(id);
      }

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
    const tag = normalizeTag(options.tag ?? '');
    const pathPrefix = normalizeCardPath(options.pathPrefix ?? '');
    const kind =
      options.kind === 'index' || options.kind === 'note' ? options.kind : undefined;
    const updatedAfter = Number.isFinite(options.updatedAfter)
      ? Math.trunc(options.updatedAfter as number)
      : undefined;
    const sort = options.sort ?? (query ? 'relevance' : 'updated');

    const filters: string[] = [];
    const filterParams: Array<string | number> = [];
    if (!includeArchived) filters.push('c.archived = 0');
    if (tag) {
      filters.push('EXISTS (SELECT 1 FROM card_tags ft WHERE ft.card_id = c.id AND ft.tag = ?)');
      filterParams.push(tag);
    }
    if (pathPrefix) {
      filters.push("c.path LIKE ? ESCAPE '\\'");
      filterParams.push(`${escapeLike(pathPrefix)}%`);
    }
    if (kind === 'index') filters.push("c.path LIKE 'indexes/%'");
    else if (kind === 'note') filters.push("c.path NOT LIKE 'indexes/%'");
    if (updatedAfter !== undefined) {
      filters.push('c.updated_at >= ?');
      filterParams.push(updatedAfter);
    }

    const terms = query.split(/\s+/).filter(Boolean);
    const useFts =
      terms.length > 0 && terms.every((term) => Array.from(term).length >= 3);
    const ftsExpression = useFts
      ? terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' AND ')
      : '';

    let fromClause = 'FROM cards c';
    const whereClauses: string[] = [];
    const params: Array<string | number> = [];
    if (useFts) {
      fromClause = 'FROM card_fts JOIN cards c ON c.id = card_fts.card_id';
      whereClauses.push('card_fts MATCH ?');
      params.push(ftsExpression);
    } else if (terms.length > 0) {
      for (const term of terms) {
        const like = `%${escapeLike(term)}%`;
        whereClauses.push(
          "(c.title LIKE ? ESCAPE '\\' OR c.path LIKE ? ESCAPE '\\' OR c.summary LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM card_tags lt WHERE lt.card_id = c.id AND lt.tag LIKE ? ESCAPE '\\'))",
        );
        params.push(like, like, like, like);
      }
    }
    whereClauses.push(...filters);
    params.push(...filterParams);
    const clause = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const totalRow = db
      .prepare(`SELECT COUNT(*) AS n ${fromClause} ${clause}`)
      .get(...params) as { n: number };

    let orderBy = 'c.archived ASC, c.updated_at DESC, c.position ASC, c.id ASC';
    if (sort === 'links') {
      orderBy =
        '(SELECT COUNT(*) FROM card_links lk WHERE lk.target_card_id = c.id) DESC, c.updated_at DESC, c.id ASC';
    } else if (sort === 'relevance' && useFts) {
      orderBy = 'bm25(card_fts) ASC, c.updated_at DESC, c.id ASC';
    }
    const rows = db
      .prepare(
        `SELECT c.id, c.title, c.path, c.summary, c.source_hash, c.archived, c.created_at, c.updated_at, c.position
         ${fromClause} ${clause}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as CardRow[];
    return {
      total: totalRow.n,
      items: readStoredCards(rows, dimensions),
    };
  }

  function getRelatedCards(
    idOrPath: string,
    options: RelatedCardsOptions = {},
  ): RelatedCardResult[] | null {
    const source = findCardRow(idOrPath);
    if (!source) return null;
    const sourceId = source.id;
    const limit = Math.min(50, Math.max(1, Math.trunc(options.limit ?? 15)));
    const neighbors = new Map<string, { score: number; reasons: Set<string> }>();
    const addScore = (id: string | null | undefined, score: number, reason: string) => {
      if (!id || id === sourceId || score <= 0) return;
      const entry = neighbors.get(id) ?? { score: 0, reasons: new Set<string>() };
      entry.score += score;
      entry.reasons.add(reason);
      neighbors.set(id, entry);
    };

    const outRows = db
      .prepare(
        `SELECT l.target_card_id, l.target_path
         FROM card_links l
         INNER JOIN cards c ON c.id = l.target_card_id AND c.archived = 0
         WHERE l.source_card_id = ? AND l.target_card_id IS NOT NULL`,
      )
      .all(sourceId) as Array<{ target_card_id: string; target_path: string }>;
    const backRows = db
      .prepare(
        `SELECT l.source_card_id
         FROM card_links l
         INNER JOIN cards c ON c.id = l.source_card_id AND c.archived = 0
         WHERE l.target_card_id = ?`,
      )
      .all(sourceId) as Array<{ source_card_id: string }>;

    const outSet = new Set<string>();
    const hop1 = new Set<string>();
    for (const row of outRows) {
      outSet.add(row.target_card_id);
      hop1.add(row.target_card_id);
      addScore(row.target_card_id, 4, 'links_to');
    }
    for (const row of backRows) {
      hop1.add(row.source_card_id);
      addScore(row.source_card_id, 4, 'linked_by');
    }

    // Measure degree of 1-hop neighbors to dampen high-indegree hubs and prevent
    // mega-index pages from flooding 2-hop & co-citation candidates.
    const hop1All = [...hop1].filter((id) => id !== sourceId);
    const hubDegree = new Map<string, number>();
    if (hop1All.length > 0) {
      for (const group of chunks(hop1All, 300)) {
        const ph = group.map(() => '?').join(',');
        const degIn = db
          .prepare(
            `SELECT target_card_id AS id, COUNT(*) AS n FROM card_links
             WHERE target_card_id IN (${ph}) GROUP BY target_card_id`,
          )
          .all(...group) as Array<{ id: string; n: number }>;
        for (const r of degIn) hubDegree.set(r.id, (hubDegree.get(r.id) ?? 0) + r.n);
        const degOut = db
          .prepare(
            `SELECT source_card_id AS id, COUNT(*) AS n FROM card_links
             WHERE source_card_id IN (${ph}) AND target_card_id IS NOT NULL GROUP BY source_card_id`,
          )
          .all(...group) as Array<{ id: string; n: number }>;
        for (const r of degOut) hubDegree.set(r.id, (hubDegree.get(r.id) ?? 0) + r.n);
      }
    }

    // Prioritize specific (low-degree) 1-hop bridges; skip ultra-hubs (>120 links) for 2-hop expansion.
    const MAX_HUB_DEGREE = 120;
    const hop1Bridges = hop1All
      .filter((id) => (hubDegree.get(id) ?? 1) <= MAX_HUB_DEGREE)
      .sort((a, b) => (hubDegree.get(a) ?? 1) - (hubDegree.get(b) ?? 1))
      .slice(0, 60);

    // Track per-candidate indirect (2-hop + co-citation) score with a hard cap < direct 1-hop (4.0).
    const indirectScore = new Map<string, { score: number; reasons: Set<string> }>();
    const addIndirect = (id: string | null | undefined, delta: number, reason: string) => {
      if (!id || id === sourceId || delta <= 0) return;
      const cur = indirectScore.get(id) ?? { score: 0, reasons: new Set<string>() };
      cur.score = Math.min(2.6, cur.score + delta);
      cur.reasons.add(reason);
      indirectScore.set(id, cur);
    };

    for (const group of chunks(hop1Bridges, 200)) {
      if (group.length === 0) continue;
      const placeholders = group.map(() => '?').join(',');
      const secondOut = db
        .prepare(
          `SELECT l.source_card_id AS via, l.target_card_id AS target
           FROM card_links l
           INNER JOIN cards tc ON tc.id = l.target_card_id AND tc.archived = 0
           WHERE l.source_card_id IN (${placeholders}) AND l.target_card_id IS NOT NULL
           LIMIT 2000`,
        )
        .all(...group) as Array<{ via: string; target: string }>;
      for (const row of secondOut) {
        const deg = Math.max(1, hubDegree.get(row.via) ?? 1);
        const damped = 1.5 / Math.sqrt(Math.max(1, deg / 4));
        addIndirect(row.target, damped, 'second_hop');
      }

      // Exclude source's own outgoing targets from secondIn because cards linking to
      // source's outgoing targets are already scored as co_citation (avoid double counting).
      const backBridges = group.filter((id) => !outSet.has(id));
      if (backBridges.length > 0) {
        const backPh = backBridges.map(() => '?').join(',');
        const secondIn = db
          .prepare(
            `SELECT l.target_card_id AS via, l.source_card_id AS source
             FROM card_links l
             INNER JOIN cards sc ON sc.id = l.source_card_id AND sc.archived = 0
             WHERE l.target_card_id IN (${backPh})
             LIMIT 2000`,
          )
          .all(...backBridges) as Array<{ via: string; source: string }>;
        for (const row of secondIn) {
          const deg = Math.max(1, hubDegree.get(row.via) ?? 1);
          const damped = 1.5 / Math.sqrt(Math.max(1, deg / 4));
          addIndirect(row.source, damped, 'second_hop_backlink');
        }
      }
    }

    // Co-citation over non-ultra-hub outgoing targets only, weighted by hub damping.
    const coTargets = [...outSet]
      .filter((id) => (hubDegree.get(id) ?? 1) <= MAX_HUB_DEGREE)
      .slice(0, 60);
    if (coTargets.length > 0) {
      const coPh = coTargets.map(() => '?').join(',');
      const coRows = db
        .prepare(
          `SELECT l.source_card_id AS id, l.target_card_id AS via
           FROM card_links l
           INNER JOIN cards sc ON sc.id = l.source_card_id AND sc.archived = 0
           WHERE l.target_card_id IN (${coPh}) AND l.source_card_id != ?
           LIMIT 2500`,
        )
        .all(...coTargets, sourceId) as Array<{ id: string; via: string }>;
      const coByCard = new Map<string, { score: number; count: number }>();
      for (const row of coRows) {
        const deg = Math.max(1, hubDegree.get(row.via) ?? 1);
        const damped = 1.1 / Math.sqrt(Math.max(1, deg / 4));
        const cur = coByCard.get(row.id) ?? { score: 0, count: 0 };
        cur.score += damped;
        cur.count += 1;
        coByCard.set(row.id, cur);
      }
      for (const [id, entry] of coByCard) {
        addIndirect(id, entry.score, `co_citation:${entry.count}`);
      }
    }

    for (const [id, entry] of indirectScore) {
      for (const reason of entry.reasons) {
        const cur = neighbors.get(id) ?? { score: 0, reasons: new Set<string>() };
        cur.reasons.add(reason);
        neighbors.set(id, cur);
      }
      const target = neighbors.get(id);
      if (target) target.score += Math.round(entry.score * 100) / 100;
    }

    const sourceTags = (db
      .prepare('SELECT tag FROM card_tags WHERE card_id = ?')
      .all(sourceId) as Array<{ tag: string }>).map((row) => row.tag);
    if (sourceTags.length > 0) {
      // Weight shared tags by rarity (IDF) over active cards only.
      // Skip ubiquitous tags (>8% of active corpus or >400 cards when corpus > 50).
      const totalActive = (db.prepare('SELECT COUNT(*) AS n FROM cards WHERE archived = 0').get() as { n: number }).n;
      const maxTagDocs = totalActive > 50 ? Math.max(400, Math.floor(totalActive * 0.08)) : totalActive;
      const minIdf = totalActive > 20 ? 0.8 : 0.25;
      const tagPlaceholders = sourceTags.map(() => '?').join(',');
      const freqRows = db
        .prepare(
          `SELECT ct.tag, COUNT(*) AS n
           FROM card_tags ct
           INNER JOIN cards c ON c.id = ct.card_id AND c.archived = 0
           WHERE ct.tag IN (${tagPlaceholders})
           GROUP BY ct.tag`,
        )
        .all(...sourceTags) as Array<{ tag: string; n: number }>;
      const weights = new Map<string, number>();
      for (const row of freqRows) {
        if (totalActive > 50 && row.n > maxTagDocs) continue;
        const weight = Math.min(2.5, Math.log((totalActive + 1) / (row.n + 1)));
        if (weight >= minIdf) weights.set(row.tag, weight);
      }
      const rareTags = [...weights.keys()];
      if (rareTags.length > 0) {
        const rarePlaceholders = rareTags.map(() => '?').join(',');
        const sharedRows = db
          .prepare(
            `SELECT ct.card_id, ct.tag
             FROM card_tags ct
             INNER JOIN cards c ON c.id = ct.card_id AND c.archived = 0
             WHERE ct.tag IN (${rarePlaceholders}) AND ct.card_id != ?
             LIMIT 3000`,
          )
          .all(...rareTags, sourceId) as Array<{ card_id: string; tag: string }>;
        const perCandidate = new Map<string, { score: number; count: number }>();
        for (const row of sharedRows) {
          const entry = perCandidate.get(row.card_id) ?? { score: 0, count: 0 };
          entry.score += weights.get(row.tag) ?? 0;
          entry.count += 1;
          perCandidate.set(row.card_id, entry);
        }
        for (const [candidateId, entry] of perCandidate) {
          addScore(
            candidateId,
            Math.min(3.2, Math.round(entry.score * 100) / 100),
            `shared_tags:${entry.count}`,
          );
        }
      }
    }

    const ranked = [...neighbors.entries()]
      .map(([id, entry]) => ({ id, score: entry.score, reasons: [...entry.reasons].sort() }))
      .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
      .slice(0, Math.max(limit * 3, 30));
    if (ranked.length === 0) return [];

    const dimensions = readDimensions();
    const ids = ranked.map((entry) => entry.id);
    const cardRows = new Map<string, CardRow>();
    for (const group of chunks(ids, 500)) {
      const placeholders = group.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT id, title, path, summary, source_hash, archived, created_at, updated_at, position
           FROM cards WHERE archived = 0 AND id IN (${placeholders})`,
        )
        .all(...group) as CardRow[];
      for (const row of rows) cardRows.set(row.id, row);
    }
    const activeRanked = ranked.filter((entry) => cardRows.has(entry.id)).slice(0, limit);
    if (activeRanked.length === 0) return [];
    const stored = readStoredCards(
      activeRanked.map((entry) => cardRows.get(entry.id) as CardRow),
      dimensions,
    );
    return activeRanked.map((entry, index) => ({
      card: stored[index],
      score: Math.round(entry.score * 1000) / 1000,
      reasons: entry.reasons,
    }));
  }

  function getCard(idOrPath: string): StoredCard | null {
    const dimensions = readDimensions();
    const row = findCardRow(idOrPath);
    if (!row) return null;
    const valuesByCard = readValuesForCards([row.id], dimensions);
    return toTextItem(row, dimensions, valuesByCard, readCardRelations(row.id));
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
      if (input.tags !== undefined) writeTagsForCard(id, input.tags);
      writeFtsForCard(id);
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
      if (patch.tags !== undefined) writeTagsForCard(row.id, patch.tags);
      writeFtsForCard(row.id);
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
    deleteFts.run(row.id);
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
              ...(def.topic ? { topic: def.topic } : {}),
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
          const owner = def.owner === 'manual' ? 'manual' : 'auto';
          const topic = (def.topic ?? '').trim();
          insertDimension.run(def.id, def.name, def.color, owner, nextPosition, topic);
          dimensions = [...dimensions, { id: def.id, name: def.name, color: def.color, owner, ...(topic ? { topic } : {}) }];
          dimensionIds.add(def.id);
          dimensionsAdded += 1;
        } else {
          const topic = (def.topic ?? '').trim();
          db.prepare('UPDATE dimensions SET name = ?, color = ?, owner = ?, topic = ? WHERE id = ?').run(
            def.name,
            def.color,
            def.owner === 'manual' ? 'manual' : 'auto',
            topic,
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
      const syncedCards: Array<{ card: SyncCardInput; cardId: string }> = [];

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
          for (const dim of dimensions) {
            insertValueSafe(id, dim.id, 0);
            const topic = (dim.topic ?? '').trim();
            if (topic && !autoIds.has(dim.id)) {
              const terms = tokenizeTopic(topic);
              const evidence = topicEvidence(
                terms,
                { title: card.title, path, summary: clampSummary(card.summary) },
                card.tags ?? [],
              );
              const rating = seedRatingFromEvidence(evidence);
              if (rating !== 0) insertValueSafe(id, dim.id, rating);
            }
          }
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
        syncedCards.push({ card, cardId });
      }

      if (options.archiveMissing !== false) {
        for (const row of existingRows) {
          if (row.archived === 0 && !matchedIds.has(row.id)) {
            archiveRow.run(startedAt, row.id);
            archived += 1;
          }
        }
      }

      // Rebuild the relation layer from the complete scan. Targets are resolved
      // against active paths (after archiving missing cards) so renames/removals
      // do not leave dangling edges behind, while manual links are preserved.
      clearLinks.run();
      clearTags.run();
      const activePathToId = new Map<string, string>();
      for (const row of db.prepare('SELECT id, path FROM cards WHERE archived = 0').all() as Array<{ id: string; path: string }>) {
        activePathToId.set(normalizeCardPath(row.path), row.id);
      }
      for (const { card, cardId } of syncedCards) {
        writeTagsForCard(cardId, card.tags ?? []);
        for (const link of card.links ?? []) {
          const targetPath = normalizeCardPath(link.target);
          if (!targetPath) continue;
          const targetId = activePathToId.get(targetPath) ?? null;
          const kind =
            link.kind === 'markdown' || link.kind === 'manual' ? link.kind : 'wikilink';
          insertLink.run(cardId, targetPath, targetId, kind);
        }
      }
      rebuildFts();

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

  function seedDimensionTopic(dimensionId: string, topicOverride?: string): SeedTopicResult {
    const dimensions = readDimensions();
    const dim = dimensions.find((item) => item.id === dimensionId);
    if (!dim) throw httpError(404, `Unknown dimension: ${dimensionId}`);
    const topic = (topicOverride ?? dim.topic ?? '').trim();
    if (!topic) throw httpError(400, 'Dimension has no topic. Set a topic first.');
    const terms = tokenizeTopic(topic);
    if (terms.length === 0) throw httpError(400, 'Topic has no usable terms.');

    const activeCards = db
      .prepare('SELECT id, title, path, summary FROM cards WHERE archived = 0')
      .all() as Array<{ id: string; title: string; path: string; summary: string }>;
    const tagsByCard = new Map<string, string[]>();
    const tagRows = db
      .prepare(
        `SELECT ct.card_id AS card_id, ct.tag AS tag
         FROM card_tags ct INNER JOIN cards c ON c.id = ct.card_id
         WHERE c.archived = 0`,
      )
      .all() as Array<{ card_id: string; tag: string }>;
    for (const row of tagRows) {
      const list = tagsByCard.get(row.card_id);
      if (list) list.push(row.tag);
      else tagsByCard.set(row.card_id, [row.tag]);
    }

    let matched = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE dimensions SET topic = ? WHERE id = ?').run(topic, dimensionId);
      db.prepare('DELETE FROM card_values WHERE dimension_id = ?').run(dimensionId);
      for (const card of activeCards) {
        const evidence = topicEvidence(terms, card, tagsByCard.get(card.id) ?? []);
        const rating = seedRatingFromEvidence(evidence);
        if (rating === 0) continue;
        insertValueSafe(card.id, dimensionId, rating);
        matched += 1;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    return { dimensionId, topic, matched, total: activeCards.length };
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
  const totalCountRow = db.prepare('SELECT COUNT(*) AS n FROM cards').get() as { n: number };
  const ftsCountRow = db.prepare('SELECT COUNT(*) AS n FROM card_fts').get() as { n: number };
  if (totalCountRow.n !== ftsCountRow.n) {
    db.exec('BEGIN IMMEDIATE');
    try {
      rebuildFts();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    getState,
    saveState,
    setDimensions,
    setView,
    replaceAnchors,
    upsertAnchor,
    searchCards,
    getRelatedCards,
    getCard,
    createCard,
    updateCard,
    deleteCard,
    applySync,
    seedDimensionTopic,
    getStats,
    close: () => db.close(),
  };
}