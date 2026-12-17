// utils/db.ts
import { createClient, type Client } from '@libsql/client';

const globalForDb = globalThis as unknown as {
  libsqlClient?: Client;
  dbInitialized?: boolean;
};

// Local dev falls back to ./local.db; Fly.io sets DATABASE_URL=file:/data/bot.db
const dbUrl = process.env.DATABASE_URL || 'file:./local.db';

export const db: Client =
  globalForDb.libsqlClient ??
  createClient({
    url: dbUrl,
    ...(process.env.TURSO_AUTH_TOKEN
      ? { authToken: process.env.TURSO_AUTH_TOKEN }
      : {}),
  });

if (process.env.NODE_ENV !== 'production') {
  globalForDb.libsqlClient = db;
}


/**
 * Call once on server boot (not during `next build`) to enable WAL mode
 * and a busy timeout so concurrent reads/writes don't lock.
 */
export async function initLocalDb(): Promise<void> {
  if (globalForDb.dbInitialized) return;
  await db.execute('PRAGMA journal_mode = WAL;');
  await db.execute('PRAGMA busy_timeout = 5000;');
  await db.execute('PRAGMA temp_store = FILE;');        // sort/group spill goes to disk, not RAM
  await db.execute('PRAGMA cache_size = -4000;');       // ~4MB page cache
  await db.execute('PRAGMA mmap_size = 0;');
  await db.execute('PRAGMA soft_heap_limit = 33554432;'); // ~32MB advisory cap
  globalForDb.dbInitialized = true;
}