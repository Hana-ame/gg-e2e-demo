import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createDefaultState,
  ensureDistinctPair,
  type AgentAnchor,
  type CanvasState,
  type Dimension,
  type TextItem,
} from '../src/model.ts';

export type CanvasDb = {
  getState(): CanvasState;
  saveState(state: CanvasState): void;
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
  created_at: number;
  updated_at: number;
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

/**
 * Opens the local SQLite database that owns canvas state. The long Markdown
 * bodies stay on disk under E:\knowledge-base; cards only keep title, path,
 * short summary and dimension values.
 */
export function openCanvasDb(dbPath: string): CanvasDb {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);

  const selectDims = db.prepare(
    'SELECT id, name, color, owner FROM dimensions ORDER BY position ASC, id ASC',
  );
  const selectCards = db.prepare(
    'SELECT id, title, path, summary, source_hash, created_at, updated_at FROM cards WHERE archived = 0 ORDER BY position ASC, id ASC',
  );
  const selectValues = db.prepare(
    'SELECT card_id, dimension_id, value FROM card_values',
  );
  const selectAnchors = db.prepare(
    'SELECT id, name, a, b, dim_x, dim_y FROM anchors ORDER BY position ASC, id ASC',
  );
  const selectSetting = db.prepare('SELECT value FROM settings WHERE key = ?');

  const insertDimension = db.prepare(
    'INSERT INTO dimensions (id, name, color, owner, position) VALUES (?, ?, ?, ?, ?)',
  );
  const insertCard = db.prepare(
    'INSERT INTO cards (id, title, path, summary, source_hash, archived, created_at, updated_at, position) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)',
  );
  const insertValue = db.prepare(
    'INSERT INTO card_values (card_id, dimension_id, value) VALUES (?, ?, ?)',
  );
  const insertAnchor = db.prepare(
    'INSERT INTO anchors (id, name, a, b, dim_x, dim_y, position) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const upsertSetting = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );

  function getState(): CanvasState {
    const dimensions: Dimension[] = (selectDims.all() as DimensionRow[]).map((row) => ({
      id: row.id,
      name: row.name,
      color: row.color,
      owner: row.owner === 'auto' ? 'auto' : 'manual',
    }));
    if (dimensions.length < 2) return createDefaultState();

    const valuesByCard = new Map<string, Record<string, number>>();
    for (const row of selectCards.all() as CardRow[]) {
      const values: Record<string, number> = {};
      for (const dim of dimensions) values[dim.id] = 0;
      valuesByCard.set(row.id, values);
    }
    for (const row of selectValues.all() as ValueRow[]) {
      const values = valuesByCard.get(row.card_id);
      if (values && row.dimension_id in values) {
        values[row.dimension_id] = Number.isFinite(row.value) ? row.value : 0;
      }
    }

    const texts: TextItem[] = (selectCards.all() as CardRow[]).map((row) => ({
      id: row.id,
      title: row.title,
      path: row.path,
      summary: row.summary,
      sourceHash: row.source_hash,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      values: valuesByCard.get(row.id) ?? Object.fromEntries(dimensions.map((dim) => [dim.id, 0])),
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

    return {
      dimensions,
      texts,
      agents,
      view: ensureDistinctPair(dimensions, requestedX, requestedY),
    };
  }

  function saveState(state: CanvasState): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM card_values; DELETE FROM anchors; DELETE FROM cards; DELETE FROM dimensions;');

      state.dimensions.forEach((dim, index) => {
        insertDimension.run(dim.id, dim.name, dim.color, dim.owner === 'auto' ? 'auto' : 'manual', index);
      });

      state.texts.forEach((text, index) => {
        insertCard.run(
          text.id,
          text.title,
          text.path ?? '',
          text.summary ?? '',
          text.sourceHash ?? '',
          text.createdAt,
          text.updatedAt ?? text.createdAt,
          index,
        );
        for (const dim of state.dimensions) {
          const value = text.values[dim.id];
          insertValue.run(text.id, dim.id, Number.isFinite(value) ? value : 0);
        }
      });

      state.agents.forEach((agent, index) => {
        insertAnchor.run(agent.id, agent.name, agent.a, agent.b, agent.dimX, agent.dimY, index);
      });

      upsertSetting.run('view', JSON.stringify(state.view));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const countRow = db.prepare('SELECT COUNT(*) AS n FROM dimensions').get() as { n: number };
  if (countRow.n === 0) {
    saveState(createDefaultState());
  }

  return {
    getState,
    saveState,
    close: () => db.close(),
  };
}