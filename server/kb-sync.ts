import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { clampSummary, MAX_COORDINATE } from '../src/model.ts';
import { normalizeTags, type AutoDimensionDef, type CardLinkInput, type SyncCardInput, type SyncResult } from './db.ts';

export const AUTO_DIMENSIONS: AutoDimensionDef[] = [
  { id: 'auto-time', name: '自动·时间', color: '#b3a78f', owner: 'auto' },
  { id: 'auto-link', name: '自动·关联', color: '#9ba99d', owner: 'auto' },
  { id: 'auto-size', name: '自动·篇幅', color: '#899ca4', owner: 'auto' },
  { id: 'auto-kind', name: '自动·类型', color: '#a996a6', owner: 'auto' },
];

export type ScanOptions = {
  kbRoot: string;
  dirs?: string[];
  limit?: number;
  onProgress?: (scanned: number, total: number) => void;
};

export type ScanResult = {
  cards: SyncCardInput[];
  autoDimensions: AutoDimensionDef[];
  scanned: number;
  skipped: number;
  elapsedMs: number;
};

type RawLink = { target: string; kind: 'wikilink' | 'markdown' };

type ParsedDoc = {
  path: string;
  title: string;
  summary: string;
  hash: string;
  updatedAt: number;
  bytes: number;
  links: number;
  kind: 'note' | 'index';
  tags: string[];
  rawLinks: RawLink[];
  linkInputs: CardLinkInput[];
};

function parseFrontmatter(source: string): {
  attrs: Record<string, string>;
  listAttrs: Record<string, string[]>;
  body: string;
} {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { attrs: {}, listAttrs: {}, body: normalized };
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) return { attrs: {}, listAttrs: {}, body: normalized };
  const header = normalized.slice(4, end);
  const afterHeader = normalized.slice(end + 4);
  const attrs: Record<string, string> = {};
  const listAttrs: Record<string, string[]> = {};
  let currentListKey: string | null = null;
  for (const rawLine of header.split('\n')) {
    const line = rawLine.trim();
    const listMatch = /^-\s+(.*)$/.exec(line);
    if (listMatch && currentListKey) {
      listAttrs[currentListKey].push(listMatch[1].trim());
      continue;
    }
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) {
      currentListKey = null;
      continue;
    }
    const key = match[1].toLowerCase();
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    attrs[key] = value;
    if (value === '') {
      currentListKey = key;
      listAttrs[key] = listAttrs[key] ?? [];
    } else {
      currentListKey = null;
    }
  }
  return { attrs, listAttrs, body: afterHeader.replace(/^---\n?/, '') };
}

function splitTagValues(raw: string): string[] {
  let value = raw.trim();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  return value
    .split(/[,，;；]/)
    .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

function collectTags(
  attrs: Record<string, string>,
  listAttrs: Record<string, string[]>,
): string[] {
  const raw: string[] = [];
  for (const key of ['tags', 'tag', 'keywords']) {
    if (attrs[key]) raw.push(...splitTagValues(attrs[key]));
    for (const item of listAttrs[key] ?? []) raw.push(...splitTagValues(item));
  }
  return normalizeTags(raw);
}

function firstHeading(body: string): string {
  const match = /^#{1,2}\s+(.+)$/m.exec(body);
  return match ? match[1].replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim() : '';
}

function stripInlineMarkdown(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstParagraph(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const paragraph: string[] = [];
  let inFence = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      if (paragraph.length > 0) break;
      continue;
    }
    if (inFence) continue;
    if (!line) {
      if (paragraph.length > 0) break;
      continue;
    }
    if (line.startsWith('#') || line.startsWith('>') || line.startsWith('|') || /^[-*+]\s/.test(line)) {
      if (paragraph.length > 0) break;
      continue;
    }
    paragraph.push(line);
  }
  return stripInlineMarkdown(paragraph.join(' '));
}

