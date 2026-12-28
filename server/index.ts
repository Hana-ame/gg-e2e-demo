import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeState, type AgentAnchor, type Dimension } from '../src/model.ts';
import { openCanvasDb, type CardPatch, type NewCardInput } from './db.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = resolve(ROOT, 'dist');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8789);
const DB_PATH = process.env.TEXT_RECALL_DB || resolve(ROOT, 'data', 'text-recall.db');
const KB_ROOT_CANDIDATES = [process.env.TEXT_RECALL_KB_ROOT, process.env.KB_ROOT, '/mnt/e/knowledge-base', 'E:\\knowledge-base'].filter(
  (value): value is string => Boolean(value && value.trim()),
);
const KB_ROOT = resolve(
  KB_ROOT_CANDIDATES.find((candidate) => existsSync(candidate)) ?? KB_ROOT_CANDIDATES[0] ?? '/mnt/e/knowledge-base',
);
const API_ONLY = process.argv.includes('--api-only');
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_CONTENT_BYTES = 2 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const db = openCanvasDb(DB_PATH);

function sendJson(res: ServerResponse, status: number, payload: unknown, req?: IncomingMessage): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const acceptEncoding = req?.headers['accept-encoding'] || '';
  if (body.length > 16384 && typeof acceptEncoding === 'string' && acceptEncoding.includes('gzip')) {
    const compressed = gzipSync(Buffer.from(body, 'utf8'), { level: 3 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.end(compressed);
    return;
  }
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      const error = new Error('Request body too large');
      (error as Error & { statusCode?: number }).statusCode = 413;
      throw error;
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return null;
  return JSON.parse(raw) as unknown;
}

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (url.pathname === '/api/health' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, engine: 'sqlite', database: DB_PATH, stats: db.getStats() });
    return;
  }

  if (url.pathname === '/api/state') {
    if (req.method === 'GET') {
      sendJson(res, 200, db.getState(), req);
      return;
    }
    if (req.method === 'PUT') {
      const raw = await readJsonBody(req);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        sendJson(res, 400, { error: 'Expected a JSON canvas state object.' });
        return;
      }
      const record = raw as Record<string, unknown>;
      if (
        !Array.isArray(record.dimensions) ||
        !Array.isArray(record.texts) ||
        !Array.isArray(record.agents)
      ) {
        sendJson(res, 400, { error: 'Canvas state needs dimensions, texts and agents arrays.' });
        return;
      }
      const normalized = normalizeState(record);
      db.saveState(normalized);
      sendJson(res, 200, {
        ok: true,
        texts: normalized.texts.length,
        anchors: normalized.agents.length,
      });
      return;
    }
    res.setHeader('Allow', 'GET, PUT');
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  if (url.pathname === '/api/cards') {
    if (req.method === 'GET') {
      const limit = Number(url.searchParams.get('limit') || 50);
      const offset = Number(url.searchParams.get('offset') || 0);
      const kindRaw = url.searchParams.get('kind');
      const sortRaw = url.searchParams.get('sort');
      const updatedAfterRaw = url.searchParams.get('updated_after');
      const updatedAfter = updatedAfterRaw !== null && Number.isFinite(Number(updatedAfterRaw))
        ? Number(updatedAfterRaw)
        : undefined;
      const result = db.searchCards({
        query: url.searchParams.get('q') || '',
        limit: Number.isFinite(limit) ? limit : 50,
        offset: Number.isFinite(offset) ? offset : 0,
        includeArchived: url.searchParams.get('archived') === 'true',
        tag: url.searchParams.get('tag') || undefined,
        pathPrefix: url.searchParams.get('path_prefix') || undefined,
        kind: kindRaw === 'index' || kindRaw === 'note' ? kindRaw : undefined,
        updatedAfter,
        sort: sortRaw === 'updated' || sortRaw === 'links' || sortRaw === 'relevance' ? sortRaw : undefined,
      });
      sendJson(res, 200, result);
      return;
    }
    if (req.method === 'POST') {
      const raw = await readJsonBody(req);
      const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
      if (!record) {
        sendJson(res, 400, { error: 'Expected a JSON card object.' });
        return;
      }
      const values = parseValuesInput(record.values);
      const input: NewCardInput = {
        id: typeof record.id === 'string' ? record.id : undefined,
        title: typeof record.title === 'string' ? record.title : undefined,
        path: typeof record.path === 'string' ? record.path : undefined,
        summary: typeof record.summary === 'string' ? record.summary : undefined,
        sourceHash: typeof record.sourceHash === 'string' ? record.sourceHash : undefined,
        createdAt: typeof record.createdAt === 'number' ? record.createdAt : undefined,
        updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : undefined,
        values,
        tags: Array.isArray(record.tags) ? record.tags.map((tag) => String(tag)) : undefined,
      };
      const card = db.createCard(input);
      sendJson(res, 201, card);
      return;
    }
    res.setHeader('Allow', 'GET, POST');
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  const contentMatch = /^\/api\/cards\/(.+)\/content$/.exec(url.pathname);
  if (contentMatch) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }
    const cardId = decodeURIComponent(contentMatch[1]);
    const card = db.getCard(cardId);
    if (!card) {
      sendJson(res, 404, { error: 'Card not found.' });
      return;
    }
    if (!card.path) {
      sendJson(res, 404, { error: 'Card has no path.' });
      return;
    }
    const target = resolve(KB_ROOT, card.path);
    if (target !== KB_ROOT && !target.startsWith(`${KB_ROOT}${sep}`)) {
      sendJson(res, 403, { error: 'Card path is outside the knowledge base.' });
      return;
    }
    try {
      const info = await stat(target);
      if (!info.isFile()) {
        sendJson(res, 404, { error: 'Source file not found.' });
        return;
      }
      if (info.size > MAX_CONTENT_BYTES) {
        sendJson(res, 413, { error: 'Source file is larger than 2 MB.' });
        return;
      }
      const content = await readFile(target, 'utf8');
      sendJson(res, 200, {
        id: card.id,
        title: card.title,
        path: card.path,
        content,
        bytes: info.size,
        truncated: false,
      });
      return;
    } catch {
      sendJson(res, 404, { error: 'Source file not found.' });
      return;
    }
  }

  const relatedMatch = /^\/api\/cards\/(.+)\/related$/.exec(url.pathname);
  if (relatedMatch) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }
    const cardId = decodeURIComponent(relatedMatch[1]);
    const limit = Number(url.searchParams.get('limit') || 15);
    const related = db.getRelatedCards(cardId, { limit: Number.isFinite(limit) ? limit : 15 });
    if (related === null) {
      sendJson(res, 404, { error: 'Card not found.' });
      return;
    }
    sendJson(res, 200, {
      total: related.length,
      items: related.map((entry) => ({
        ...entry.card,
        relatedScore: entry.score,
        reasons: entry.reasons,
      })),
    });
    return;
  }

  const cardMatch = /^\/api\/cards\/(.+)$/.exec(url.pathname);
  if (cardMatch) {
    const cardId = decodeURIComponent(cardMatch[1]);
    if (req.method === 'GET') {
      const card = db.getCard(cardId);
      if (!card) {
        sendJson(res, 404, { error: 'Card not found.' });
        return;
      }
      sendJson(res, 200, card);
      return;
    }
    if (req.method === 'PATCH') {
      const raw = await readJsonBody(req);
      const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
      if (!record) {
        sendJson(res, 400, { error: 'Expected a JSON card patch object.' });
        return;
      }
      const patch: CardPatch = {};
      if (record.title !== undefined) patch.title = String(record.title);
      if (record.path !== undefined) patch.path = String(record.path);
      if (record.summary !== undefined) patch.summary = String(record.summary);
      if (record.sourceHash !== undefined) patch.sourceHash = String(record.sourceHash);
      if (record.updatedAt !== undefined) patch.updatedAt = Number(record.updatedAt);
      if (record.archived !== undefined) patch.archived = record.archived === true;
      if (record.values !== undefined) patch.values = parseValuesInput(record.values);
      if (record.tags !== undefined) {
        patch.tags = Array.isArray(record.tags) ? record.tags.map((tag) => String(tag)) : [];
      }
      const card = db.updateCard(cardId, patch);
      sendJson(res, 200, card);
      return;
    }
    if (req.method === 'DELETE') {
      const deleted = db.deleteCard(cardId);
      if (!deleted) {
        sendJson(res, 404, { error: 'Card not found.' });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    res.setHeader('Allow', 'GET, PATCH, DELETE');
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  if (url.pathname === '/api/dimensions' && req.method === 'PUT') {
    const raw = await readJsonBody(req);
    const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    const list = Array.isArray(raw) ? raw : record && Array.isArray(record.dimensions) ? record.dimensions : null;
    if (!list) {
      sendJson(res, 400, { error: 'Expected a dimensions array.' });
      return;
    }
    const dimensions: Dimension[] = list.map((item, index) => {
      const row = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
      const topic = typeof row.topic === 'string' ? row.topic.trim() : '';
      return {
        id: String(row.id ?? `dim-${index}`),
        name: String(row.name ?? `维度 ${index + 1}`),
        color: String(row.color ?? '#9db3ac'),
        owner: row.owner === 'auto' ? 'auto' : 'manual',
        ...(topic ? { topic } : {}),
      };
    });
    sendJson(res, 200, { dimensions: db.setDimensions(dimensions) });
    return;
  }

  const seedTopicMatch = url.pathname.match(/^\/api\/dimensions\/([^/]+)\/seed-topic$/);
  if (seedTopicMatch && req.method === 'POST') {
    const dimensionId = decodeURIComponent(seedTopicMatch[1]);
    const raw = await readJsonBody(req).catch(() => ({}));
    const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const topicOverride = typeof record.topic === 'string' ? record.topic : undefined;
    sendJson(res, 200, db.seedDimensionTopic(dimensionId, topicOverride));
    return;
  }

  if (url.pathname === '/api/view' && req.method === 'PUT') {
    const raw = await readJsonBody(req);
    const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    if (typeof record.dimX !== 'string' || typeof record.dimY !== 'string') {
      sendJson(res, 400, { error: 'Expected dimX and dimY strings.' });
      return;
    }
    sendJson(res, 200, { view: db.setView({ dimX: record.dimX, dimY: record.dimY }) });
    return;
  }

  if (url.pathname === '/api/anchors' && req.method === 'PUT') {
    const raw = await readJsonBody(req);
    const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    const list = Array.isArray(raw) ? raw : record && Array.isArray(record.anchors) ? record.anchors : null;
    if (!list) {
      sendJson(res, 400, { error: 'Expected an anchors array.' });
      return;
    }
    const anchors: AgentAnchor[] = list.map((item, index) => {
      const row = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
      return {
        id: String(row.id ?? `anchor-${index}`),
        name: String(row.name ?? `访问锚点 ${index + 1}`),
        a: Number(row.a) || 0,
        b: Number(row.b) || 0,
        dimX: String(row.dimX ?? ''),
        dimY: String(row.dimY ?? ''),
      };
    });
    sendJson(res, 200, { anchors: db.replaceAnchors(anchors) });
    return;
  }

  sendJson(res, 404, { error: 'Unknown API endpoint.' });
}

function parseValuesInput(value: unknown): Record<string, number> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const error = new Error('values must be an object of dimension numbers.') as Error & { statusCode?: number };
    error.statusCode = 400;
    throw error;
  }
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      const error = new Error(`Invalid numeric value for dimension ${key}.`) as Error & { statusCode?: number };
      error.statusCode = 400;
      throw error;
    }
    out[key] = num;
  }
  return out;
}

