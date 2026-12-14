import { db } from '@/utils/db';
import { ensureAlbumRankingsCache } from './album-service';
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

export async function getMusicPageAlbums(options: MusicPageOptions, page: number, limit: number) {
    const { genres, artists, titles, userId, minRating, sort = 'highest', actingUserId } = options;
    const offset = (page - 1) * limit;

    await ensureAlbumRankingsCache();

    const args: any[] = [];

    let sql = `
        SELECT
            a.name, a.artistName, a.slug, a.coverArtUrl,
            arc.ratingCount, arc.avgScore, arc.weightedScore, arc.mostRecentRating
        FROM album_ranking_cache arc
        JOIN albums a ON arc.slug = a.slug
        WHERE 1=1
    `;

    // EXISTS instead of JOIN: an album matching several requested genres no longer shows up multiple times
    if (genres && genres.length > 0) {
        sql += ` AND EXISTS (
            SELECT 1 FROM album_genres ag
            JOIN genres g ON ag.genreId = g.genreId
            WHERE ag.albumId = a.slug AND g.genreName IN (${genres.map(() => '?').join(', ')})
        )`;
        args.push(...genres.map(g => g.trim().toLowerCase()));
    }

    if (artists && artists.length > 0) {
        sql += ` AND EXISTS (
            SELECT 1 FROM albums orig
            WHERE (orig.slug = a.slug OR orig.canonicalId = a.id) AND (${artists.map(() => 'orig.artistName LIKE ?').join(' OR ')})
        )`;
        artists.forEach(a => args.push(`%${a.trim()}%`));
    }

    if (titles && titles.length > 0) {
        sql += ` AND EXISTS (
            SELECT 1 FROM albums orig
            WHERE (orig.slug = a.slug OR orig.canonicalId = a.id) AND (${titles.map(() => 'orig.name LIKE ?').join(' OR ')})
        )`;
        titles.forEach(t => args.push(`%${t.trim()}%`));
    }

    if (sort === 'unrated') {
        sql += ` AND NOT EXISTS (
            SELECT 1 FROM ratings r LEFT JOIN albums c ON r.albumId = c.slug
            WHERE r.userId = ? AND (r.albumId = a.slug OR c.canonicalId = a.id)
        )`;
        args.push(actingUserId);
    }

    if (userId) {
        sql += ` AND EXISTS (
            SELECT 1 FROM ratings r LEFT JOIN albums c ON r.albumId = c.slug
            WHERE r.userId = ? AND (r.albumId = a.slug OR c.canonicalId = a.id)
        )`;
        args.push(userId);
    }

    if (minRating) {
        sql += ` AND arc.avgScore >= ?`;
        args.push(minRating * 2);
    }

    sql += ` ORDER BY `;
    if (sort === 'popular') sql += 'arc.ratingCount DESC, arc.weightedScore DESC';
    else if (sort === 'recent') sql += 'arc.mostRecentRating DESC, arc.weightedScore DESC';
    else sql += 'arc.weightedScore DESC, arc.ratingCount DESC';

    sql += ` LIMIT ? OFFSET ?`;
    args.push(limit, offset);

    const result = await db.execute({ sql, args });
    return result.rows as any[];
}
