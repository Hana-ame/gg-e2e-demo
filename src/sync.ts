import type { AgentAnchor, CanvasState, Dimension, TextItem, ViewDims } from './model';

export type CanvasDiff = {
  dimensionsChanged: boolean;
  viewChanged: boolean;
  anchorsChanged: boolean;
  anchors: AgentAnchor[];
  view: ViewDims;
  createdCards: TextItem[];
  updatedCards: TextItem[];
  deletedCardIds: string[];
};

function dimensionsEqual(left: Dimension[], right: Dimension[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.color !== b.color ||
      (a.owner ?? 'manual') !== (b.owner ?? 'manual') ||
      (a.topic ?? '') !== (b.topic ?? '')
    ) {
      return false;
    }
  }
  return true;
}

function anchorsEqual(left: AgentAnchor[], right: AgentAnchor[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.a !== b.a ||
      a.b !== b.b ||
      a.dimX !== b.dimX ||
      a.dimY !== b.dimY
    ) {
      return false;
    }
  }
  return true;
}

function finiteValue(value: number | undefined): number {
  return Number.isFinite(value) ? (value as number) : 0;
}

function valuesChanged(
  left: TextItem,
  right: TextItem,
  activeDimensions: Dimension[],
): boolean {
  for (const dim of activeDimensions) {
    if (finiteValue(left.values[dim.id]) !== finiteValue(right.values[dim.id])) {
      return true;
    }
  }
  return false;
}

export function diffCanvasState(prev: CanvasState, next: CanvasState): CanvasDiff {
  const dimensionsChanged = !dimensionsEqual(prev.dimensions, next.dimensions);
  const viewChanged = prev.view.dimX !== next.view.dimX || prev.view.dimY !== next.view.dimY;
  const anchorsChanged = !anchorsEqual(prev.agents, next.agents);

  const createdCards: TextItem[] = [];
  const updatedCards: TextItem[] = [];
  const deletedCardIds: string[] = [];

  if (prev.texts !== next.texts) {
    const prevById = new Map<string, TextItem>();
    for (const text of prev.texts) prevById.set(text.id, text);
    const nextIds = new Set<string>();

    for (const text of next.texts) {
      nextIds.add(text.id);
      const previous = prevById.get(text.id);
      if (!previous) {
        createdCards.push(text);
        continue;
      }
      if (previous === text) continue;
      const metadataChanged =
        previous.title !== text.title ||
        previous.path !== text.path ||
        previous.summary !== text.summary ||
        previous.sourceHash !== text.sourceHash ||
        previous.createdAt !== text.createdAt ||
        previous.updatedAt !== text.updatedAt;
      if (metadataChanged || valuesChanged(previous, text, next.dimensions)) {
        updatedCards.push(text);
      }
    }

    for (const id of prevById.keys()) {
      if (!nextIds.has(id)) deletedCardIds.push(id);
    }
  }

  return {
    dimensionsChanged,
    viewChanged,
    anchorsChanged,
    anchors: next.agents,
    view: next.view,
    createdCards,
    updatedCards,
    deletedCardIds,
  };
}

export function hasCanvasDiff(diff: CanvasDiff): boolean {
  return (
    diff.dimensionsChanged ||
    diff.viewChanged ||
    diff.anchorsChanged ||
    diff.createdCards.length > 0 ||
    diff.updatedCards.length > 0 ||
    diff.deletedCardIds.length > 0
  );
}