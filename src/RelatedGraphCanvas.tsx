import { useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteCard } from './api';
import {
  buildVisualEncoding,
  cardSizeMultiplier,
  type TextItem,
  type ViewportMetrics,
} from './model';

export type RelatedGraphCanvasProps = {
  centerText: TextItem;
  relatedCards: RemoteCard[];
  allTextsById: Map<string, TextItem>;
  metrics: ViewportMetrics;
  loading?: boolean;
  onSelectText: (id: string) => void;
};

type EdgeRelation = 'mutual' | 'out' | 'in' | 'indirect';

type GraphNode = {
  id: string;
  title: string;
  path: string;
  isCenter: boolean;
  relation: EdgeRelation;
  reasonText: string;
  score: number;
  inLinks: number;
  color: string;
  radius: number;
  x: number;
  y: number;
};

function classifyRelation(reasons: string[]): EdgeRelation {
  const hasOut = reasons.includes('links_to');
  const hasIn = reasons.includes('linked_by');
  if (hasOut && hasIn) return 'mutual';
  if (hasOut) return 'out';
  if (hasIn) return 'in';
  return 'indirect';
}

function summarizeReasons(reasons: string[]): string {
  const parts: string[] = [];
  if (reasons.includes('links_to') && reasons.includes('linked_by')) parts.push('双向链接');
  else if (reasons.includes('links_to')) parts.push('出链');
  else if (reasons.includes('linked_by')) parts.push('反链');
  if (reasons.includes('second_hop') || reasons.includes('second_hop_backlink')) parts.push('二跳');
  const co = reasons.find((r) => r.startsWith('co_citation:'));
  if (co) parts.push(`共引×${co.split(':')[1]}`);
  const tag = reasons.find((r) => r.startsWith('shared_tags:'));
  if (tag) parts.push(`同标签×${tag.split(':')[1]}`);
  return parts.join(' · ') || '相关';
}

function truncateLabel(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function computeLocalLayout(
  centerText: TextItem,
  relatedCards: RemoteCard[],
  allTextsById: Map<string, TextItem>,
): GraphNode[] {
  const itemsForEncoding: TextItem[] = [centerText];
  for (const rel of relatedCards) {
    const existing = allTextsById.get(rel.id);
    itemsForEncoding.push(
      existing ?? {
        id: rel.id,
        title: rel.title,
        path: rel.path,
        summary: rel.summary,
        sourceHash: rel.sourceHash,
        createdAt: rel.createdAt,
        updatedAt: rel.updatedAt,
        values: rel.values,
        inLinks: rel.inLinks,
        outLinks: rel.outLinks,
        primaryTag: rel.primaryTag ?? rel.tags?.[0],
      },
    );
  }

  const encoding = buildVisualEncoding(itemsForEncoding);
  const colorForIdx = (i: number) => encoding.categories[encoding.colorIdx[i]]?.color ?? '#8f9da4';

  const centerNode: GraphNode = {
    id: centerText.id,
    title: centerText.title || '未命名卡片',
    path: centerText.path,
    isCenter: true,
    relation: 'mutual',
    reasonText: '当前焦点',
    score: 0,
    inLinks: centerText.inLinks ?? 0,
    color: colorForIdx(0),
    radius: 13,
    x: 0,
    y: 0,
  };

  const inner: GraphNode[] = [];
  const outer: GraphNode[] = [];

  for (let i = 0; i < relatedCards.length; i += 1) {
    const rel = relatedCards[i];
    const reasons = rel.reasons ?? [];
    const relation = classifyRelation(reasons);
    const inLinks = allTextsById.get(rel.id)?.inLinks ?? rel.inLinks ?? 0;
    const isIdx = rel.path.startsWith('indexes/');
    const radius = Math.min(12, 5.5 * cardSizeMultiplier(inLinks, isIdx));
    const node: GraphNode = {
      id: rel.id,
      title: rel.title || '未命名卡片',
      path: rel.path,
      isCenter: false,
      relation,
      reasonText: summarizeReasons(reasons),
      score: rel.relatedScore ?? 0,
      inLinks,
      color: colorForIdx(i + 1),
      radius,
      x: 0,
      y: 0,
    };
    if (relation === 'mutual' || relation === 'out' || relation === 'in') inner.push(node);
    else outer.push(node);
  }

  const innerR = inner.length <= 6 ? 140 : Math.min(245, 145 + (inner.length - 6) * 8);
  const outerR = inner.length === 0 ? 185 : Math.min(315, innerR + 110);

  inner.forEach((node, idx) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * idx) / Math.max(1, inner.length);
    node.x = Math.cos(angle) * innerR;
    node.y = Math.sin(angle) * innerR;
  });

  outer.forEach((node, idx) => {
    const offset = Math.PI / Math.max(2, outer.length);
    const angle = -Math.PI / 2 + offset + (2 * Math.PI * idx) / Math.max(1, outer.length);
    node.x = Math.cos(angle) * outerR;
    node.y = Math.sin(angle) * outerR;
  });

  const nodes = [centerNode, ...inner, ...outer];
  const targetRadii = nodes.map((n) =>
    n.isCenter ? 0 : n.relation === 'indirect' ? outerR : innerR,
  );

  // Deterministic lightweight force relaxation (repulsion + radial tether)
  const iterations = 64;
  for (let iter = 0; iter < iterations; iter += 1) {
    const fx = new Float64Array(nodes.length);
    const fy = new Float64Array(nodes.length);
    for (let i = 1; i < nodes.length; i += 1) {
      // Pairwise repulsion (including from center)
      for (let j = 0; j < nodes.length; j += 1) {
        if (i === j) continue;
        const dx = nodes[i].x - nodes[j].x;
        const dy = nodes[i].y - nodes[j].y;
        const distSq = dx * dx + dy * dy + 16;
        const dist = Math.sqrt(distSq);
        const minSep = j === 0 ? 72 : 56;
        const rep = dist < minSep ? 1400 / distSq : 360 / distSq;
        fx[i] += (dx / dist) * rep;
        fy[i] += (dy / dist) * rep;
      }
      // Radial spring toward target ring
      const r = Math.hypot(nodes[i].x, nodes[i].y) || 1;
      const dr = targetRadii[i] - r;
      fx[i] += (nodes[i].x / r) * dr * 0.085;
      fy[i] += (nodes[i].y / r) * dr * 0.085;
    }
    const step = 0.45 * (1 - iter / (iterations * 1.4));
    for (let i = 1; i < nodes.length; i += 1) {
      nodes[i].x += Math.max(-18, Math.min(18, fx[i] * step));
      nodes[i].y += Math.max(-18, Math.min(18, fy[i] * step));
    }
  }

  return nodes;
}

