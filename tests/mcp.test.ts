import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCanvasDb } from '../server/db.ts';

type JsonRecord = Record<string, unknown>;

function parseToolPayload(response: JsonRecord): JsonRecord {
  const result = response.result as JsonRecord | undefined;
  const content = result?.content as Array<{ type?: string; text?: string }> | undefined;
  assert.ok(content && content[0]?.text, 'tool result should contain text content');
  return JSON.parse(content[0].text) as JsonRecord;
}

test('MCP stdio server lists anchors, searches and modifies cards, positions and anchors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tr-mcp-'));
  const dbPath = join(dir, 'mcp.db');
  const db = openCanvasDb(dbPath);
  try {
    const card = db.createCard({
      title: 'MCP 测试卡片',
      path: 'notes/mcp-test.md',
      summary: 'MCP 初始摘要',
      values: { 'dim-semantic': 0.5, 'dim-time': 0.5 },
    });
    assert.ok(card.id);
  } finally {
    db.close();
  }

  const child = spawn(process.execPath, ['--import', 'tsx', 'server/mcp.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, TEXT_RECALL_DB: dbPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buffer = '';
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: JsonRecord) => void; reject: (error: Error) => void }>();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (!line) continue;
      try {
        const message = JSON.parse(line) as JsonRecord;
        const id = typeof message.id === 'number' ? message.id : null;
        if (id !== null && pending.has(id)) {
          const waiter = pending.get(id)!;
          pending.delete(id);
          waiter.resolve(message);
        }
      } catch {
        // Ignore non-JSON lines.
      }
    }
  });
  child.stderr.resume();

  const request = (method: string, params: JsonRecord = {}): Promise<JsonRecord> =>
    new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    });
    assert.ok((init.result as JsonRecord)?.serverInfo);

    const tools = await request('tools/list');
    const names = ((tools.result as JsonRecord).tools as Array<{ name: string }>).map((tool) => tool.name);
    for (const expected of [
      'list_anchors',
      'recall_by_anchor',
      'recall_at',
      'search_cards',
      'get_related_cards',
      'get_card',
      'create_card',
      'update_card',
      'set_card_position',
      'delete_card',
      'upsert_anchor',
      'set_axis_topic',
      'seed_axis_from_topic',
      'rate_card_topic',
    ]) {
      assert.ok(names.includes(expected), `missing MCP tool ${expected}`);
    }

    const list = parseToolPayload(await request('tools/call', { name: 'list_anchors', arguments: {} }));
    assert.ok(Array.isArray(list.anchors));
    assert.ok(Array.isArray(list.dimensions));
    assert.equal((list.stats as JsonRecord).activeCards, 7);

    const searched = parseToolPayload(
      await request('tools/call', { name: 'search_cards', arguments: { query: 'mcp-test' } }),
    );
    const found = (searched.items as Array<JsonRecord>)[0];
    assert.equal(found.path, 'notes/mcp-test.md');

    const faceted = parseToolPayload(
      await request('tools/call', {
        name: 'search_cards',
        arguments: { query: 'mcp-test', kind: 'note', sort: 'links' },
      }),
    );
    assert.equal((faceted.items as Array<JsonRecord>).length, 1);

    const related = parseToolPayload(
      await request('tools/call', {
        name: 'get_related_cards',
        arguments: { path: 'notes/mcp-test.md', limit: 3 },
      }),
    );
    assert.equal(related.total, 0);
    assert.ok(Array.isArray(related.items));

    const moved = parseToolPayload(
      await request('tools/call', {
        name: 'set_card_position',
        arguments: {
          path: 'notes/mcp-test.md',
          dimX: 'dim-semantic',
          dimY: 'dim-time',
          a: 2.25,
          b: -1.5,
        },
      }),
    );
    const movedValues = ((moved.card as JsonRecord).values as Record<string, number>);
    assert.equal(movedValues['dim-semantic'], 2.25);
    assert.equal(movedValues['dim-time'], -1.5);

    const updated = parseToolPayload(
      await request('tools/call', {
        name: 'update_card',
        arguments: {
          path: 'notes/mcp-test.md',
          summary: 'MCP 更新摘要',
        },
      }),
    );
    assert.equal((updated.card as JsonRecord).summary, 'MCP 更新摘要');

    const axisTopic = parseToolPayload(
      await request('tools/call', {
        name: 'set_axis_topic',
        arguments: { dimension: 'dim-mood', topic: 'live 直播', name: '直播', reseed: true },
      }),
    );
    assert.equal((axisTopic.dimension as JsonRecord).topic, 'live 直播');
    assert.ok(axisTopic.seeded);

    const seededAgain = parseToolPayload(
      await request('tools/call', {
        name: 'seed_axis_from_topic',
        arguments: { dimension: '直播' },
      }),
    );
    assert.equal(seededAgain.topic, 'live 直播');
    assert.ok(typeof seededAgain.matched === 'number');

    const supportVote = parseToolPayload(
      await request('tools/call', {
        name: 'rate_card_topic',
        arguments: { path: 'notes/mcp-test.md', dimension: '直播', stance: 'support' },
      }),
    );
    assert.equal(supportVote.before, 0);
    assert.equal(supportVote.value, 16);

    const opposeVote = parseToolPayload(
      await request('tools/call', {
        name: 'rate_card_topic',
        arguments: { path: 'notes/mcp-test.md', dimension: '直播', stance: 'oppose', weight: 2 },
      }),
    );
    assert.ok((opposeVote.value as number) < 16);

    const neutralVote = parseToolPayload(
      await request('tools/call', {
        name: 'rate_card_topic',
        arguments: { path: 'notes/mcp-test.md', dimension: '直播', stance: 'neutral' },
      }),
    );
    assert.equal(neutralVote.value, 0);

    const anchor = parseToolPayload(
      await request('tools/call', {
        name: 'upsert_anchor',
        arguments: {
          name: 'MCP 测试锚点',
          a: 2.25,
          b: -1.5,
          dimX: 'dim-semantic',
          dimY: 'dim-time',
        },
      }),
    );
    assert.ok((anchor.anchor as JsonRecord).id);

    const recalled = parseToolPayload(
      await request('tools/call', {
        name: 'recall_by_anchor',
        arguments: { anchor: 'MCP 测试锚点', top_k: 3 },
      }),
    );
    const recalledItems = recalled.items as Array<JsonRecord>;
    assert.equal(recalledItems[0].path, 'notes/mcp-test.md');
    assert.ok((recalledItems[0].distance_rad as number) < 0.01);

    const deleted = parseToolPayload(
      await request('tools/call', { name: 'delete_card', arguments: { path: 'notes/mcp-test.md' } }),
    );
    assert.equal(deleted.deleted, true);

    const missing = await request('tools/call', {
      name: 'get_card',
      arguments: { path: 'notes/mcp-test.md' },
    });
    assert.equal((missing.result as JsonRecord).isError, true);

    // Verify recall_at default metric='value' separates +large vs -large extremes,
    // while explicit metric='sphere' preserves Riemann-sphere south-pole ordering.
    await request('tools/call', {
      name: 'create_card',
      arguments: {
        title: '正极值卡',
        path: 'notes/ext-pos.md',
        values: { 'dim-semantic': 190, 'dim-time': 0 },
      },
    });
    await request('tools/call', {
      name: 'create_card',
      arguments: {
        title: '负极值卡',
        path: 'notes/ext-neg.md',
        values: { 'dim-semantic': -200, 'dim-time': 0 },
      },
    });
    await request('tools/call', {
      name: 'create_card',
      arguments: {
        title: '同侧近邻卡',
        path: 'notes/ext-mid.md',
        values: { 'dim-semantic': 15, 'dim-time': 0 },
      },
    });

    const recallValue = parseToolPayload(
      await request('tools/call', {
        name: 'recall_at',
        arguments: { dimX: 'dim-semantic', dimY: 'dim-time', a: 210, b: 0, top_k: 5 },
      }),
    );
    assert.equal(recallValue.metric, 'value');
    const valPaths = (recallValue.items as Array<JsonRecord>).map((item) => item.path as string);
    assert.equal(valPaths[0], 'notes/ext-pos.md');
    assert.ok(valPaths.indexOf('notes/ext-mid.md') >= 0);
    assert.ok(
      valPaths.indexOf('notes/ext-neg.md') === -1 ||
        valPaths.indexOf('notes/ext-mid.md') < valPaths.indexOf('notes/ext-neg.md'),
    );

    const recallSphere = parseToolPayload(
      await request('tools/call', {
        name: 'recall_at',
        arguments: { dimX: 'dim-semantic', dimY: 'dim-time', a: 210, b: 0, top_k: 20, metric: 'sphere' },
      }),
    );
    assert.equal(recallSphere.metric, 'sphere');
    const sphPaths = (recallSphere.items as Array<JsonRecord>).map((item) => item.path as string);
    assert.equal(sphPaths[0], 'notes/ext-pos.md');
    const sphMid = sphPaths.indexOf('notes/ext-mid.md');
    const sphNeg = sphPaths.indexOf('notes/ext-neg.md');
    assert.ok(sphMid >= 0 && sphNeg >= 0 && sphMid < sphNeg);
  } finally {
    child.stdin.end();
    child.kill();
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(resolve, 1500);
    });
    rmSync(dir, { recursive: true, force: true });
  }
});