async function serveFile(res: ServerResponse, filePath: string): Promise<void> {
  const body = await readFile(filePath);
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME[extname(filePath).toLowerCase()] || 'application/octet-stream');
  res.end(body);
}

async function handleStatic(res: ServerResponse, url: URL): Promise<void> {
  if (API_ONLY) {
    sendJson(res, 404, { error: 'API-only mode. Start Vite separately for the frontend.' });
    return;
  }

  const pathname = decodeURIComponent(url.pathname);
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const candidate = resolve(DIST_DIR, relative);
  if (candidate !== DIST_DIR && !candidate.startsWith(`${DIST_DIR}${sep}`)) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  try {
    const info = await stat(candidate);
    if (info.isFile()) {
      await serveFile(res, candidate);
      return;
    }
  } catch {
    // Try SPA fallback below.
  }

  if (extname(relative)) {
    res.statusCode = 404;
    res.end('Not found');
    return;
  }

  const indexFile = resolve(DIST_DIR, 'index.html');
  if (!existsSync(indexFile)) {
    res.statusCode = 404;
    res.end('dist/index.html not found. Run npm run build first.');
    return;
  }
  await serveFile(res, indexFile);
}

async function main(): Promise<void> {
  type ViteMiddleware = (
    req: IncomingMessage,
    res: ServerResponse,
    next: (error?: unknown) => void,
  ) => void;
  const viteHolder: { middleware: ViteMiddleware | null } = { middleware: null };
  let closeVite: (() => Promise<void>) | null = null;

  const distIndex = resolve(DIST_DIR, 'index.html');
  if (!API_ONLY && !existsSync(distIndex)) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: ROOT,
      appType: 'spa',
      server: { middlewareMode: true, hmr: false },
    });
    viteHolder.middleware = vite.middlewares as unknown as ViteMiddleware;
    closeVite = () => vite.close();
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
        if (url.pathname.startsWith('/api/')) {
          await handleApi(req, res, url);
          return;
        }
        if (viteHolder.middleware) {
          viteHolder.middleware(req, res, (error?: unknown) => {
            if (error) {
              res.statusCode = 500;
              res.end(String(error));
            } else {
              res.statusCode = 404;
              res.end('Not found');
            }
          });
          return;
        }
        await handleStatic(res, url);
      } catch (error) {
        if (res.headersSent) {
          res.end();
          return;
        }
        const status =
          typeof error === 'object' && error && 'statusCode' in error
            ? Number((error as { statusCode?: number }).statusCode) || 500
            : error instanceof SyntaxError
              ? 400
              : 500;
        sendJson(res, status, { error: error instanceof Error ? error.message : 'Server error' });
      }
    })();
  });

  const shutdown = () => {
    server.close(() => {
      db.close();
      void (closeVite ? closeVite() : Promise.resolve()).finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  server.listen(PORT, HOST, () => {
    const mode = API_ONLY ? 'API only' : existsSync(distIndex) ? 'built dist' : 'Vite middleware';
    console.log(`[text-recall] http://${HOST}:${PORT} (${mode}) · SQLite ${DB_PATH}`);
  });
}

void main();