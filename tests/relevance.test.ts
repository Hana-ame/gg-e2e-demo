import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCanvasDb } from '../server/db.ts';
import { AUTO_DIMENSIONS, scanKnowledgeBase, syncKnowledgeBase } from '../server/kb-sync.ts';

function makeCards() {
  const base = { 'auto-kind': -2.5 };
  return [
    {
      title: '量子计算入门',
      path: 'notes/a.md',
      summary: '量子比特与量子门',
      sourceHash: 'h-a',
      updatedAt: 1000,
      tags: ['quantum', 'physics', 'bilibili'],
      links: [
        { target: 'notes/b.md', kind: 'wikilink' as const },
        { target: 'notes/c.md', kind: 'wikilink' as const },
      ],
      values: { ...base, 'auto-time': 1, 'auto-link': 1, 'auto-size': 0 },
    },
    {
      title: '量子算法笔记',
      path: 'notes/b.md',
      summary: 'Shor 与 Grover',
      sourceHash: 'h-b',
      updatedAt: 2000,
      tags: ['quantum', 'algorithm', 'bilibili'],
      links: [{ target: 'notes/c.md', kind: 'markdown' as const }],
      values: { ...base, 'auto-time': 2, 'auto-link': 1, 'auto-size': 1 },
    },
    {
      title: '经典力学',
      path: 'notes/c.md',
      summary: '牛顿力学',
      sourceHash: 'h-c',
      updatedAt: 3000,
      tags: ['physics'],
      links: [{ target: 'notes/a.md', kind: 'wikilink' as const }],
      values: { ...base, 'auto-time': 3, 'auto-link': 1, 'auto-size': 2 },
    },
    {
      title: '孤立卡片',
      path: 'notes/d.md',
      summary: '独立主题',
      sourceHash: 'h-d',
      updatedAt: 4000,
      tags: ['bilibili'],
      links: [],
      values: { ...base, 'auto-time': 4, 'auto-link': 0, 'auto-size': 3 },
    },
    {
      title: '主题索引页',
      path: 'indexes/top.md',
      summary: '主题索引',
      sourceHash: 'h-top',
      updatedAt: 5000,
      tags: ['index'],
      links: [
        { target: 'notes/a.md', kind: 'wikilink' as const },
        { target: 'notes/d.md', kind: 'wikilink' as const },
      ],
      values: { ...base, 'auto-kind': 2.5, 'auto-time': 5, 'auto-link': 1, 'auto-size': 0 },
    },
  ];
}

test('relevance layer stores tags/links, supports FTS and facets, related cards and survives saveState', () => {
  const db = openCanvasDb(':memory:');
  try {
    db.applySync(makeCards(), {
      autoDimensions: AUTO_DIMENSIONS,
      archiveMissing: true,
      defaultView: { dimX: 'auto-time', dimY: 'auto-size' },
    });

    const a = db.getCard('notes/a.md');
    assert.ok(a);
    assert.ok(a.tags.includes('quantum'));
    assert.equal(a.outLinks, 2);
    assert.equal(a.inLinks, 2);

    const fts = db.searchCards({ query: '量子计算' });
    assert.equal(fts.total, 1);
    assert.equal(fts.items[0].path, 'notes/a.md');

    const facet = db.searchCards({ query: '量子', tag: 'algorithm' });
    assert.equal(facet.total, 1);
    assert.equal(facet.items[0].path, 'notes/b.md');

    assert.equal(db.searchCards({ pathPrefix: 'indexes/' }).total, 1);
    assert.equal(db.searchCards({ kind: 'note' }).total, 4);
    assert.equal(db.searchCards({ kind: 'index' }).total, 1);
    const ranked = db.searchCards({ sort: 'links', limit: 3 });
    assert.ok((ranked.items[0].inLinks ?? 0) >= (ranked.items[ranked.items.length - 1].inLinks ?? 0));

    const related = db.getRelatedCards('notes/a.md', { limit: 10 });
    assert.ok(related);
    const relatedPaths = related.map((entry) => entry.card.path);
    assert.ok(relatedPaths.includes('notes/b.md'));
    assert.ok(relatedPaths.includes('notes/c.md'));
    assert.ok(relatedPaths.includes('indexes/top.md'));
    const entryB = related.find((entry) => entry.card.path === 'notes/b.md');
    assert.ok(entryB?.reasons.includes('links_to'));
    assert.ok(entryB?.reasons.some((reason) => reason.startsWith('shared_tags')));

    db.updateCard('notes/d.md', { tags: ['solo', 'unique'] });
    assert.deepEqual(db.getCard('notes/d.md')?.tags.slice().sort(), ['solo', 'unique']);

    // A full snapshot save must not cascade links/tags away.
    db.saveState(db.getState());
    const afterSave = db.getCard('notes/a.md');
    assert.ok(afterSave);
    assert.equal(afterSave.outLinks, 2);
    assert.equal(afterSave.inLinks, 2);
    assert.ok(afterSave.tags.includes('quantum'));
    assert.equal(db.searchCards({ query: '量子计算' }).total, 1);
    assert.equal(db.getRelatedCards('notes/a.md') !== null, true);
    assert.equal(db.getRelatedCards('notes/missing.md'), null);
  } finally {
    db.close();
  }
});

