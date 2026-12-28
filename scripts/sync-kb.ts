import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { openCanvasDb } from '../server/db.ts';
import { scanKnowledgeBase, syncKnowledgeBase } from '../server/kb-sync.ts';
import { DEFAULT_TOPIC_DIMENSIONS } from '../server/topic-elo.ts';

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1];
  return undefined;
}

function defaultKbRoot(): string {
  const fromEnv = process.env.TEXT_RECALL_KB_ROOT || process.env.KB_ROOT;
  if (fromEnv) return resolve(fromEnv);
  const candidates = ['/mnt/e/knowledge-base', 'E:\\knowledge-base'];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

async function main(): Promise<void> {
  const kbRoot = resolve(argValue('--kb-root') || defaultKbRoot());
  const dbPath = resolve(
    argValue('--db') ||
      process.env.TEXT_RECALL_DB ||
      resolve(process.cwd(), 'data', 'text-recall.db'),
  );
  const dirsArg = argValue('--dirs');
  const dirs = dirsArg ? dirsArg.split(',').map((dir) => dir.trim()).filter(Boolean) : ['notes', 'indexes'];
  const limitArg = argValue('--limit');
  const limit = limitArg ? Number(limitArg) : undefined;
  const dryRun = process.argv.includes('--dry-run');
  const noArchive = process.argv.includes('--no-archive');
  const fresh = process.argv.includes('--fresh');

  console.log(`[sync-kb] root=${kbRoot} dirs=${dirs.join(',')} db=${dbPath}${dryRun ? ' dry-run' : ''}`);

  let lastPrinted = 0;
  const onProgress = (scanned: number, total: number) => {
    const now = Date.now();
    if (now - lastPrinted < 1000 && scanned !== total) return;
    lastPrinted = now;
    console.log(`[sync-kb] scanned ${scanned}/${total}`);
  };

  if (dryRun) {
    const scan = await scanKnowledgeBase({ kbRoot, dirs, limit, onProgress });
    console.log(
      `[sync-kb] dry-run scanned=${scan.scanned} cards=${scan.cards.length} skipped=${scan.skipped} elapsed=${(scan.elapsedMs / 1000).toFixed(1)}s`,
    );
    console.log('[sync-kb] sample', JSON.stringify(scan.cards.slice(0, Math.min(3, scan.cards.length)), null, 2));
    return;
  }

  if (fresh && !dryRun) {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
    console.log('[sync-kb] fresh database file created');
  }
  const db = openCanvasDb(dbPath, { seed: !fresh });
  try {
    const outcome = await syncKnowledgeBase(db, {
      kbRoot,
      dirs,
      limit,
      archiveMissing: !noArchive,
      onProgress,
    });
    if (fresh) {
      db.setDimensions(DEFAULT_TOPIC_DIMENSIONS);
      db.setView({ dimX: DEFAULT_TOPIC_DIMENSIONS[0].id, dimY: DEFAULT_TOPIC_DIMENSIONS[1].id });
      for (const dim of DEFAULT_TOPIC_DIMENSIONS) {
        const seeded = db.seedDimensionTopic(dim.id);
        console.log(`[sync-kb] seeded ${dim.id} topic="${seeded.topic}" matched=${seeded.matched}/${seeded.total}`);
      }
    }
    const stats = db.getStats();
    console.log(
      `[sync-kb] scanned=${outcome.scanned} cards=${outcome.cards.length} skipped=${outcome.skipped} elapsed=${(outcome.elapsedMs / 1000).toFixed(1)}s`,
    );
    console.log(`[sync-kb] sync=${JSON.stringify(outcome.sync)}`);
    console.log(`[sync-kb] db=${JSON.stringify(stats)}`);
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error('[sync-kb] failed:', error);
  process.exitCode = 1;
});