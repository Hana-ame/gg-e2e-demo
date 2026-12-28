import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addDimensionToState,
  applyCenteredElo,
  cameraLookingAt,
  clusterScreenPoints,
  buildVisualEncoding,
  cardSizeMultiplier,
  computeAnchorRecall,
  valueSpaceDistance,
  createDefaultState,
  createInitialCamera,
  dimensionColorAt,
  ensureDistinctPair,
  formatValue,
  inversePair,
  normalizeState,
  pairToSphere,
  projectPair,
  projectText,
  rotateCameraByDrag,
  rotateCameraByScreenRotation,
  roundValue,
  sphereToPair,
  zoomCameraAtScreen,
  type ViewportMetrics,
} from '../src/model.ts';

const TEST_METRICS: ViewportMetrics = {
  width: 1200,
  height: 800,
  cx: 450,
  cy: 400,
  baseScale: 300,
};

test('zero pair maps to south/center pole and is centered in the default view', () => {
  const sphere = pairToSphere(0, 0);
  assert.deepEqual(sphere, { x: 0, y: 0, z: -1 });

  const defaultCam = createInitialCamera();
  const centerView = projectPair(0, 0, defaultCam, TEST_METRICS);
  assert.equal(centerView.atInfinity, true);
  assert.equal(centerView.magnitude, 0);
  assert.equal(centerView.visible, true);
  assert.ok(Math.abs(centerView.x - TEST_METRICS.cx) < 1e-6);
  assert.ok(Math.abs(centerView.y - TEST_METRICS.cy) < 1e-6);

  const zeroCam = cameraLookingAt({ x: 0, y: 0, z: -1 }, 1);
  const atZeroView = projectPair(0, 0, zeroCam, TEST_METRICS);
  assert.equal(atZeroView.visible, true);
  assert.ok(Math.abs(atZeroView.x - TEST_METRICS.cx) < 1e-6);
  assert.ok(Math.abs(atZeroView.y - TEST_METRICS.cy) < 1e-6);
});

test('positive and negative large values approach the infinity pole and clip at the default view', () => {
  const defaultCam = createInitialCamera();
  const samples: [number, number][] = [
    [1_000_000, -1_000_000],
    [-1_000_000, 1_000_000],
    [50_000, 20_000],
  ];
  for (const [a, b] of samples) {
    const proj = projectPair(a, b, defaultCam, TEST_METRICS);
    assert.equal(proj.atInfinity, false);
    assert.ok(proj.sphere.z > 0.99);
    assert.equal(proj.visible, false);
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

  // The zero/center point at the South pole should move right (+dx) and down (+dy) by ~24, ~12 px.
  const originMoved = projectPair(0, 0, dragged, TEST_METRICS);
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

test('zoomCameraAtScreen keeps the world point under the cursor in place', () => {
  const cam = createInitialCamera();
  const cursor = { x: TEST_METRICS.cx + 110, y: TEST_METRICS.cy - 65 };
  const world = inversePair(cursor.x, cursor.y, cam, TEST_METRICS);
  const zoomed = zoomCameraAtScreen(cam, 2.5, cursor.x, cursor.y, TEST_METRICS);

  assert.equal(zoomed.zoom, 2.5);
  const projected = projectPair(world.a, world.b, zoomed, TEST_METRICS);
  assert.ok(projected.visible);
  assert.ok(Math.abs(projected.x - cursor.x) < 2, `x drift: ${projected.x - cursor.x}`);
  assert.ok(Math.abs(projected.y - cursor.y) < 2, `y drift: ${projected.y - cursor.y}`);
});

test('dragging directly onto visible zero/center pole recovers exactly zero', () => {
  const zeroCam = createInitialCamera();
  assert.deepEqual(inversePair(TEST_METRICS.cx, TEST_METRICS.cy, zeroCam, TEST_METRICS), {
    a: 0,
    b: 0,
  });
  assert.deepEqual(sphereToPair({ x: 0, y: 0, z: -1 }), { a: 0, b: 0 });
});

test('projectText places zero pair at center and positive values toward positive axes', () => {
  const state = createDefaultState();
  const cam = createInitialCamera();

  const zeroText = state.texts.find((text) => text.id === 'text-infinity');
  assert.ok(zeroText);
  const zeroPoint = projectText(zeroText, state.view.dimX, state.view.dimY, cam, TEST_METRICS);
  assert.equal(zeroPoint.atInfinity, true);
  assert.equal(zeroPoint.sphere.z, -1);
  assert.equal(zeroPoint.visible, true);
  assert.ok(Math.hypot(zeroPoint.x - TEST_METRICS.cx, zeroPoint.y - TEST_METRICS.cy) < 1e-6);

  const vector = state.texts.find((text) => text.id === 'text-vector');
  assert.ok(vector);
  const vectorPoint = projectText(vector, state.view.dimX, state.view.dimY, cam, TEST_METRICS);
  assert.equal(vectorPoint.visible, true);
  assert.ok(vectorPoint.x > TEST_METRICS.cx);
  assert.ok(vectorPoint.y < TEST_METRICS.cy);
});

test('anchor recall is sorted by spherical great-circle distance', () => {
  const state = createDefaultState();
  const rows = computeAnchorRecall(state, state.agents[0]);

  assert.equal(rows[0].text.id, 'text-vector');
  assert.equal(rows[rows.length - 1].text.id, 'text-collapse');
  const zeroRow = rows.find((row) => row.text.id === 'text-infinity');
  assert.ok(zeroRow?.atInfinity);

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
      { id: 'a', name: 'A', color: '#fff', owner: 'auto' },
      { id: 'b', name: 'B', color: '#000' },
    ],
    texts: [
      {
        id: 't1',
        title: 'T',
        path: ' notes/card.md ',
        summary: '短说明',
        sourceHash: 'abc123',
        values: { a: 3 },
      },
    ],
    agents: [{ id: 'g1', name: 'S', a: 1.5, b: -2.25, dimX: 'a', dimY: 'a' }],
    view: { dimX: 'missing', dimY: 'a' },
  });

  assert.equal(normalized.dimensions.length, 2);
  assert.equal(normalized.dimensions[0].owner, 'auto');
  assert.equal(normalized.dimensions[1].owner, 'manual');
  assert.equal(normalized.texts[0].values.a, 3);
  assert.equal(normalized.texts[0].values.b, 0);
  assert.equal(normalized.texts[0].path, 'notes/card.md');
  assert.equal(normalized.texts[0].summary, '短说明');
  assert.equal(normalized.texts[0].sourceHash, 'abc123');
  assert.equal(normalized.texts[0].updatedAt, normalized.texts[0].createdAt);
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
});

