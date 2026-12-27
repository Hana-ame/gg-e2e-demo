import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeState } from '../src/model.ts';
import { openCanvasDb } from './db.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = resolve(ROOT, 'dist');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8789);
const DB_PATH = process.env.TEXT_RECALL_DB || resolve(ROOT, 'data', 'text-recall.db');
const API_ONLY = process.argv.includes('--api-only');
const MAX_BODY_BYTES = 16 * 1024 * 1024;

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

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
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
    sendJson(res, 200, { ok: true, engine: 'sqlite', database: DB_PATH });
    return;
  }

  if (url.pathname === '/api/state') {
    if (req.method === 'GET') {
      sendJson(res, 200, db.getState());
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

  sendJson(res, 404, { error: 'Unknown API endpoint.' });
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