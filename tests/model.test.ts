import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAnchorRecall,
  createDefaultState,
  ensureDistinctPair,
  formatValue,
  inversePair,
  loadState,
  normalizeState,
  projectPair,
  projectText,
  MAP_RADIUS,
  roundValue,
} from '../src/model.ts';

test('zero pair lands on the designated infinity point on the map rim', () => {
  const projection = projectPair(0, 0, MAP_RADIUS);
  assert.equal(projection.atInfinity, true);
  assert.equal(projection.magnitude, 0);
  assert.equal(projection.dx, 0);
  assert.ok(Math.abs(projection.dy + MAP_RADIUS) < 1e-9);
});

test('positive and negative large values both collapse near the map origin', () => {
  const radius = 100;
  const points = [
    projectPair(1_000_000, -1_000_000, radius),
    projectPair(-1_000_000, 1_000_000, radius),
    projectPair(50_000, 20_000, radius),
  ];
  for (const point of points) {
    assert.equal(point.atInfinity, false);
    assert.ok(Math.hypot(point.dx, point.dy) < 1);
    assert.ok(point.rho < 0.01);
  }
});

test('direction is preserved and sign flips go to the opposite side', () => {
  const radius = 120;
  const right = projectPair(5, 0, radius);
  const left = projectPair(-5, 0, radius);
  const up = projectPair(0, 5, radius);
  const down = projectPair(0, -5, radius);

  assert.ok(right.dx > 0 && Math.abs(right.dy) < 1e-9);
  assert.ok(left.dx < 0 && Math.abs(left.dy) < 1e-9);
  assert.ok(up.dy < 0 && Math.abs(up.dx) < 1e-9);
  assert.ok(down.dy > 0 && Math.abs(down.dx) < 1e-9);
  assert.ok(Math.abs(right.dx + left.dx) < 1e-9);
  assert.ok(Math.abs(up.dy + down.dy) < 1e-9);
});

test('inverse mapping round-trips moderate pairs', () => {
  const pairs = [
    [5, -2.5],
    [-6.4, 2],
    [0.6, 0.8],
    [12, 3],
  ];
  for (const [a, b] of pairs) {
    const point = projectPair(a, b, MAP_RADIUS);
    const recovered = inversePair(point.dx, point.dy, MAP_RADIUS);
    assert.ok(Math.abs(recovered.a - a) < 0.02, `a mismatch for ${a}, ${b}: ${recovered.a}`);
    assert.ok(Math.abs(recovered.b - b) < 0.02, `b mismatch for ${a}, ${b}: ${recovered.b}`);
  }
});

test('dragging to the infinity rim returns exactly zero', () => {
  const radius = 100;
  assert.deepEqual(inversePair(0, -radius, radius), { a: 0, b: 0 });
  assert.deepEqual(inversePair(0, -radius * 0.99, radius), { a: 0, b: 0 });
});

test('projectText places all texts on the shared 2D map from the mapped pair', () => {
  const state = createDefaultState();
  const infinityText = state.texts.find((text) => text.id === 'text-infinity');
  assert.ok(infinityText);
  const point = projectText(infinityText, state.view.dimX, state.view.dimY);
  assert.equal(point.atInfinity, true);
  assert.equal(point.dx, 0);
  assert.ok(Math.abs(point.dy + MAP_RADIUS) < 1e-9);

  const collapse = state.texts.find((text) => text.id === 'text-collapse');
  assert.ok(collapse);
  const collapsePoint = projectText(collapse, state.view.dimX, state.view.dimY);
  assert.ok(Math.hypot(collapsePoint.dx, collapsePoint.dy) < 5);
});

test('anchor recall is sorted by map distance to the agent anchor', () => {
  const state = createDefaultState();
  const rows = computeAnchorRecall(state, state.agents[0]);

  assert.equal(rows[0].text.id, 'text-vector');
  assert.equal(rows[rows.length - 1].text.id, 'text-infinity');
  assert.equal(rows[rows.length - 1].point.atInfinity, true);

  for (let i = 1; i < rows.length; i += 1) {
    assert.ok(rows[i - 1].distance <= rows[i].distance);
  }
});

test('default map contains only text nodes and gives every text every dimension', () => {
  const state = createDefaultState();
  const dimIds = state.dimensions.map((dim) => dim.id).sort();
  assert.ok(state.dimensions.length >= 4);
  assert.equal(state.texts.length, 6);
  assert.equal(state.agents.length, 2);

  for (const text of state.texts) {
    assert.deepEqual(Object.keys(text.values).sort(), dimIds);
    for (const dimId of dimIds) {
      assert.equal(Number.isFinite(text.values[dimId]), true);
    }
    assert.equal('x' in text, false);
    assert.equal('y' in text, false);
  }

  for (const agent of state.agents) {
    assert.notEqual(agent.dimX, agent.dimY);
    assert.ok(dimIds.includes(agent.dimX));
    assert.ok(dimIds.includes(agent.dimY));
    assert.equal(Number.isFinite(agent.x), true);
    assert.equal(Number.isFinite(agent.y), true);
    assert.equal(state.texts.some((text) => text.id === agent.id), false);
  }

  const { view } = state;
  assert.notEqual(view.dimX, view.dimY);
  assert.ok(dimIds.includes(view.dimX));
  assert.ok(dimIds.includes(view.dimY));
});

test('normalization fills missing dimension values with zero and repairs dimensions/view', () => {
  const normalized = normalizeState({
    dimensions: [
      { id: 'a', name: 'A', color: '#fff' },
      { id: 'b', name: 'B', color: '#000' },
    ],
    texts: [{ id: 't1', title: 'T', body: 'B', values: { a: 3 } }],
    agents: [{ id: 'g1', name: 'S', x: 12, y: -34, dimX: 'a', dimY: 'a' }],
    view: { dimX: 'missing', dimY: 'a' },
  });

  assert.equal(normalized.dimensions.length, 2);
  assert.equal(normalized.texts[0].values.a, 3);
  assert.equal(normalized.texts[0].values.b, 0);
  assert.notEqual(normalized.agents[0].dimX, normalized.agents[0].dimY);
  assert.equal(normalized.agents[0].x, 12);
  assert.equal(normalized.agents[0].y, -34);
  assert.notEqual(normalized.view.dimX, normalized.view.dimY);
  assert.ok(['a', 'b'].includes(normalized.view.dimX));
  assert.ok(['a', 'b'].includes(normalized.view.dimY));
});

test('pair helper keeps chosen dimensions distinct', () => {
  const dims = createDefaultState().dimensions;
  const swapped = ensureDistinctPair(dims, dims[1].id, dims[1].id);
  assert.equal(swapped.dimX, dims[1].id);
  assert.notEqual(swapped.dimY, swapped.dimX);
});

test('value formatting stays short and readable', () => {
  assert.equal(formatValue(0), '0');
  assert.equal(formatValue(-0.0001), '0');
  assert.equal(formatValue(8.5), '8.5');
  assert.equal(roundValue(-0.0001), 0);
  assert.equal(typeof loadState, 'function');
});