test('cards stay lightweight: summary is clamped to 120 chars and path is required by default state', () => {
  const longSummary = '字'.repeat(180);
  const normalized = normalizeState({
    dimensions: [
      { id: 'a', name: 'A', color: '#fff' },
      { id: 'b', name: 'B', color: '#000' },
    ],
    texts: [{ id: 't1', title: 'T', summary: longSummary, values: { a: 1, b: 2 } }],
    agents: [],
    view: { dimX: 'a', dimY: 'b' },
  });
  assert.equal(normalized.texts[0].summary.length, 120);
  assert.equal(normalized.texts[0].path, '');
  assert.equal('body' in normalized.texts[0], false);
  for (const text of createDefaultState().texts) {
    assert.ok(text.path.endsWith('.md'));
    assert.ok(text.summary.length <= 120);
  }
});

test('screen rotation rolls the map clockwise or counterclockwise around center', () => {
  const camera = createInitialCamera();
  const right = projectPair(2, 0, camera, TEST_METRICS);
  assert.ok(right.x > TEST_METRICS.cx);

  const clockwise = projectPair(
    2,
    0,
    rotateCameraByScreenRotation(camera, Math.PI / 2),
    TEST_METRICS,
  );
  assert.ok(clockwise.y > TEST_METRICS.cy);
  assert.ok(Math.abs(clockwise.x - TEST_METRICS.cx) < 1e-6);

  const counterClockwise = projectPair(
    2,
    0,
    rotateCameraByScreenRotation(camera, -Math.PI / 2),
    TEST_METRICS,
  );
  assert.ok(counterClockwise.y < TEST_METRICS.cy);
  assert.ok(Math.abs(counterClockwise.x - TEST_METRICS.cx) < 1e-6);

  const fullTurn = projectPair(
    2,
    0,
    rotateCameraByScreenRotation(camera, Math.PI * 2),
    TEST_METRICS,
  );
  assert.ok(Math.hypot(fullTurn.x - right.x, fullTurn.y - right.y) < 1e-6);
});

test('thousands of (0,0)/∞ texts collapse into one screen cluster', () => {
  const points = Array.from({ length: 5000 }, (_, index) => ({
    id: `t-${index}`,
    x: 450,
    y: 400,
  }));
  const clusters = clusterScreenPoints(points, 12);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].ids.length, 5000);
  assert.equal(clusters[0].x, 450);
  assert.equal(clusters[0].y, 400);
});

test('cluster radius keeps separated points apart and groups nearby points', () => {
  const points = [
    { id: 'a', x: 100, y: 100 },
    { id: 'b', x: 120, y: 100 },
    { id: 'c', x: 400, y: 400 },
  ];
  assert.equal(clusterScreenPoints(points, 10).length, 3);
  const grouped = clusterScreenPoints(points, 24);
  assert.equal(grouped.length, 2);
  assert.deepEqual(grouped[0].ids, ['a', 'b']);
  assert.deepEqual(grouped[1].ids, ['c']);
});

