import test from 'node:test';
import assert from 'node:assert/strict';
import { openCanvasDb } from '../server/db.ts';
import { AUTO_DIMENSIONS } from '../server/kb-sync.ts';
import {
  addDimensionToState,
  createDefaultState,
  createEmptyText,
} from '../src/model.ts';

test('SQLite database seeds, saves and reloads knowledge cards without storing long bodies', () => {
  const db = openCanvasDb(':memory:');
  try {
    const initial = db.getState();
    assert.equal(initial.texts.length, 6);
    assert.ok(initial.texts.every((text) => typeof text.path === 'string'));
    assert.ok(initial.texts.every((text) => !('body' in text)));

    const state = createDefaultState();
    const card = {
      ...state.texts[0],
      title: '长期知识卡片',
      path: 'notes/architecture/recall.md',
      summary: '一句话说明，全文按 path 访问。',
      sourceHash: '9c4b71a0e2',
      updatedAt: 1798387200000,
    };
    state.texts[0] = card;
    let withManual = addDimensionToState(state, {
      id: 'dim-manual-focus',
      name: '关注',
      color: '#9db3ac',
      owner: 'manual',
    });
    const nextCard = createEmptyText(withManual.dimensions);
    withManual = {
      ...withManual,
      texts: [...withManual.texts, { ...nextCard, path: 'notes/inbox.md', values: { ...nextCard.values, 'dim-manual-focus': 0 } }],
      view: { dimX: 'dim-manual-focus', dimY: 'dim-manual-focus' },
    };

    db.saveState(withManual);
    const loaded = db.getState();
    const saved = loaded.texts.find((text) => text.id === card.id);
    assert.ok(saved);
    assert.equal(saved.title, '长期知识卡片');
    assert.equal(saved.path, 'notes/architecture/recall.md');
    assert.equal(saved.summary, '一句话说明，全文按 path 访问。');
    assert.equal(saved.sourceHash, '9c4b71a0e2');
    assert.equal(saved.updatedAt, 1798387200000);
    assert.equal(saved.values.a, undefined);
    assert.equal(saved.values['dim-semantic'], 3.2);
    assert.equal(loaded.dimensions.find((dim) => dim.id === 'dim-manual-focus')?.owner, 'manual');
    assert.equal(loaded.texts.length, 7);
    assert.notEqual(loaded.view.dimX, loaded.view.dimY);
    assert.equal(saved.path.endsWith('.md'), true);
  } finally {
    db.close();
  }
});

test('incremental card API supports search, create, update and delete', () => {
  const db = openCanvasDb(':memory:');
  try {
    const created = db.createCard({
      title: '增量检索知识卡片',
      path: 'notes/incremental.md',
      summary: '超长'.repeat(100),
      values: { 'dim-semantic': 1.25 },
    });
    assert.equal(created.summary.length, 120);
    assert.equal(created.values['dim-semantic'], 1.25);

    const found = db.searchCards({ query: 'incremental.md' });
    assert.equal(found.total, 1);
    assert.equal(found.items[0].id, created.id);

    const updated = db.updateCard('notes/incremental.md', {
      title: '改名后的知识卡片',
      summary: '新短说明',
      values: { 'dim-semantic': 2 },
    });
    assert.equal(updated.title, '改名后的知识卡片');
    assert.equal(updated.summary, '新短说明');
    assert.equal(updated.values['dim-semantic'], 2);
    assert.equal(db.getCard(created.id)?.title, '改名后的知识卡片');

    const archived = db.updateCard(created.id, { archived: true });
    assert.equal(archived.archived, true);
    assert.equal(db.searchCards({ query: '改名后的知识卡片' }).total, 0);
    assert.equal(db.searchCards({ query: '改名后的知识卡片', includeArchived: true }).total, 1);

    assert.equal(db.deleteCard(created.id), true);
    assert.equal(db.getCard(created.id), null);
  } finally {
    db.close();
  }
});

test('KB sync adds auto dimensions, preserves manual values, tracks renames by hash and archives missing paths', () => {
  const db = openCanvasDb(':memory:');
  try {
    const autoDimensions = AUTO_DIMENSIONS;
    const first = db.applySync(
      [
        {
          title: '卡片 A',
          path: 'notes/a.md',
          summary: 'A 摘要',
          sourceHash: 'hash-a',
          updatedAt: 1000,
          values: { 'auto-time': 1, 'auto-link': 0.5, 'auto-size': -1, 'auto-kind': -2.5 },
        },
        {
          title: '卡片 B',
          path: 'notes/b.md',
          summary: 'B 摘要',
          sourceHash: 'hash-b',
          updatedAt: 2000,
          values: { 'auto-time': 2, 'auto-link': 0, 'auto-size': 1, 'auto-kind': -2.5 },
        },
      ],
      {
        autoDimensions,
        archiveMissing: true,
        defaultView: { dimX: 'auto-time', dimY: 'auto-link' },
      },
    );
    assert.equal(first.created, 2);
    assert.equal(first.archived, 6);
    assert.equal(first.dimensionsAdded, autoDimensions.length);

    let state = db.getState();
    assert.equal(state.dimensions.find((dim) => dim.id === 'auto-time')?.owner, 'auto');
    assert.equal(state.view.dimX, 'auto-time');
    assert.equal(state.view.dimY, 'auto-link');
    const cardA = state.texts.find((text) => text.path === 'notes/a.md');
    assert.ok(cardA);

    const manualDim = state.dimensions.find((dim) => dim.owner === 'manual')?.id;
    assert.ok(manualDim);
    db.updateCard(cardA.id, { values: { [manualDim]: 1.75 } });

    const second = db.applySync(
      [
        {
          title: '卡片 A 改名',
          path: 'notes/a-renamed.md',
          summary: '新摘要',
          sourceHash: 'hash-a',
          updatedAt: 3000,
          values: { 'auto-time': 2.5, 'auto-link': 1, 'auto-size': 0, 'auto-kind': -2.5 },
        },
      ],
      { autoDimensions, archiveMissing: true },
    );
    assert.equal(second.renamed, 1);
    assert.equal(second.archived, 1);
    state = db.getState();
    const renamed = state.texts.find((text) => text.id === cardA.id);
    assert.ok(renamed);
    assert.equal(renamed.path, 'notes/a-renamed.md');
    assert.equal(renamed.title, '卡片 A 改名');
    assert.equal(renamed.values['auto-time'], 2.5);
    assert.equal(renamed.values[manualDim], 1.75);
    assert.equal(db.getCard('notes/b.md')?.archived, true);

    const restored = db.applySync(
      [
        {
          title: '卡片 A 改名',
          path: 'notes/a-renamed.md',
          summary: '新摘要',
          sourceHash: 'hash-a',
          updatedAt: 3000,
          values: { 'auto-time': 2.5, 'auto-link': 1, 'auto-size': 0, 'auto-kind': -2.5 },
        },
        {
          title: '卡片 B 回来',
          path: 'notes/b.md',
          summary: 'B 摘要 2',
          sourceHash: 'hash-b2',
          updatedAt: 4000,
          values: { 'auto-time': 1, 'auto-link': 0, 'auto-size': 0, 'auto-kind': -2.5 },
        },
      ],
      { autoDimensions, archiveMissing: true },
    );
    assert.equal(restored.restored, 1);
    assert.equal(db.getCard('notes/b.md')?.archived, false);
    assert.deepEqual(db.getStats(), {
      activeCards: 2,
      archivedCards: 6,
      dimensions: state.dimensions.length,
      anchors: 2,
    });
  } finally {
    db.close();
  }
});