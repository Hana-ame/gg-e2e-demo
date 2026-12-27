import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cameraLookingAt,
  computeAnchorRecall,
  createDefaultState,
  createInitialCamera,
  ensureDistinctPair,
  formatValue,
  inversePair,
  loadState,
  normalizeState,
  pairToSphere,
  projectPair,
  projectText,
  rotateCameraByDrag,
  roundValue,
  sphereToPair,
  type ViewportMetrics,
} from '../src/model.ts';

const TEST_METRICS: ViewportMetrics = {
  width: 1200,
  height: 800,
  cx: 450,
  cy: 400,
  baseScale: 300,
};

test('zero pair maps to north pole (∞) and becomes centered when rotating to ∞', () => {
  const sphere = pairToSphere(0, 0);
  assert.deepEqual(sphere, { x: 0, y: 0, z: 1 });

  const defaultCam = createInitialCamera();
  const atOriginView = projectPair(0, 0, defaultCam, TEST_METRICS);
  assert.equal(atOriginView.atInfinity, true);
  assert.equal(atOriginView.magnitude, 0);
  assert.equal(atOriginView.visible, false);

  const infCam = cameraLookingAt({ x: 0, y: 0, z: 1 }, 1);
  const atInfView = projectPair(0, 0, infCam, TEST_METRICS);
  assert.equal(atInfView.visible, true);
  assert.ok(Math.abs(atInfView.x - TEST_METRICS.cx) < 1e-6);
  assert.ok(Math.abs(atInfView.y - TEST_METRICS.cy) < 1e-6);
});

test('positive and negative large values both collapse near the south pole (screen center)', () => {
  const defaultCam = createInitialCamera();
  const samples: [number, number][] = [
    [1_000_000, -1_000_000],
    [-1_000_000, 1_000_000],
    [50_000, 20_000],
  ];
  for (const [a, b] of samples) {
    const proj = projectPair(a, b, defaultCam, TEST_METRICS);
    assert.equal(proj.atInfinity, false);
    assert.equal(proj.visible, true);
    assert.ok(proj.sphere.z < -0.999);
    assert.ok(Math.hypot(proj.x - TEST_METRICS.cx, proj.y - TEST_METRICS.cy) < 1);
  }
});

test('azimuth atan2(b, a) and sign flips are preserved in stereographic projection', () => {
  const defaultCam = createInitialCamera();
  const right = projectPair(2, 0, defaultCam, TEST_METRICS);
  const left = projectPair(-2, 0, defaultCam, TEST_METRICS);
  const up = projectPair(0, 2, defaultCam, TEST_METRICS);
  const down = projectPair(0, -2, defaultCam, TEST_METRICS);

  assert.ok(right.x > TEST_METRICS.cx && Math.abs(right.y - TEST_METRICS.cy) < 1e-9);
  assert.ok(left.x < TEST_METRICS.cx && Math.abs(left.y - TEST_METRICS.cy) < 1e-9);
  assert.ok(up.y < TEST_METRICS.cy && Math.abs(up.x - TEST_METRICS.cx) < 1e-9);
  assert.ok(down.y > TEST_METRICS.cy && Math.abs(down.x - TEST_METRICS.cx) < 1e-9);

  assert.ok(Math.abs((right.x - TEST_METRICS.cx) + (left.x - TEST_METRICS.cx)) < 1e-9);
  assert.ok(Math.abs((up.y - TEST_METRICS.cy) + (down.y - TEST_METRICS.cy)) < 1e-9);
});

test('quaternion drag rotates the sphere and tracks cursor 1:1 near center', () => {
  const startCam = createInitialCamera();
  const dragged = rotateCameraByDrag(startCam, 24, 12, TEST_METRICS.baseScale);

  const qNorm = Math.hypot(dragged.q.w, dragged.q.x, dragged.q.y, dragged.q.z);
  assert.ok(Math.abs(qNorm - 1) < 1e-9);

  // A point near the South pole should move right (+dx) and down (+dy) by ~24, ~12 px.
  const originMoved = projectPair(1e5, 0, dragged, TEST_METRICS);
  assert.ok(Math.abs((originMoved.x - TEST_METRICS.cx) - 24) < 1.5);
  assert.ok(Math.abs((originMoved.y - TEST_METRICS.cy) - 12) < 1.5);
});

