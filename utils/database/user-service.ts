// utils/database/user-service.ts
import { db } from '@/utils/db';
import { DbUser } from '@/data/models/dbuser';

export interface PingDbResult {
  ok: boolean;
  user: DbUser | null;
  totalUsers: number;
  dbLatencyMs: number;
  error?: string;
}

/**
 * Measures latency of connecting/querying the local SQLite `users` table
 * and retrieves the calling user's row (plus total user count).
 */
export async function pingUsersTable(discordUserId: string): Promise<PingDbResult> {
  const start = performance.now();
  try {
    const [userRes, countRes] = await Promise.all([
      db.execute({
        sql: 'SELECT * FROM users WHERE userDiscordId = ? LIMIT 1',
        args: [discordUserId],
      }),
      db.execute('SELECT COUNT(*) AS total FROM users'),
    ]);

    const dbLatencyMs = Math.round((performance.now() - start) * 100) / 100;
    const user =
      userRes.rows.length > 0 ? (userRes.rows[0] as unknown as DbUser) : null;
    const totalUsers = Number(countRes.rows[0]?.total ?? 0);

    return { ok: true, user, totalUsers, dbLatencyMs };
  } catch (error) {
    const dbLatencyMs = Math.round((performance.now() - start) * 100) / 100;
    console.error(`[DB Error] Ping query failed for ${discordUserId}:`, error);
    return {
      ok: false,
      user: null,
      totalUsers: 0,
      dbLatencyMs,
      error: error instanceof Error ? error.message : 'Unknown DB error',
    };
  }
}

export async function getUserByDiscordId(discordUserId: string): Promise<DbUser | null> {
  try {
    const result = await db.execute({
      sql: 'SELECT * FROM users WHERE userDiscordId = ?',
      args: [discordUserId],
    });
    if (result.rows.length === 0) return null;
    return result.rows[0] as unknown as DbUser;
  } catch (error) {
    console.error(`[DB Error] Fetching user ${discordUserId}:`, error);
    return null;
  }
}

// Write example already in your service:
export async function saveLastFMSessionKey(
  discordUserId: string,
  sessionKey: string
): Promise<void> {
  try {
    await db.execute({
      sql: 'UPDATE users SET lastfmSessionKey = ?, modifiedAt = CURRENT_TIMESTAMP WHERE userDiscordId = ?',
      args: [sessionKey, discordUserId],
    });
  } catch (error) {
    console.error(`[DB Error] Saving Last.fm session key for ${discordUserId}:`, error);
  }
}

/**
 * Specifically fetches only the user's Last.fm username.
 * A direct replacement for: await kv.get(discordUserId)
 */
export async function getUserLastFM(discordUserId: string): Promise<string | null> {
    try {
        const result = await db.execute({
            sql: 'SELECT userLastFMUserName FROM users WHERE userDiscordId = ?',
            args: [discordUserId]
        });
        
        if (result.rows.length === 0) return null;
        
        return (result.rows[0].userLastFMUserName as string | null) || null;
    } catch (error) {
        console.error(`[DB Error] Fetching Last.fm for ${discordUserId}:`, error);
        return null;
    }
}

/**
 * Specifically fetches only the user's custom Display Name.
 */
export async function getUserDisplayName(discordUserId: string): Promise<string | null> {
    try {
        const result = await db.execute({
            sql: 'SELECT userDisplayName FROM users WHERE userDiscordId = ?',
            args: [discordUserId]
        });
        
        if (result.rows.length === 0) return null;
        
        return (result.rows[0].userDisplayName as string) || null;
    } catch (error) {
        console.error(`[DB Error] Fetching Display Name for ${discordUserId}:`, error);
        return null;
    }
}

export async function getAllLastFMUsers(): Promise<string[]> {
    try {
        const result = await db.execute({
            sql: 'SELECT userLastFMUserName FROM users WHERE userLastFMUserName IS NOT NULL',
            args: []
        });
        
        return result.rows.map(row => row.userLastFMUserName as string);
    } catch (error) {
        console.error(`[DB Error] Fetching all Last.fm users:`, error);
        return [];
    }
}

//#region Last.fm Love
export async function getUserLastFMSessionKey(discordUserId: string): Promise<string | null> {
    try {
        const result = await db.execute({
            sql: 'SELECT lastfmSessionKey FROM users WHERE userDiscordId = ?',
            args: [discordUserId]
        });
        if (result.rows.length === 0) return null;
        return (result.rows[0].lastfmSessionKey as string | null) || null;
    } catch (error) {
        console.error(`[DB Error] Fetching Last.fm session key for ${discordUserId}:`, error);
        return null;
    }
}


//#endregion