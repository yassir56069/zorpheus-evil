import { db } from '@/utils/db';
import { buildAlbumSumsCTE, MIN_RATINGS_TO_RANK } from './album-service';
import crypto from 'crypto';

export interface MusicPageOptions {
    genres?: string[];
    artists?: string[];
    titles?: string[];
    userId?: string;
    minRating?: number;
    sort?: 'highest' | 'popular' | 'unrated' | 'recent';
    actingUserId: string;
}

const SESSION_TTL_DAYS = 7;

let tablesEnsured = false;
export async function ensureMusicPageTables() {
    if (tablesEnsured) return;
    await db.execute({
        sql: `CREATE TABLE IF NOT EXISTS music_page_sessions (session_id TEXT PRIMARY KEY, params_json TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`,
        args: [],
    });
    // The image cache is gone: reclaim the disk space it used. Safe to delete this line after the first deploy.
    await db.execute({ sql: `DROP TABLE IF EXISTS music_page_images`, args: [] });
    tablesEnsured = true;
}

export async function saveMusicPageSession(params: MusicPageOptions): Promise<string> {
    await ensureMusicPageTables();
    const paramsJson = JSON.stringify(params);
    const sessionId = crypto.createHash('md5').update(paramsJson).digest('hex');

    // Refresh created_at on reuse so an active session never gets pruned
    await db.execute({
        sql: `INSERT INTO music_page_sessions (session_id, params_json) VALUES (?, ?)
              ON CONFLICT(session_id) DO UPDATE SET created_at = CURRENT_TIMESTAMP`,
        args: [sessionId, paramsJson],
    });

    // Prune stale sessions so the table doesn't grow forever
    await db.execute({
        sql: `DELETE FROM music_page_sessions WHERE created_at < datetime('now', ?)`,
        args: [`-${SESSION_TTL_DAYS} days`],
    });

    return sessionId;
}

export async function getMusicPageSession(sessionId: string): Promise<MusicPageOptions | null> {
    await ensureMusicPageTables();
    const res = await db.execute({
        sql: `SELECT params_json FROM music_page_sessions WHERE session_id = ?`,
        args: [sessionId],
    });
    if (res.rows.length > 0) {
        return JSON.parse(res.rows[0].params_json as string);
    }
    return null;
}

/**
 * NOTE: libsql's local `file:` client executes queries synchronously, so a slow query freezes the WHOLE
 * process (HTTP server, gateway, health check) until it finishes. Every filter below is therefore written as an
 * UNCORRELATED `IN (subquery)`: SQLite evaluates each one once and probes an ephemeral index, instead of re-running
 * a correlated EXISTS scan for every ranked album.
 */
export async function getMusicPageAlbums(options: MusicPageOptions, page: number, limit: number) {
    const { genres, artists, titles, userId, minRating, sort = 'highest', actingUserId } = options;
    const offset = (page - 1) * limit;

    // Rankings are computed live inside SQLite (same CTE as /top-albums), so scores match the other commands
    // and only the LIMIT-ed rows ever reach Node.
    const { cte, args } = buildAlbumSumsCTE({ minRatings: MIN_RATINGS_TO_RANK });

    let sql = `
        ${cte}
        SELECT
            a.name, a.artistName, a.slug, a.coverArtUrl,
            s.ratingCount, s.avgScore, s.weightedScore, s.mostRecentRating
        FROM AlbumSums s
        JOIN albums a ON s.albumId = a.slug
        WHERE 1=1
    `;

    // An album row `o` (canonical or alias) maps to its canonical slug via COALESCE(c.slug, o.slug)
    if (genres && genres.length > 0) {
        sql += ` AND a.slug IN (
            SELECT COALESCE(c.slug, o.slug)
            FROM albums o
            LEFT JOIN albums c ON o.canonicalId = c.id
            JOIN album_genres ag ON ag.albumId = o.slug
            JOIN genres g ON g.genreId = ag.genreId
            WHERE g.genreName IN (${genres.map(() => '?').join(', ')})
        )`;
        args.push(...genres.map(g => g.trim().toLowerCase()));
    }

    if (artists && artists.length > 0) {
        sql += ` AND a.slug IN (
            SELECT COALESCE(c.slug, o.slug)
            FROM albums o
            LEFT JOIN albums c ON o.canonicalId = c.id
            WHERE ${artists.map(() => 'o.artistName LIKE ?').join(' OR ')}
        )`;
        artists.forEach(a => args.push(`%${a.trim()}%`));
    }

    if (titles && titles.length > 0) {
        sql += ` AND a.slug IN (
            SELECT COALESCE(c.slug, o.slug)
            FROM albums o
            LEFT JOIN albums c ON o.canonicalId = c.id
            WHERE ${titles.map(() => 'o.name LIKE ?').join(' OR ')}
        )`;
        titles.forEach(t => args.push(`%${t.trim()}%`));
    }

    // Canonical slugs of every album a given user has rated (aliases folded into their canonical album)
    const ratedBy = `
        SELECT COALESCE(c.slug, o.slug)
        FROM ratings r
        JOIN albums o ON r.albumId = o.slug
        LEFT JOIN albums c ON o.canonicalId = c.id
        WHERE r.userId = ?`;

    if (sort === 'unrated') {
        sql += ` AND a.slug NOT IN (${ratedBy})`;
        args.push(actingUserId);
    }

    if (userId) {
        sql += ` AND a.slug IN (${ratedBy})`;
        args.push(userId);
    }

    if (minRating) {
        sql += ` AND s.avgScore >= ?`;
        args.push(minRating * 2);
    }

    // a.slug as final tiebreaker keeps OFFSET pagination stable between clicks
    sql += ` ORDER BY `;
    if (sort === 'popular') sql += 's.ratingCount DESC, s.weightedScore DESC, a.slug ASC';
    else if (sort === 'recent') sql += 's.mostRecentRating DESC, s.weightedScore DESC, a.slug ASC';
    else sql += 's.weightedScore DESC, s.ratingCount DESC, a.slug ASC';

    sql += ` LIMIT ? OFFSET ?`;
    args.push(limit, offset);

    const started = performance.now();
    const result = await db.execute({ sql, args });
    const elapsed = performance.now() - started;
    if (elapsed > 300) {
        // While this runs the event loop is blocked, so anything over ~1s can fail Fly's health check
        console.warn(`[MUSIC PAGE] Slow query: ${elapsed.toFixed(0)}ms (sort=${sort}, page=${page}, genres=${genres?.length ?? 0}, artists=${artists?.length ?? 0}, titles=${titles?.length ?? 0}, userFilter=${!!userId}, minRating=${minRating ?? '-'})`);
    }

    return result.rows as any[];
}