export function RelatedGraphCanvas({
  centerText,
  relatedCards,
  allTextsById,
  metrics,
  loading = false,
  onSelectText,
}: RelatedGraphCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const viewRef = useRef({ panX: 0, panY: 0, zoom: 1 });
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
  } | null>(null);
  const [, setRedrawTick] = useState(0);

  const nodes = useMemo(
    () => computeLocalLayout(centerText, relatedCards, allTextsById),
    [centerText, relatedCards, allTextsById],
  );

  // Reset pan/zoom when center card changes
  useEffect(() => {
    viewRef.current = { panX: 0, panY: 0, zoom: 1 };
    setHoverId(null);
    setRedrawTick((n) => n + 1);
  }, [centerText.id]);

  const toScreen = (wx: number, wy: number) => {
    const v = viewRef.current;
    return {
      x: metrics.cx + v.panX + wx * v.zoom,
      y: metrics.cy + v.panY + wy * v.zoom,
    };
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const bw = Math.max(1, Math.round(metrics.width * dpr));
    const bh = Math.max(1, Math.round(metrics.height * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0b0e0e';
    ctx.fillRect(0, 0, metrics.width, metrics.height);

    const v = viewRef.current;
    const centerPos = toScreen(0, 0);

    // Subtle concentric guide rings (1-hop vs 2-hop/tags)
    ctx.save();
    ctx.strokeStyle = 'rgba(196, 212, 204, 0.08)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 6]);
    for (const r of [155, 275]) {
      ctx.beginPath();
      ctx.arc(centerPos.x, centerPos.y, r * v.zoom, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();

    // Draw edges from center to each related node
    for (let i = 1; i < nodes.length; i += 1) {
      const node = nodes[i];
      const pos = toScreen(node.x, node.y);
      const isHovered = hoverId === node.id;

      ctx.save();
      if (node.relation === 'mutual') {
        ctx.strokeStyle = isHovered ? 'rgba(238, 246, 242, 0.9)' : 'rgba(216, 232, 224, 0.45)';
        ctx.lineWidth = isHovered ? 2.2 : 1.5;
      } else if (node.relation === 'out') {
        ctx.strokeStyle = isHovered ? 'rgba(127, 181, 163, 0.95)' : 'rgba(127, 181, 163, 0.42)';
        ctx.lineWidth = isHovered ? 2 : 1.3;
      } else if (node.relation === 'in') {
        ctx.strokeStyle = isHovered ? 'rgba(226, 201, 151, 0.95)' : 'rgba(226, 201, 151, 0.42)';
        ctx.lineWidth = isHovered ? 2 : 1.3;
      } else {
        ctx.strokeStyle = isHovered ? 'rgba(176, 192, 198, 0.8)' : 'rgba(160, 176, 182, 0.24)';
        ctx.lineWidth = isHovered ? 1.6 : 1;
        ctx.setLineDash([4, 4]);
      }

      ctx.beginPath();
      ctx.moveTo(centerPos.x, centerPos.y);
      ctx.lineTo(pos.x, pos.y);
      ctx.stroke();
      ctx.setLineDash([]);

      // Directional arrowhead for direct out/in edges
      if (node.relation === 'out' || node.relation === 'in') {
        const dx = pos.x - centerPos.x;
        const dy = pos.y - centerPos.y;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const tipDist = node.relation === 'out' ? len - node.radius * v.zoom - 6 : 13 * v.zoom + 8;
        const dir = node.relation === 'out' ? 1 : -1;
        const tipX = centerPos.x + ux * tipDist;
        const tipY = centerPos.y + uy * tipDist;
        const arrowLen = 7;
        const arrowW = 3.5;
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(tipX - ux * arrowLen * dir - uy * arrowW, tipY - uy * arrowLen * dir + ux * arrowW);
        ctx.lineTo(tipX - ux * arrowLen * dir + uy * arrowW, tipY - uy * arrowLen * dir - ux * arrowW);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    // Draw nodes first; labels are placed afterwards with collision avoidance so a
    // 24-neighbor graph stays readable instead of stacking titles on top of each other.
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const node = nodes[i];
      const pos = toScreen(node.x, node.y);
      const isHovered = hoverId === node.id;
      const r = Math.max(4.5, node.radius * Math.pow(v.zoom, 0.45));

      ctx.save();
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
      ctx.fillStyle = node.color;
      ctx.fill();
      ctx.lineWidth = node.isCenter ? 2.6 : isHovered ? 2.2 : 1.1;
      ctx.strokeStyle = node.isCenter
        ? '#eef6f2'
        : isHovered
          ? '#eef6f2'
          : 'rgba(11, 14, 14, 0.85)';
      ctx.stroke();
      ctx.restore();
    }

    // Place labels greedily: center first, then hovered, then direct (inner) nodes, then indirect.
    const visibleW = metrics.cx * 2;
    const placedLabels: Array<{ x: number; y: number; w: number; h: number }> = [];
    const labelH = 16;
    const labelOrder: number[] = [];
    const seenLabels = new Set<number>();
    const pushLabel = (idx: number) => {
      if (idx < 0 || idx >= nodes.length || seenLabels.has(idx)) return;
      seenLabels.add(idx);
      labelOrder.push(idx);
    };
    pushLabel(0);
    const hoveredIdx = nodes.findIndex((node) => node.id === hoverId);
    if (hoveredIdx > 0) pushLabel(hoveredIdx);
    for (let i = 1; i < nodes.length; i += 1) {
      if (nodes[i].relation !== 'indirect') pushLabel(i);
    }
    for (let i = 1; i < nodes.length; i += 1) {
      if (nodes[i].relation === 'indirect') pushLabel(i);
    }

    for (const i of labelOrder) {
      const node = nodes[i];
      const pos = toScreen(node.x, node.y);
      const isHovered = hoverId === node.id;
      const r = Math.max(4.5, node.radius * Math.pow(v.zoom, 0.45));
      const label = truncateLabel(node.title, node.isCenter ? 24 : isHovered ? 22 : 15);
      ctx.save();
      ctx.font = node.isCenter || isHovered
        ? '600 12.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif'
        : '500 11px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const tw = Math.ceil(ctx.measureText(label).width);
      const gap = 6;
      const candidates = [
        { x: pos.x - tw / 2, y: pos.y + r + 5 },
        { x: pos.x - tw / 2, y: pos.y - r - labelH - 4 },
        { x: pos.x + r + gap, y: pos.y - labelH / 2 },
        { x: pos.x - r - gap - tw, y: pos.y - labelH / 2 },
      ];
      const rect = candidates.find((c) => {
        if (c.x < 8 || c.x + tw > visibleW - 8) return false;
        if (c.y < 96 || c.y + labelH > metrics.height - 96) return false;
        return !placedLabels.some(
          (p) =>
            c.x < p.x + p.w + 4 &&
            c.x + tw + 4 > p.x &&
            c.y < p.y + p.h + 2 &&
            c.y + labelH + 2 > p.y,
        );
      });
      if (rect) {
        placedLabels.push({ x: rect.x, y: rect.y, w: tw, h: labelH });
        ctx.fillStyle = node.isCenter || isHovered ? '#eef4f1' : 'rgba(216, 226, 222, 0.82)';
        ctx.fillText(label, rect.x, rect.y);
      }
      ctx.restore();
    }

    // Hover tooltip: full title, path, relation reason and related score.
    if (hoveredIdx > 0) {
      const node = nodes[hoveredIdx];
      const pos = toScreen(node.x, node.y);
      const r = Math.max(4.5, node.radius * Math.pow(v.zoom, 0.45));
      const title = truncateLabel(node.title, 34);
      const meta = `${node.path} · ${node.reasonText} · 分数 ${node.score.toFixed(1)}`;
      ctx.save();
      ctx.font = '600 12.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      const titleW = ctx.measureText(title).width;
      ctx.font = '500 10.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      const metaW = ctx.measureText(meta).width;
      const boxW = Math.min(visibleW - 24, Math.max(220, Math.ceil(Math.max(titleW, metaW)) + 24));
      let metaText = meta;
      if (metaW > boxW - 24) {
        while (metaText.length > 4 && ctx.measureText(`${metaText}…`).width > boxW - 24) {
          metaText = metaText.slice(0, -1);
        }
        metaText = `${metaText.trimEnd()}…`;
      }
      const boxH = 48;
      const boxX = Math.max(12, Math.min(visibleW - boxW - 12, pos.x - boxW / 2));
      let boxY = pos.y + r + 14;
      if (boxY + boxH > metrics.height - 100) boxY = pos.y - r - boxH - 14;
      boxY = Math.max(98, Math.min(metrics.height - 100 - boxH, boxY));
      ctx.fillStyle = 'rgba(13, 18, 17, 0.94)';
      ctx.strokeStyle = 'rgba(196, 212, 204, 0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.rect(boxX, boxY, boxW, boxH);
      ctx.fill();
      ctx.stroke();
      ctx.font = '600 12.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      ctx.fillStyle = '#eef4f1';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(title, boxX + 12, boxY + 8);
      ctx.font = '500 10.5px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      ctx.fillStyle = '#9bb2a9';
      ctx.fillText(metaText, boxX + 12, boxY + 27);
      ctx.restore();
    }

    if (nodes.length === 1 && !loading) {
      ctx.save();
      ctx.font = '500 13px ui-sans-serif, -apple-system, "Microsoft YaHei", sans-serif';
      ctx.fillStyle = 'rgba(182, 198, 191, 0.72)';
      ctx.textAlign = 'center';
      ctx.fillText('当前卡片暂无已解析的链接或共享稀有标签', centerPos.x, centerPos.y + 52);
      ctx.restore();
    }
  });

  const hitTest = (clientX: number, clientY: number): GraphNode | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let best: GraphNode | null = null;
    let bestDist = 20;
    for (const node of nodes) {
      const pos = toScreen(node.x, node.y);
      const d = Math.hypot(pos.x - x, pos.y - y);
      if (d <= Math.max(14, node.radius + 8) && d < bestDist) {
        best = node;
        bestDist = d;
      }
    }
    return best;
  };

  return (
    <canvas
      ref={canvasRef}
      className="field-canvas"
      style={{ width: metrics.width, height: metrics.height, cursor: hoverId ? 'pointer' : 'grab' }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = {
          active: true,
          moved: false,
          startX: event.clientX,
          startY: event.clientY,
          origPanX: viewRef.current.panX,
          origPanY: viewRef.current.panY,
        };
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (drag?.active) {
          const dx = event.clientX - drag.startX;
          const dy = event.clientY - drag.startY;
          if (Math.hypot(dx, dy) > 4) drag.moved = true;
          viewRef.current.panX = drag.origPanX + dx;
          viewRef.current.panY = drag.origPanY + dy;
          setRedrawTick((n) => n + 1);
          return;
        }
        const hit = hitTest(event.clientX, event.clientY);
        const nextId = hit ? hit.id : null;
        if (nextId !== hoverId) setHoverId(nextId);
      }}
      onPointerUp={(event) => {
        const drag = dragRef.current;
        dragRef.current = null;
        if (!drag || !drag.moved) {
          const hit = hitTest(event.clientX, event.clientY);
          if (hit && !hit.isCenter) {
            onSelectText(hit.id);
          }
        }
      }}
      onWheel={(event) => {
        event.preventDefault();
        const factor = Math.exp(-event.deltaY * 0.0014);
        viewRef.current.zoom = Math.max(0.45, Math.min(2.5, viewRef.current.zoom * factor));
        setRedrawTick((n) => n + 1);
      }}
      onDoubleClick={() => {
        viewRef.current = { panX: 0, panY: 0, zoom: 1 };
        setRedrawTick((n) => n + 1);
      }}
    />
  );
}
