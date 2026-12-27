import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanKnowledgeBase } from '../server/kb-sync.ts';
import { diffCanvasState, hasCanvasDiff } from '../src/sync.ts';
import {
  addDimensionToState,
  createDefaultState,
  createEmptyText,
  MAX_COORDINATE,
} from '../src/model.ts';

test('knowledge-base scanner produces lightweight cards with auto dimensions in range', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tr-kb-sync-'));
  try {
    mkdirSync(join(root, 'notes'));
    mkdirSync(join(root, 'indexes'));
    writeFileSync(
      join(root, 'notes', 'a.md'),
      `---
id: a
title: "节点 A"
updated: 2026-12-20
---

# 节点 A

这是第一段摘要，带一个 [链接](../indexes/i.md)。
`,
      'utf8',
    );
    writeFileSync(
      join(root, 'notes', 'b.md'),
      `---
title: 节点 B
updated: 2025-01-01
---

# 节点 B

短说明。
`,
      'utf8',
    );
    writeFileSync(
      join(root, 'indexes', 'i.md'),
      `---
title: 总索引
updated: 2026-12-25
---

# 总索引

- [节点 A](../notes/a.md)
`,
      'utf8',
    );

    const result = await scanKnowledgeBase({ kbRoot: root, dirs: ['notes', 'indexes'] });
    assert.equal(result.scanned, 3);
    assert.equal(result.cards.length, 3);
    const byPath = new Map(result.cards.map((card) => [card.path, card]));
    const a = byPath.get('notes/a.md');
    assert.ok(a);
    assert.equal(a.title, '节点 A');
    assert.match(a.summary, /第一段摘要/);
    assert.equal(a.sourceHash.length, 10);
    assert.equal(a.values['auto-kind'], -2.5);
    const index = byPath.get('indexes/i.md');
    assert.ok(index);
    assert.equal(index.values['auto-kind'], 2.5);
    assert.ok(index.values['auto-link'] > 0);
    assert.ok(a.values['auto-time'] > byPath.get('notes/b.md')!.values['auto-time']);
    for (const card of result.cards) {
      for (const key of ['auto-time', 'auto-link', 'auto-size']) {
        assert.ok(Number.isFinite(card.values[key]) && Math.abs(card.values[key]) <= MAX_COORDINATE, `${key} out of range`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('state diff emits incremental card edits and ignores zero values from added dimensions', () => {
  const base = createDefaultState();
  const unchanged = diffCanvasState(base, base);
  assert.equal(hasCanvasDiff(unchanged), false);

  const moved = {
    ...base,
    texts: base.texts.map((text, index) =>
      index === 0 ? { ...text, values: { ...text.values, 'dim-semantic': 9 } } : text,
    ),
    view: { dimX: 'dim-mood', dimY: 'dim-link' },
    agents: base.agents.map((agent, index) =>
      index === 0 ? { ...agent, a: 4.5 } : agent,
    ),
  };
  const diff = diffCanvasState(base, moved);
  assert.equal(diff.updatedCards.length, 1);
  assert.equal(diff.updatedCards[0].values['dim-semantic'], 9);
  assert.equal(diff.viewChanged, true);
  assert.equal(diff.anchorsChanged, true);
  assert.equal(diff.createdCards.length, 0);

  const withDim = addDimensionToState(base, {
    id: 'dim-new',
    name: '新轴',
    color: '#9db3ac',
    owner: 'manual',
  });
  const addDimensionDiff = diffCanvasState(base, withDim);
  assert.equal(addDimensionDiff.dimensionsChanged, true);
  assert.equal(addDimensionDiff.updatedCards.length, 0);

  const newCard = createEmptyText(base.dimensions);
  const withNewCard = { ...base, texts: [...base.texts, newCard] };
  const createDiff = diffCanvasState(base, withNewCard);
  assert.equal(createDiff.createdCards.length, 1);

  const deletedDiff = diffCanvasState(withNewCard, base);
  assert.deepEqual(deletedDiff.deletedCardIds, [newCard.id]);
});