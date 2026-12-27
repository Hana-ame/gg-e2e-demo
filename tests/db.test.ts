import test from 'node:test';
import assert from 'node:assert/strict';
import { openCanvasDb } from '../server/db.ts';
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