function parseUpdated(value: string | undefined, fallbackMs: number): number {
  if (value) {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (dateOnly) {
      const ms = Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
      if (Number.isFinite(ms)) return ms;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Math.round(fallbackMs);
}

function extractRawLinks(body: string): RawLink[] {
  const links: RawLink[] = [];
  const wikiRe = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]+)?\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = wikiRe.exec(body)) !== null) {
    const target = match[1].trim();
    if (target) links.push({ target, kind: 'wikilink' });
  }
  const markdownRe = /(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  while ((match = markdownRe.exec(body)) !== null) {
    if (match[1] === '!') continue;
    const rawTarget = match[3].trim();
    if (!rawTarget || /^(https?:|mailto:|tel:|data:|#)/i.test(rawTarget)) continue;
    links.push({ target: rawTarget, kind: 'markdown' });
  }
  return links;
}

function normalizePosixPath(value: string): string {
  const parts: string[] = [];
  for (const segment of value.replaceAll('\\', '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return parts.join('/');
}

function posixDirname(value: string): string {
  const index = value.lastIndexOf('/');
  return index >= 0 ? value.slice(0, index) : '';
}

function resolveDocLinks(docs: ParsedDoc[]): Map<string, CardLinkInput[]> {
  const pathSet = new Set<string>();
  const lowerPath = new Map<string, string>();
  const byKey = new Map<string, string[]>();
  const addKey = (key: string, path: string) => {
    const normalized = key.trim().toLowerCase();
    if (!normalized) return;
    const bucket = byKey.get(normalized) ?? [];
    if (!bucket.includes(path)) bucket.push(path);
    byKey.set(normalized, bucket);
  };
  for (const doc of docs) {
    pathSet.add(doc.path);
    lowerPath.set(doc.path.toLowerCase(), doc.path);
    const base = basename(doc.path, '.md').toLowerCase();
    addKey(base, doc.path);
    addKey(doc.title.toLowerCase(), doc.path);
    // Full path without .md also resolves in wikilinks.
    addKey(doc.path.replace(/\.md$/i, '').toLowerCase(), doc.path);
  }

  const result = new Map<string, CardLinkInput[]>();
  for (const doc of docs) {
    const resolved = new Map<string, 'wikilink' | 'markdown'>();
    for (const link of doc.rawLinks) {
      let candidate = '';
      if (link.kind === 'wikilink') {
        const target = link.target.replaceAll('\\', '/').trim().replace(/^\.\//, '');
        if (!target) continue;
        if (pathSet.has(target)) candidate = target;
        else if (pathSet.has(`${target}.md`)) candidate = `${target}.md`;
        else if (lowerPath.has(target.toLowerCase())) candidate = lowerPath.get(target.toLowerCase()) as string;
        else if (lowerPath.has(`${target}.md`.toLowerCase())) {
          candidate = lowerPath.get(`${target}.md`.toLowerCase()) as string;
        } else {
          const base = target.split('/').pop()?.replace(/\.md$/i, '').toLowerCase() ?? '';
          candidate = byKey.get(base)?.[0] ?? '';
        }
      } else {
        let target = link.target.replaceAll('\\', '/').trim();
        try {
          target = decodeURIComponent(target);
        } catch {
          // Keep the raw target.
        }
        target = target.split('?')[0].split('#')[0];
        if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        const joined = normalizePosixPath(
          posixDirname(doc.path) ? `${posixDirname(doc.path)}/${target}` : target,
        );
        if (pathSet.has(joined)) candidate = joined;
        else if (pathSet.has(`${joined}.md`)) candidate = `${joined}.md`;
        else {
          const base = target.split('/').pop()?.replace(/\.md$/i, '').toLowerCase() ?? '';
          candidate = byKey.get(base)?.[0] ?? '';
        }
      }
      if (!candidate || candidate === doc.path) continue;
      if (!resolved.has(candidate)) resolved.set(candidate, link.kind);
    }
    result.set(
      doc.path,
      [...resolved.entries()]
        .map(([target, kind]) => ({ target, kind }))
        .sort((a, b) => a.target.localeCompare(b.target)),
    );
  }
  return result;
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listMarkdownFiles(full)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

function round3(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}


function hashJitter(hash: string, amplitude: number): number {
  const prefix = Number.parseInt(hash.slice(0, 6), 16);
  if (!Number.isFinite(prefix)) return 0;
  return (prefix / 0xffffff - 0.5) * amplitude;
}

/**
 * Cauchy/tangent percentile spread: maps sorted items smoothly across the full
 * Riemann sphere (-∞ .. 0 .. +∞, clamped only by ±MAX_COORDINATE) so large
 * values naturally fill the South Pole (原点 ±大数) instead of hitting a hard
 * ±2.5 square boundary.
 */
function stereographicRanks(
  docs: ParsedDoc[],
  keyFn: (doc: ParsedDoc) => number,
): Map<string, number> {
  const sorted = [...docs].sort((a, b) => keyFn(a) - keyFn(b) || a.path.localeCompare(b.path));
  const out = new Map<string, number>();
  const n = sorted.length;
  if (n <= 1) {
    if (n === 1) out.set(sorted[0].path, 0);
    return out;
  }
  for (let index = 0; index < n; index += 1) {
    const u = (index + 0.5) / n;
    const raw = Math.tan((u - 0.5) * Math.PI);
    const clamped = Math.max(-MAX_COORDINATE, Math.min(MAX_COORDINATE, raw));
    out.set(sorted[index].path, round3(clamped));
  }
  return out;
}

/**
 * Half-Cauchy positive spread for non-negative link counts: 0 stays 0 (∞),
 * while linked docs spread smoothly from ~0 through 1 (equator) toward +∞.
 */
function positiveStereographicRanks(docs: ParsedDoc[]): Map<string, number> {
  const linked = docs.filter((doc) => doc.links > 0);
  const out = new Map<string, number>();
  if (linked.length === 0) return out;
  const sorted = [...linked].sort(
    (a, b) => a.links - b.links || a.path.localeCompare(b.path),
  );
  const m = sorted.length;
  for (let index = 0; index < m; index += 1) {
    const u = (index + 0.5) / m;
    const base = Math.tan(u * Math.PI * 0.5);
    const jitter = hashJitter(sorted[index].hash, Math.min(0.06, base * 0.03));
    const val = Math.max(0.001, Math.min(MAX_COORDINATE, base + jitter));
    out.set(sorted[index].path, round3(val));
  }
  return out;
}

/**
 * Scans a local Markdown knowledge base into lightweight cards. Full bodies are
 * never persisted; only title/path/short summary/hash and auto dimensions are
 * produced. Continuous auto dimensions use Cauchy/tangent ranks to cover the
 * entire Riemann sphere without artificial ±2.5 clipping.
 */
export async function scanKnowledgeBase(options: ScanOptions): Promise<ScanResult> {
  const started = Date.now();
  const kbRoot = options.kbRoot;
  const dirs = options.dirs && options.dirs.length > 0 ? options.dirs : ['notes', 'indexes'];
  const files: string[] = [];
  for (const dirName of dirs) {
    const dir = join(kbRoot, dirName);
    files.push(...(await listMarkdownFiles(dir)));
  }
  const limited = options.limit && options.limit > 0 ? files.slice(0, options.limit) : files;

  const docs: ParsedDoc[] = [];
  let skipped = 0;
  for (let index = 0; index < limited.length; index += 1) {
    const fullPath = limited[index];
    try {
      const [info, raw] = await Promise.all([stat(fullPath), readFile(fullPath, 'utf8')]);
      const { attrs, listAttrs, body } = parseFrontmatter(raw);
      const relativePath = relative(kbRoot, fullPath).split(sep).join('/');
      const title =
        stripInlineMarkdown(attrs.title || '') ||
        firstHeading(body) ||
        basename(fullPath, '.md');
      const summary = clampSummary(
        attrs.summary || attrs.description || firstParagraph(body) || title,
      );
      const hash = createHash('sha1').update(raw).digest('hex').slice(0, 10);
      const rawLinks = extractRawLinks(body);
      const frontmatterLinkText = ['related', 'links', 'up', 'parent', 'children', 'see_also']
        .flatMap((key) => [attrs[key], ...(listAttrs[key] ?? [])])
        .filter((value): value is string => Boolean(value && value.trim()))
        .join('\n');
      if (frontmatterLinkText) rawLinks.push(...extractRawLinks(frontmatterLinkText));
      const tags = collectTags(attrs, listAttrs);
      const kind: 'note' | 'index' = relativePath.startsWith('indexes/') ? 'index' : 'note';
      docs.push({
        path: relativePath,
        title,
        summary,
        hash,
        updatedAt: parseUpdated(attrs.updated, info.mtimeMs),
        bytes: info.size,
        links: rawLinks.length,
        kind,
        tags,
        rawLinks,
        linkInputs: [],
      });
    } catch {
      skipped += 1;
    }
    if (options.onProgress && (index % 500 === 0 || index === limited.length - 1)) {
      options.onProgress(index + 1, limited.length);
    }
  }

  const resolvedLinks = resolveDocLinks(docs);
  for (const doc of docs) {
    doc.linkInputs = resolvedLinks.get(doc.path) ?? [];
    doc.links = doc.linkInputs.length;
  }

  const timeRanks = stereographicRanks(docs, (doc) => doc.updatedAt);
  const sizeRanks = stereographicRanks(docs, (doc) => Math.log1p(doc.bytes));
  const linkRanks = positiveStereographicRanks(docs);

  const cards: SyncCardInput[] = docs.map((doc) => ({
    title: doc.title,
    path: doc.path,
    summary: doc.summary,
    sourceHash: doc.hash,
    updatedAt: doc.updatedAt,
    tags: doc.tags,
    links: doc.linkInputs,
    values: {
      'auto-time': timeRanks.get(doc.path) ?? 0,
      'auto-link': doc.links > 0 ? (linkRanks.get(doc.path) ?? 0) : 0,
      'auto-size': sizeRanks.get(doc.path) ?? 0,
      'auto-kind': doc.kind === 'index' ? 2.5 : -2.5,
    },
  }));

  return {
    cards,
    autoDimensions: AUTO_DIMENSIONS,
    scanned: limited.length,
    skipped,
    elapsedMs: Date.now() - started,
  };
}

export type SyncKbOptions = ScanOptions & {
  archiveMissing?: boolean;
  dryRun?: boolean;
};

export type SyncKbOutcome = ScanResult & {
  sync: SyncResult | null;
};

export async function syncKnowledgeBase(
  db: { applySync(cards: SyncCardInput[], options: { autoDimensions: AutoDimensionDef[]; archiveMissing?: boolean; defaultView?: { dimX: string; dimY: string } }): SyncResult },
  options: SyncKbOptions,
): Promise<SyncKbOutcome> {
  const scan = await scanKnowledgeBase(options);
  const sync = options.dryRun
    ? null
    : db.applySync(scan.cards, {
        // Topic ELO axes are manual/topic-owned; legacy auto-* rankings are no longer synced.
        autoDimensions: [],
        archiveMissing: options.archiveMissing !== false,
        defaultView: { dimX: 'topic-livestream', dimY: 'topic-geopolitics' },
      });
  return { ...scan, sync };
}