test('forward and inverse projection round-trip under default and rotated cameras', () => {
  const cameras = [
    createInitialCamera(),
    rotateCameraByDrag(createInitialCamera(), 140, -90, TEST_METRICS.baseScale),
    { ...rotateCameraByDrag(createInitialCamera(), -210, 160, TEST_METRICS.baseScale), zoom: 1.8 },
  ];
  const pairs: [number, number][] = [
    [3.2, 1.4],
    [-2.8, 1.2],
    [-0.8, 1.3],
    [0.55, -0.65],
    [12, -7.5],
  ];

  for (const cam of cameras) {
    for (const [a, b] of pairs) {
      const proj = projectPair(a, b, cam, TEST_METRICS);
      if (!proj.visible) continue;
      const recovered = inversePair(proj.x, proj.y, cam, TEST_METRICS);
      assert.ok(Math.abs(recovered.a - a) < 0.01, `a mismatch for (${a}, ${b}): got ${recovered.a}`);
      assert.ok(Math.abs(recovered.b - b) < 0.01, `b mismatch for (${a}, ${b}): got ${recovered.b}`);
    }
  }
});

test('dragging directly onto visible ∞ pole recovers exactly zero', () => {
  const infCam = cameraLookingAt({ x: 0, y: 0, z: 1 }, 1);
  assert.deepEqual(inversePair(TEST_METRICS.cx, TEST_METRICS.cy, infCam, TEST_METRICS), {
    a: 0,
    b: 0,
  });
  assert.deepEqual(sphereToPair({ x: 0, y: 0, z: 1 }), { a: 0, b: 0 });
});

test('projectText places large values near origin and zero pair at north pole', () => {
  const state = createDefaultState();
  const cam = createInitialCamera();

  const infinityText = state.texts.find((text) => text.id === 'text-infinity');
  assert.ok(infinityText);
  const infPoint = projectText(infinityText, state.view.dimX, state.view.dimY, cam, TEST_METRICS);
  assert.equal(infPoint.atInfinity, true);
  assert.equal(infPoint.sphere.z, 1);

  const collapse = state.texts.find((text) => text.id === 'text-collapse');
  assert.ok(collapse);
  const collapsePoint = projectText(collapse, state.view.dimX, state.view.dimY, cam, TEST_METRICS);
  assert.equal(collapsePoint.visible, true);
  assert.ok(Math.hypot(collapsePoint.x - TEST_METRICS.cx, collapsePoint.y - TEST_METRICS.cy) < 5);
});

test('anchor recall is sorted by spherical great-circle distance', () => {
  const state = createDefaultState();
  const rows = computeAnchorRecall(state, state.agents[0]);

  assert.equal(rows[0].text.id, 'text-vector');
  assert.equal(rows[rows.length - 1].text.id, 'text-infinity');
  assert.equal(rows[rows.length - 1].atInfinity, true);

  for (let i = 1; i < rows.length; i += 1) {
    assert.ok(rows[i - 1].distance <= rows[i].distance + 1e-12);
  }
});

test('default state contains only text nodes and gives every text every dimension', () => {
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
    assert.equal(Number.isFinite(agent.a), true);
    assert.equal(Number.isFinite(agent.b), true);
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
    agents: [{ id: 'g1', name: 'S', a: 1.5, b: -2.25, dimX: 'a', dimY: 'a' }],
    view: { dimX: 'missing', dimY: 'a' },
  });

  assert.equal(normalized.dimensions.length, 2);
  assert.equal(normalized.texts[0].values.a, 3);
  assert.equal(normalized.texts[0].values.b, 0);
  assert.notEqual(normalized.agents[0].dimX, normalized.agents[0].dimY);
  assert.equal(normalized.agents[0].a, 1.5);
  assert.equal(normalized.agents[0].b, -2.25);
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