test('kb scanner resolves wikilinks, markdown relative links, frontmatter related links and tags', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tr-relevance-'));
  const db = openCanvasDb(':memory:');
  try {
    mkdirSync(join(root, 'notes', 'sub'), { recursive: true });
    mkdirSync(join(root, 'indexes'), { recursive: true });
    writeFileSync(
      join(root, 'notes', 'a.md'),
      `---
title: 卡片甲
tags: [Alpha, "beta tag"]
related: ["[乙](sub/b.md)"]
---
# 卡片甲
联到 [[sub/b]] 和 [[indexes/c|索引丙]]，还有 [重复](sub/b.md)，外链 [x](https://example.com)，图片 ![i](img.png)。
`,
    );
    writeFileSync(
      join(root, 'notes', 'sub', 'b.md'),
      `---
title: 卡片乙
tags:
  - gamma
  - Alpha
---
正文回链 [甲](../a.md)。
`,
    );
    writeFileSync(
      join(root, 'indexes', 'c.md'),
      `---
title: 索引丙
tags: [index]
---
指向 [甲](../notes/a.md)
`,
    );

    const scan = await scanKnowledgeBase({ kbRoot: root, dirs: ['notes', 'indexes'] });
    assert.equal(scan.cards.length, 3);
    const cardA = scan.cards.find((card) => card.path === 'notes/a.md');
    assert.ok(cardA);
    assert.deepEqual(cardA.tags?.slice().sort(), ['alpha', 'beta tag']);
    assert.deepEqual(
      (cardA.links ?? []).map((link) => link.target).sort(),
      ['indexes/c.md', 'notes/sub/b.md'],
    );
    const cardB = scan.cards.find((card) => card.path === 'notes/sub/b.md');
    assert.ok(cardB);
    assert.deepEqual(cardB.tags?.slice().sort(), ['alpha', 'gamma']);
    assert.deepEqual((cardB.links ?? []).map((link) => link.target), ['notes/a.md']);
    const cardC = scan.cards.find((card) => card.path === 'indexes/c.md');
    assert.ok(cardC);
    assert.deepEqual((cardC.links ?? []).map((link) => link.target), ['notes/a.md']);

    const outcome = await syncKnowledgeBase(db, { kbRoot: root, dirs: ['notes', 'indexes'] });
    assert.equal(outcome.sync?.total, 3);
    const related = db.getRelatedCards('notes/a.md', { limit: 10 });
    assert.ok(related);
    const paths = related.map((entry) => entry.card.path);
    assert.ok(paths.includes('notes/sub/b.md'));
    assert.ok(paths.includes('indexes/c.md'));
    const syncedA = db.getCard('notes/a.md');
    assert.equal(syncedA?.outLinks, 2);
    assert.equal(syncedA?.inLinks, 2);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});