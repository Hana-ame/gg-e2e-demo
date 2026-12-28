import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCanvasDb } from '../server/db.ts';
import {
  DEFAULT_TOPIC_DIMENSIONS,
  seedRatingFromEvidence,
  tokenizeTopic,
  topicEvidence,
} from '../server/topic-elo.ts';

test('topic tokenizer and evidence weights: tags weigh 3, text hits weigh 2, empty is orthogonal', () => {
  assert.deepEqual(tokenizeTopic('  livestream 直播 / LiveStream, 直播 '), ['livestream', '直播']);
  const terms = tokenizeTopic('livestream 直播');
  assert.equal(
    topicEvidence(terms, { title: '普通直播工具', path: 'notes/x.md', summary: '' }, ['livestream']),
    5,
  );
  assert.equal(
    topicEvidence(terms, { title: 'livestream 直播工具', path: 'notes/live.md', summary: '' }, []),
    4,
  );
  assert.equal(
    topicEvidence(terms, { title: '无关卡片', path: 'notes/other.md', summary: 'other' }, ['other']),
    0,
  );
  assert.equal(seedRatingFromEvidence(0), 0);
  const twoVotes = seedRatingFromEvidence(2);
  assert.ok(twoVotes > 31 && twoVotes < 32);
  assert.ok(seedRatingFromEvidence(6) > seedRatingFromEvidence(2));
});

test('seedDimensionTopic builds zero-centered positive ELO values and sets unmatched cards to center 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-topic-elo-'));
  const dbPath = join(dir, 'topic.db');
  const db = openCanvasDb(dbPath, { seed: false });
  try {
    db.setDimensions(DEFAULT_TOPIC_DIMENSIONS);
    db.createCard({
      title: '直播工具整理',
      path: 'notes/livestream-tools.md',
      summary: '直播 相关工具',
      tags: ['livestream'],
      values: { 'topic-livestream': 50 },
    });
    db.createCard({
      title: '无关笔记',
      path: 'notes/misc.md',
      summary: '别的内容',
      tags: ['misc'],
      values: { 'topic-livestream': -40 },
    });

    const seeded = db.seedDimensionTopic('topic-livestream');
    assert.equal(seeded.matched, 1);
    assert.equal(seeded.total, 2);
    const state = db.getState();
    const live = state.texts.find((text) => text.path === 'notes/livestream-tools.md');
    const misc = state.texts.find((text) => text.path === 'notes/misc.md');
    assert.ok(live && misc);
    assert.ok((live.values['topic-livestream'] ?? 0) > 0);
    assert.equal(misc.values['topic-livestream'], 0);
    assert.equal(state.dimensions.find((dim) => dim.id === 'topic-livestream')?.topic, 'livestream 直播');

    const dimensions = state.dimensions.map((dim) => ({ ...dim }));
    const renamed = dimensions.map((dim) =>
      dim.id === 'topic-geopolitics' ? { ...dim, topic: 'geopolitics 地缘政治' } : dim,
    );
    db.setDimensions(renamed);
    assert.equal(
      db.getState().dimensions.find((dim) => dim.id === 'topic-geopolitics')?.topic,
      'geopolitics 地缘政治',
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy-free sync auto-seeds new topic axes but preserves later manual ELO votes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-topic-sync-'));
  const dbPath = join(dir, 'sync.db');
  const db = openCanvasDb(dbPath, { seed: false });
  try {
    db.setDimensions(DEFAULT_TOPIC_DIMENSIONS);
    db.applySync(
      [
        {
          title: '论文与 UVM 验证',
          path: 'notes/paper-uvm.md',
          summary: 'paper about UVM verification',
          sourceHash: 'hash-paper',
          updatedAt: 1,
          values: {},
          tags: ['paper'],
        },
      ],
      { autoDimensions: [], archiveMissing: false },
    );
    const initial = db.getState().texts[0];
    const initialPaper = initial.values['topic-paper'] ?? 0;
    assert.ok(initialPaper > 0, 'new card should auto-seed from topic-paper');

    db.updateCard(initial.id, { values: { 'topic-paper': -25 } });
    db.applySync(
      [
        {
          title: '论文与 UVM 验证',
          path: 'notes/paper-uvm.md',
          summary: 'paper about UVM verification（更新）',
          sourceHash: 'hash-paper-2',
          updatedAt: 2,
          values: {},
          tags: ['paper'],
        },
        {
          title: '直播列表',
          path: 'notes/live.md',
          summary: 'livestream index',
          sourceHash: 'hash-live',
          updatedAt: 3,
          values: {},
          tags: ['livestream'],
        },
      ],
      { autoDimensions: [], archiveMissing: false },
    );
    const state = db.getState();
    const paper = state.texts.find((text) => text.path === 'notes/paper-uvm.md');
    const live = state.texts.find((text) => text.path === 'notes/live.md');
    assert.ok(paper && live);
    assert.equal(paper.values['topic-paper'], -25, 'manual oppose vote must survive later sync');
    assert.ok((live.values['topic-livestream'] ?? 0) > 0, 'new card auto-seeded by topic');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});