test('axes are unlimited: new dimensions backfill 0 on every text and colors extend', () => {
  let state = createDefaultState();
  const originalTextCount = state.texts.length;
  for (let index = 0; index < 36; index += 1) {
    state = addDimensionToState(state, {
      id: `extra-${index}`,
      name: `额外 ${index}`,
      color: dimensionColorAt(state.dimensions.length),
    });
  }
  assert.equal(state.dimensions.length, 41);
  for (const text of state.texts) {
    assert.equal(text.values['extra-0'], 0);
    assert.equal(text.values['extra-35'], 0);
  }
  assert.equal(state.texts.length, originalTextCount);
  assert.notEqual(dimensionColorAt(0), dimensionColorAt(30));
  assert.notEqual(dimensionColorAt(30), dimensionColorAt(31));

  const duplicate = addDimensionToState(state, {
    id: 'extra-0',
    name: '重复',
    color: '#fff',
  });
  assert.equal(duplicate, state);
});
test('valueSpaceDistance and value-mode anchor recall separate opposite ±large extremes', () => {
  const state = createDefaultState();
  state.texts = [
    {
      id: 'pos-extreme',
      title: '正极值文档',
      path: 'notes/pos.md',
      summary: '',
      sourceHash: '',
      createdAt: 1,
      updatedAt: 1,
      values: { 'dim-semantic': 180, 'dim-time': 0 },
    },
    {
      id: 'neg-extreme',
      title: '负极值文档',
      path: 'notes/neg.md',
      summary: '',
      sourceHash: '',
      createdAt: 2,
      updatedAt: 2,
      values: { 'dim-semantic': -200, 'dim-time': 0 },
    },
    {
      id: 'pos-mid',
      title: '同侧中等文档',
      path: 'notes/mid.md',
      summary: '',
      sourceHash: '',
      createdAt: 3,
      updatedAt: 3,
      values: { 'dim-semantic': 10, 'dim-time': 0 },
    },
  ];
  const anchor = {
    id: 'a1',
    name: '正极值锚点',
    a: 200,
    b: 0,
    dimX: 'dim-semantic',
    dimY: 'dim-time',
  };

  assert.ok(valueSpaceDistance(200, 0, -200, 0) > 1.9);
  assert.ok(valueSpaceDistance(200, 0, 180, 0) < 0.01);

  const byValue = computeAnchorRecall(state, anchor, 'value');
  assert.deepEqual(
    byValue.map((r) => r.text.id),
    ['pos-extreme', 'pos-mid', 'neg-extreme'],
  );

  const bySphere = computeAnchorRecall(state, anchor, 'sphere');
  assert.equal(bySphere[0].text.id, 'pos-extreme');
  assert.equal(bySphere[1].text.id, 'pos-mid');
  assert.equal(bySphere[2].text.id, 'neg-extreme');
});

test('buildVisualEncoding groups indexes, subdirectories or primaryTag and scales size by inLinks', () => {
  const flatTexts = [
    { id: '1', title: 'Idx', path: 'indexes/top.md', summary: '', sourceHash: '', createdAt: 1, updatedAt: 1, values: {}, inLinks: 20 },
    { id: '2', title: 'N1', path: 'notes/a.md', summary: '', sourceHash: '', createdAt: 1, updatedAt: 1, values: {}, inLinks: 0, primaryTag: 'uvm' },
    { id: '3', title: 'N2', path: 'notes/b.md', summary: '', sourceHash: '', createdAt: 1, updatedAt: 1, values: {}, inLinks: 8, primaryTag: 'uvm' },
    { id: '4', title: 'N3', path: 'notes/c.md', summary: '', sourceHash: '', createdAt: 1, updatedAt: 1, values: {}, inLinks: 2, primaryTag: 'linux' },
  ];
  const encTag = buildVisualEncoding(flatTexts);
  assert.equal(encTag.mode, 'tag');
  assert.equal(encTag.categories[0].kind, 'index');
  assert.equal(encTag.colorIdx[1], encTag.colorIdx[2]);
  assert.notEqual(encTag.colorIdx[1], encTag.colorIdx[3]);
  assert.ok(encTag.sizeMul[2] > encTag.sizeMul[1]);
  assert.ok(cardSizeMultiplier(50) > cardSizeMultiplier(5) && cardSizeMultiplier(50) <= 2.5);

  const nestedTexts = [
    { id: '1', title: 'A', path: 'notes/hw/a.md', summary: '', sourceHash: '', createdAt: 1, updatedAt: 1, values: {} },
    { id: '2', title: 'B', path: 'notes/sw/b.md', summary: '', sourceHash: '', createdAt: 1, updatedAt: 1, values: {} },
  ];
  const encDir = buildVisualEncoding(nestedTexts);
  assert.equal(encDir.mode, 'dir');
  assert.notEqual(encDir.colorIdx[0], encDir.colorIdx[1]);
});

test('centered topic ELO: support is positive, oppose negative, neutral resets to zero', () => {
  const support = applyCenteredElo(0, 'support');
  assert.equal(support, 16);
  const oppose = applyCenteredElo(0, 'oppose');
  assert.equal(oppose, -16);
  assert.equal(applyCenteredElo(123.45, 'neutral'), 0);

  const secondSupport = applyCenteredElo(support, 'support');
  assert.ok(secondSupport > support);
  assert.ok(secondSupport - support < 16);

  const strongerOppose = applyCenteredElo(100, 'oppose');
  assert.ok(strongerOppose < 100);
  assert.ok(strongerOppose > 0);

  const weighted = applyCenteredElo(0, 'support', 3);
  assert.ok(weighted > secondSupport);
  assert.ok(weighted <= 48);
});
