import { db } from '@/utils/db';

// Easily adjustable minimum ratings threshold for ranking
export const MIN_RATINGS_TO_RANK = 5;
export const MIN_RATINGS_FOR_HIGHLIGHT = 5;

export interface TopAlbumResult extends AlbumStats {
    totalScore: number;
}

export interface AlbumStats {
    id: number;
    name: string;
    artistName: string;
    slug: string;
    mbid: string | null;
    releaseYear: string | null;
    coverArtUrl: string | null;
    avgScore: number | null;
    weightedScore?: number | null; // Added to support Bayesian average mapping
    ratingCount: number | null;
    rank: number | null;
}

export interface UserRating {
    userId: string;
    score: number;
    updatedAt: string;
}

export interface ArtistAlbumStat {
    name: string;
    slug: string;
    releaseYear: string | null;
    avgScore: number | null;
    weightedScore: number | null;
    ratingCount: number;
}

export interface UserRatingSearchResult {
    name: string;
    artistName: string;
    slug: string;
    releaseYear: string | null;
    userScore: number;
}

//#region Live Ranking Helpers

/**
 * Global average of the *adjusted* scores (each rating mapped through the user's
 * user_score_map; falls back to the raw score when a user has no map yet).
 * Computed inline by SQLite, nothing stored. Falls back to 6.0 (3.0 stars) when
 * there are no ratings. Used as the prior in the Bayesian weighted score.
 */
export const GLOBAL_AVG_SQL = `COALESCE((
        SELECT AVG(COALESCE(m.weighted, r.score))
        FROM ratings r
        LEFT JOIN user_score_map m ON m.userId = r.userId AND m.score = r.score
        WHERE r.score > 0
    ), 6.0)`;

/**
 * Ranked CTE: assigns a server rank to every album with at least N ratings.
 * Expects an `AlbumSums` CTE in scope (see buildAlbumSumsCTE) and ONE bind
 * parameter: the minimum rating count.
 */
const RANKED_CTE = `
    Ranked AS (
        SELECT albumId, ratingCount, avgScore, weightedScore,
               RANK() OVER(ORDER BY weightedScore DESC, ratingCount DESC) as albumRank
        FROM AlbumSums
        WHERE ratingCount >= ?
    )
`;

export interface AlbumSumsOptions {
    days?: number;
    genre?: string;
    minRatings: number;
}

/**
 * Builds a `WITH ...` clause that ends in an `AlbumSums` CTE with one row per
 * canonical album: albumId, ratingCount, avgScore, weightedScore, mostRecentRating.
 * Ratings on alias albums are folded into their canonical album (best score per user).
 *
 * Callers append further CTEs with `,` or go straight to a SELECT. The returned
 * `args` hold the bind values used by the clause, in order; push the rest after them.
 *
 * Everything is computed inside SQLite and only the final LIMIT-ed rows reach
 * Node, so memory use stays flat no matter how many ratings exist.
 */
export function buildAlbumSumsCTE({ days, genre, minRatings }: AlbumSumsOptions): { cte: string; args: any[] } {
    const args: any[] = [];

    let genreCTE = '';
    let genreJoin = '';
    if (genre) {
        genreCTE = `
        ValidGenreAlbums AS (
            SELECT DISTINCT COALESCE(c.slug, a.slug) as canonical_slug
            FROM albums a
            LEFT JOIN albums c ON a.canonicalId = c.id
            JOIN album_genres ag ON ag.albumId = a.slug
            JOIN genres g ON ag.genreId = g.genreId
            WHERE g.genreName = ?
        ),`;
        genreJoin = `JOIN ValidGenreAlbums vga ON vga.canonical_slug = COALESCE(c.slug, a.slug)`;
        args.push(genre.toLowerCase());
    }

    let dateFilter = '';
    if (days && days > 0) {
        // Bound parameter instead of string interpolation
        dateFilter = `AND r.createdAt >= datetime('now', ?)`;
        args.push(`-${Math.floor(days)} days`);
    }

    const min = Math.floor(minRatings);

    const cte = `
        WITH ${genreCTE}
        CombinedRatings AS (
            SELECT COALESCE(c.slug, a.slug) as albumId, r.userId,
                   MAX(r.score) as score, MAX(r.updatedAt) as lastRated
            FROM ratings r
            JOIN albums a ON r.albumId = a.slug
            LEFT JOIN albums c ON a.canonicalId = c.id
            ${genreJoin}
            WHERE r.score > 0 ${dateFilter}
            GROUP BY COALESCE(c.slug, a.slug), r.userId
        ),
        AlbumSums AS (
            SELECT 
                cr.albumId as albumId,
                COUNT(cr.userId) as ratingCount,
                AVG(COALESCE(m.weighted, cr.score)) as avgScore,
                (SUM(COALESCE(m.weighted, cr.score)) + (${min} * ${GLOBAL_AVG_SQL})) / (COUNT(cr.userId) + ${min}) as weightedScore,
                MAX(cr.lastRated) as mostRecentRating
            FROM CombinedRatings cr
            LEFT JOIN user_score_map m ON m.userId = cr.userId AND m.score = cr.score
            GROUP BY cr.albumId
        )
    `;

    return { cte, args };
}

/**
 * @deprecated Rankings are no longer cached; every query is computed live.
 * Kept as a no-op so any remaining callers keep compiling. Safe to delete
 * once nothing imports it.
 */
export async function ensureAlbumRankingsCache(): Promise<boolean> {
    return true;
}

/**
 * @deprecated There is no cache to invalidate anymore. No-op kept for
 * compatibility; safe to delete once nothing imports it.
 */
export async function invalidateCaches(): Promise<void> {}

//#endregion

//#region Search User Ratings

export async function searchUserRatings(userId: string, query: string): Promise<UserRatingSearchResult[]> {
    const cleanQuery = query.trim().replace(/\s+/g, ' ');
    if (!cleanQuery) return [];
    
    const searchTerm = `%${cleanQuery}%`;
    const looseQuery = `%${cleanQuery.replace(/\s+/g, '%')}%`;
    const words = cleanQuery.split(' ').filter(w => w.length > 0);

    const conditions: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const args: any[] = [];

    args.push(searchTerm, searchTerm, looseQuery, searchTerm);
    args.push(userId);

    conditions.push(
        `a.name LIKE ?`,
        `a.artistName LIKE ?`,
        `a.slug LIKE ?`,
        `a.artistName || ' ' || a.name LIKE ?`,
        `a.name || ' ' || a.artistName LIKE ?`
    );
    args.push(searchTerm, searchTerm, searchTerm, looseQuery, looseQuery);

    // UPDATED REGEX: Added ç and Ç
    const specialCharsRegex = /[aeiouycszlnAEIOUYCSZLNćśąęłżźńžçĆŚĄĘŁŻŹŃŽÇ]/g;

    if (cleanQuery.length >= 3) {
        const forgivingPattern = cleanQuery.replace(specialCharsRegex, '_').replace(/\s+/g, '%');
        const forgivingQuery = `%${forgivingPattern}%`;
        
        conditions.push(
            `a.name LIKE ?`,
            `a.artistName LIKE ?`,
            `a.slug LIKE ?`,
            `a.artistName || ' ' || a.name LIKE ?`,
            `a.name || ' ' || a.artistName LIKE ?`
        );
        args.push(forgivingQuery, forgivingQuery, forgivingQuery, forgivingQuery, forgivingQuery);
    }

    const meaningfulWords = words.filter(w => w.length >= 3);
    if (meaningfulWords.length > 1) {
        const wordConditions = meaningfulWords.map(() => `(a.name LIKE ? OR a.artistName LIKE ? OR a.slug LIKE ?)`);
        conditions.push(`(${wordConditions.join(' AND ')})`);
        for (const word of meaningfulWords) {
            const w = `%${word.replace(specialCharsRegex, '_')}%`;
            args.push(w, w, w);
        }
    }

    const sql = `
        SELECT 
            COALESCE(c.name, a.name) as name, 
            COALESCE(c.artistName, a.artistName) as artistName, 
            COALESCE(c.slug, a.slug) as slug, 
            COALESCE(c.releaseYear, a.releaseYear) as releaseYear,
            MAX(r.score) as userScore,
            MAX(
                CASE 
                    WHEN a.name LIKE ? THEN 100
                    WHEN a.artistName LIKE ? THEN 90
                    WHEN a.artistName || ' ' || a.name LIKE ? THEN 80
                    WHEN a.slug LIKE ? THEN 70
                    ELSE 0
                END
            ) as matchScore
        FROM ratings r
        JOIN albums a ON r.albumId = a.slug
        LEFT JOIN albums c ON a.canonicalId = c.id
        WHERE r.userId = ? AND r.score > 0 AND (${conditions.join(' OR ')})
        GROUP BY COALESCE(c.id, a.id)
        ORDER BY matchScore DESC, userScore DESC, name ASC
        LIMIT 25
    `;

    const result = await db.execute({ sql, args });
    return result.rows as unknown as UserRatingSearchResult[];
}
//#endregion


//#region  User Rating Server Chart
/**
 * Retrieves the top rated albums on the server that a specific user HAS NOT rated yet.
 * Always computed live from the ratings table.
 */
export async function getTopUnratedAlbums(userId: string, options: {
    page?: number;
    limit?: number;
    days?: number;
    genre?: string;
}) {
    const { page = 1, limit = 20, days, genre } = options;
    const offset = (page - 1) * limit;

    const minRatings = genre ? 3 : MIN_RATINGS_TO_RANK;
    const { cte, args } = buildAlbumSumsCTE({ days, genre, minRatings });

    const sql = `
        ${cte},
        UserRatedAlbums AS (
            SELECT DISTINCT COALESCE(c.slug, a.slug) as canonical_slug
            FROM ratings r
            JOIN albums a ON r.albumId = a.slug
            LEFT JOIN albums c ON a.canonicalId = c.id
            WHERE r.userId = ?
        ),
        ${RANKED_CTE}
        SELECT 
            a.name, a.artistName, a.slug, a.coverArtUrl,
            r.ratingCount, r.avgScore, r.weightedScore, r.albumRank as serverRank
        FROM Ranked r
        JOIN albums a ON r.albumId = a.slug
        WHERE NOT EXISTS (SELECT 1 FROM UserRatedAlbums ura WHERE ura.canonical_slug = r.albumId)
        ORDER BY r.albumRank ASC, a.slug ASC
        LIMIT ? OFFSET ?
    `;

    args.push(userId, minRatings, limit, offset);
    const result = await db.execute({ sql, args });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return result.rows as any[];
}

//#region Artists

export async function searchArtists(query: string) {
    const cleanQuery = query.trim().replace(/\s+/g, '%');
    if (!cleanQuery) return[];
    
    const searchTerm = `%${cleanQuery}%`;

    const sql = `
        SELECT 
            MAX(a.artistName) as artistName,
            COUNT(DISTINCT COALESCE(a.canonicalId, a.id)) as albumCount
        FROM albums a
        WHERE a.artistName LIKE ?
        GROUP BY LOWER(a.artistName)
        ORDER BY albumCount DESC
        LIMIT 25
    `;

    const result = await db.execute({ sql, args: [searchTerm] });
    return result.rows as unknown as Array<{ artistName: string, albumCount: number }>;
}

export async function getArtistAlbums(artistName: string): Promise<ArtistAlbumStat[]> {
    const sql = `
        WITH TargetCanonicalSlugs AS (
            SELECT DISTINCT COALESCE(c.slug, a.slug) as canonical_slug,
                   COALESCE(c.name, a.name) as name,
                   COALESCE(c.releaseYear, a.releaseYear) as releaseYear
            FROM albums a
            LEFT JOIN albums c ON a.canonicalId = c.id
            WHERE a.artistName = ? COLLATE NOCASE
        ),
        TargetOriginalSlugs AS (
            SELECT a.slug as original_slug, tcs.canonical_slug
            FROM albums a
            JOIN albums c ON a.canonicalId = c.id
            JOIN TargetCanonicalSlugs tcs ON c.slug = tcs.canonical_slug
            UNION
            SELECT tcs.canonical_slug as original_slug, tcs.canonical_slug
            FROM TargetCanonicalSlugs tcs
        ),
        ArtistRatings AS (
            SELECT 
                tos.canonical_slug as albumId,
                r.userId,
                MAX(r.score) as score
            FROM ratings r
            JOIN TargetOriginalSlugs tos ON r.albumId = tos.original_slug
            WHERE r.score > 0
            GROUP BY tos.canonical_slug, r.userId
        ),
        AlbumSums AS (
            SELECT 
                ar.albumId,
                COUNT(ar.userId) as ratingCount,
                AVG(COALESCE(m.weighted, ar.score)) as avgScore,
                (SUM(COALESCE(m.weighted, ar.score)) + (${MIN_RATINGS_TO_RANK} * ${GLOBAL_AVG_SQL})) / (COUNT(ar.userId) + ${MIN_RATINGS_TO_RANK}) as weightedScore
            FROM ArtistRatings ar
            LEFT JOIN user_score_map m ON m.userId = ar.userId AND m.score = ar.score
            GROUP BY ar.albumId
        )
        SELECT 
            tcs.name,
            tcs.canonical_slug as slug,
            tcs.releaseYear,
            COALESCE(s.ratingCount, 0) as ratingCount,
            s.avgScore,
            s.weightedScore
        FROM TargetCanonicalSlugs tcs
        LEFT JOIN AlbumSums s ON tcs.canonical_slug = s.albumId
        ORDER BY 
            CASE WHEN tcs.releaseYear IS NULL THEN 0 ELSE 1 END,
            tcs.releaseYear ASC,
            tcs.name ASC
    `;

    const result = await db.execute({ sql, args: [artistName] });
    return result.rows as unknown as ArtistAlbumStat[];
}

//#endregion


/**
 * Retrieves the top rated albums with pagination and optional date/genre filtering.
 * Always computed live from the ratings table.
 */
export async function getTopAlbums(options: {
    page?: number;
    limit?: number;
    days?: number;
    genre?: string;
}) {
    const { page = 1, limit = 20, days, genre } = options;
    const offset = (page - 1) * limit;

    const minRatings = genre ? 3 : MIN_RATINGS_TO_RANK;
    const { cte, args } = buildAlbumSumsCTE({ days, genre, minRatings });

    const sql = `
        ${cte}
        SELECT 
            a.name, a.artistName, a.slug, a.coverArtUrl,
            s.ratingCount, s.avgScore, s.weightedScore
        FROM AlbumSums s
        JOIN albums a ON s.albumId = a.slug
        WHERE s.ratingCount >= ?
        ORDER BY s.weightedScore DESC, s.ratingCount DESC, a.slug ASC
        LIMIT ? OFFSET ?
    `;

    args.push(minRatings, limit, offset);
    const result = await db.execute({ sql, args });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return result.rows as any[];
}

export async function getDonorAlbums(options: {
    page?: number;
    limit?: number;
    days?: number;
    genre?: string;
}) {
    const { page = 1, limit = 20, days, genre } = options;
    const offset = (page - 1) * limit;

    const minRatingsTarget = genre ? 3 : MIN_RATINGS_TO_RANK;
    const { cte, args } = buildAlbumSumsCTE({ days, genre, minRatings: minRatingsTarget });

    const sql = `
        ${cte}
        SELECT 
            a.name, a.artistName, a.slug, a.coverArtUrl,
            s.ratingCount, s.avgScore, s.weightedScore
        FROM AlbumSums s
        JOIN albums a ON s.albumId = a.slug
        WHERE s.ratingCount < ? AND s.ratingCount > 0
        ORDER BY s.ratingCount DESC, s.weightedScore DESC, a.slug ASC
        LIMIT ? OFFSET ?
    `;

    args.push(minRatingsTarget, limit, offset);

    const result = await db.execute({ sql, args });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return result.rows as any;
}


export async function getOrCreateAlbum(albumData: {
    name: string;
    artistName: string;
    mbid?: string | null;
    releaseYear?: string | null;
    userId: string;
}) {
    const slug = generateSlug(albumData.artistName, albumData.name, albumData.releaseYear);
    const baseSlug = generateSlug(albumData.artistName, albumData.name, null);
    
    try {
        const existing = await db.execute({
            sql: `SELECT * FROM albums WHERE slug = ?`,
            args: [slug]
        });

        if (existing.rows.length > 0) {
            const album = existing.rows[0];
            
            if (album.canonicalId) {
                const canonical = await db.execute({
                    sql: `SELECT * FROM albums WHERE id = ?`,
                    args: [album.canonicalId]
                });
                if (canonical.rows.length > 0) return canonical.rows[0];
            }

            if (!album.releaseYear) {
                const canonicalMatch = await db.execute({
                    sql: `
                        SELECT id, slug FROM albums 
                        WHERE slug LIKE ? 
                          AND releaseYear IS NOT NULL 
                          AND canonicalId IS NULL
                          AND id != ?
                        ORDER BY releaseYear ASC
                        LIMIT 1
                    `,
                    args: [`${baseSlug}-%`, album.id] 
                });

                if (canonicalMatch.rows.length > 0) {
                    const newCanonicalId = canonicalMatch.rows[0].id as number;
                    
                    await db.execute({
                        sql: `UPDATE albums SET canonicalId = ? WHERE id = ?`,
                        args: [newCanonicalId, album.id]
                    });
                    
                    const canonical = await db.execute({
                        sql: `SELECT * FROM albums WHERE id = ?`,
                        args: [newCanonicalId]
                    });
                    if (canonical.rows.length > 0) return canonical.rows[0];
                }
            } else {
                await db.execute({
                    sql: `
                        UPDATE albums 
                        SET canonicalId = ? 
                        WHERE slug = ? AND canonicalId IS NULL AND id != ?
                    `,
                    args: [album.id, baseSlug, album.id]
                });
            }

            return album;
        }

        let canonicalId: number | null = null;
        let canonicalSlug: string | null = null;

        if (!albumData.releaseYear) {
            const canonicalMatch = await db.execute({
                sql: `
                    SELECT id, slug FROM albums 
                    WHERE slug LIKE ? 
                      AND releaseYear IS NOT NULL 
                      AND canonicalId IS NULL
                    ORDER BY releaseYear ASC
                    LIMIT 1
                `,
                args: [`${baseSlug}-%`] 
            });

            if (canonicalMatch.rows.length > 0) {
                canonicalId = canonicalMatch.rows[0].id as number;
                canonicalSlug = canonicalMatch.rows[0].slug as string;
            }
        }

        const result = await db.execute({
            sql: `
                INSERT INTO albums (mbid, name, artistName, slug, releaseYear, fromUser, canonicalId, createdAt)
                VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(slug) DO UPDATE SET 
                    mbid = COALESCE(albums.mbid, excluded.mbid),
                    releaseYear = COALESCE(albums.releaseYear, excluded.releaseYear)
                RETURNING *
            `,
            args:[
                albumData.mbid || null, 
                albumData.name, 
                albumData.artistName, 
                slug, 
                albumData.releaseYear || null,
                albumData.userId,
                canonicalId
            ]
        });

        const savedAlbum = result.rows[0];

        if (savedAlbum.releaseYear && !canonicalId) {
            await db.execute({
                sql: `
                    UPDATE albums 
                    SET canonicalId = ? 
                    WHERE slug = ? AND canonicalId IS NULL AND id != ?
                `,
                args:[savedAlbum.id, baseSlug, savedAlbum.id]
            });
        }

        if (canonicalSlug) {
            const canonical = await db.execute({
                sql: `SELECT * FROM albums WHERE slug = ?`,
                args: [canonicalSlug]
            });
            if (canonical.rows.length > 0) return canonical.rows[0];
        }

        return savedAlbum;
    } catch (e) {
        console.error("Error in getOrCreateAlbum:", e);
        return null;
    }
}


export async function getAlbumById(id: number) {
    const sql = `SELECT * FROM albums WHERE id = ?`;
    const result = await db.execute({ sql, args: [id] });
    return result.rows.length > 0 ? result.rows[0] : null;
}

export async function syncAlbumCover(artistName: string, albumName: string, coverUrl: string, userId: string, releaseYear?: string | null) {
    const slug = generateSlug(artistName, albumName, releaseYear);

    try {
        await db.execute({
            sql: `
                INSERT INTO albums (name, artistName, slug, coverArtUrl, fromUser, createdAt)
                VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(slug) DO UPDATE SET 
                    coverArtUrl = COALESCE(albums.coverArtUrl, excluded.coverArtUrl)
            `,
            args:[albumName, artistName, slug, coverUrl, userId]
        });
    } catch (e) {
        console.error("Error syncing album cover:", e);
    }
}

export async function getAlbumWithStats(slug: string): Promise<AlbumStats | null> {
    const { cte, args } = buildAlbumSumsCTE({ minRatings: MIN_RATINGS_TO_RANK });

    const sql = `
        ${cte},
        TargetAlbum AS (
            SELECT COALESCE(c.slug, a.slug) as target_slug
            FROM albums a
            LEFT JOIN albums c ON a.canonicalId = c.id
            WHERE a.slug = ? OR (LENGTH(?) >= 95 AND a.slug LIKE ?)
            LIMIT 1
        ),
        ${RANKED_CTE}
        SELECT 
            a.id, a.name, a.artistName, a.slug, a.mbid, a.releaseYear, a.coverArtUrl,
            s.avgScore, s.weightedScore, s.ratingCount, r.albumRank as rank
        FROM albums a
        JOIN TargetAlbum t ON a.slug = t.target_slug
        LEFT JOIN AlbumSums s ON a.slug = s.albumId
        LEFT JOIN Ranked r ON a.slug = r.albumId
    `;
    args.push(slug, slug, slug + '%', MIN_RATINGS_TO_RANK);

    const result = await db.execute({ sql, args });
    if (result.rows.length === 0) return null;
    return result.rows[0] as unknown as AlbumStats;
}

export async function searchAlbums(query: string, legacySearch: boolean = false) {
    const cleanQuery = query.trim().replace(/\s+/g, ' ');
    if (!cleanQuery) return [];
    
    const searchTerm = `%${cleanQuery}%`;
    const looseQuery = `%${cleanQuery.replace(/\s+/g, '%')}%`;
    const words = cleanQuery.split(' ').filter(w => w.length > 0);

    const conditions: string[] = [];
    const args: string[] = [];

    args.push(searchTerm, searchTerm, looseQuery, searchTerm);

    conditions.push(
        `a.name LIKE ?`,
        `a.artistName LIKE ?`,
        `a.slug LIKE ?`,
        `a.artistName || ' ' || a.name LIKE ?`,
        `a.name || ' ' || a.artistName LIKE ?`
    );
    args.push(searchTerm, searchTerm, searchTerm, looseQuery, looseQuery);

    // UPDATED REGEX: Added ç and Ç
    const specialCharsRegex = /[aeiouycszlnAEIOUYCSZLNćśąęłżźńžçĆŚĄĘŁŻŹŃŽÇ]/g;

    if (cleanQuery.length >= 3) {
        const forgivingPattern = cleanQuery.replace(specialCharsRegex, '_').replace(/\s+/g, '%');
        const forgivingQuery = `%${forgivingPattern}%`;
        
        conditions.push(
            `a.name LIKE ?`,
            `a.artistName LIKE ?`,
            `a.slug LIKE ?`,
            `a.artistName || ' ' || a.name LIKE ?`,
            `a.name || ' ' || a.artistName LIKE ?`
        );
        args.push(forgivingQuery, forgivingQuery, forgivingQuery, forgivingQuery, forgivingQuery);
    }

    const meaningfulWords = words.filter(w => w.length >= 3);
    if (meaningfulWords.length > 1) {
        const wordConditions = meaningfulWords.map(() => `(a.name LIKE ? OR a.artistName LIKE ? OR a.slug LIKE ?)`);
        conditions.push(`(${wordConditions.join(' AND ')})`);
        for (const word of meaningfulWords) {
            const w = `%${word.replace(specialCharsRegex, '_')}%`;
            args.push(w, w, w);
        }
    }

    const sql = `
        SELECT 
            COALESCE(c.name, a.name) as name, 
            COALESCE(c.artistName, a.artistName) as artistName, 
            COALESCE(c.slug, a.slug) as slug, 
            COALESCE(c.releaseYear, a.releaseYear) as releaseYear,
            MAX(
                CASE 
                    WHEN a.name LIKE ? THEN 100
                    WHEN a.artistName LIKE ? THEN 90
                    WHEN a.artistName || ' ' || a.name LIKE ? THEN 80
                    WHEN a.slug LIKE ? THEN 70
                    ELSE 0
                END
            ) as matchScore
        FROM albums a
        LEFT JOIN albums c ON a.canonicalId = c.id
        WHERE ${conditions.join(' OR ')}
        GROUP BY COALESCE(c.id, a.id)
        ORDER BY matchScore DESC, name ASC
        LIMIT 100
    `;

    const result = await db.execute({ sql, args });
    let rows = result.rows as unknown as Array<{ name: string, artistName: string, slug: string, releaseYear: string | null }>;

    if (!legacySearch) {
        const albumsWithYear = rows.filter(r => r.releaseYear != null && r.releaseYear.trim() !== '' && r.releaseYear !== '0');
        if (albumsWithYear.length > 0) {
            rows = albumsWithYear;
        }
    }

    return rows.slice(0, 25);
}

export async function updateAlbumCoverArt(slug: string, url: string) {
    await db.execute({
        sql: `UPDATE albums SET coverArtUrl = ? WHERE slug = ?`,
        args:[url, slug]
    });
}

export async function getAlbumRatings(slug: string): Promise<UserRating[]> {
    const sql = `
        WITH TargetAlbum AS (
            SELECT COALESCE(c.slug, a.slug) as target_slug
            FROM albums a
            LEFT JOIN albums c ON a.canonicalId = c.id
            WHERE a.slug = ? OR (LENGTH(?) >= 95 AND a.slug LIKE ?)
            LIMIT 1
        ),
        CanonicalAlbums AS (
            SELECT a.slug as original_slug, COALESCE(c.slug, a.slug) as canonical_slug
            FROM albums a
            LEFT JOIN albums c ON a.canonicalId = c.id
        )
        SELECT 
            r.userId, 
            MAX(r.score) as score, 
            MAX(r.updatedAt) as updatedAt
        FROM ratings r
        JOIN CanonicalAlbums ca ON r.albumId = ca.original_slug
        JOIN TargetAlbum t ON ca.canonical_slug = t.target_slug
        WHERE r.score >= 0 -- CHANGED: Allow 0 scores to be returned for the embed
        GROUP BY r.userId
        ORDER BY score DESC -- Archival ratings (0) will neatly drop to the very bottom
    `;
    
    const result = await db.execute({ sql, args: [slug, slug, slug + '%'] });
    return result.rows as unknown as UserRating[];
}

export async function canonizeAlbum(targetSlug: string, canonSlug: string): Promise<{ success: boolean; message: string }> {
    if (targetSlug === canonSlug) {
        return { success: false, message: "Target and canonical slugs cannot be the same." };
    }

    try {
        const canonRes = await db.execute({
            sql: `SELECT id, canonicalId FROM albums WHERE slug = ?`,
            args: [canonSlug]
        });
        
        if (canonRes.rows.length === 0) {
            return { success: false, message: `Canonical album \`${canonSlug}\` not found in the database.` };
        }
        
        const canonId = (canonRes.rows[0].canonicalId || canonRes.rows[0].id) as number;

        const targetRes = await db.execute({
            sql: `SELECT id, canonicalId FROM albums WHERE slug = ?`,
            args: [targetSlug]
        });
        
        if (targetRes.rows.length === 0) {
            return { success: false, message: `Target album \`${targetSlug}\` not found in the database.` };
        }
        
        const targetId = targetRes.rows[0].id as number;

        if (canonId === targetId || canonId === targetRes.rows[0].canonicalId) {
            return { success: false, message: "These slugs already resolve to the same canonical album." };
        }

        await db.execute({
            sql: `UPDATE albums SET canonicalId = ? WHERE id = ?`,
            args: [canonId, targetId]
        });

        await db.execute({
            sql: `UPDATE albums SET canonicalId = ? WHERE canonicalId = ?`,
            args: [canonId, targetId]
        });

        return { success: true, message: `Successfully linked \`${targetSlug}\` to canonical album \`${canonSlug}\`.` };
    } catch (error) {
        console.error("Error in canonizeAlbum:", error);
        return { success: false, message: "A database error occurred while trying to canonize the album." };
    }
}

export async function canonizeAlbumById(targetId: number, canonId: number): Promise<{ success: boolean; message: string }> {
    if (targetId === canonId) {
        return { success: false, message: "Target and canonical IDs cannot be the same." };
    }

    try {
        const canonRes = await db.execute({
            sql: `SELECT id, canonicalId FROM albums WHERE id = ?`,
            args: [canonId]
        });
        
        if (canonRes.rows.length === 0) {
            return { success: false, message: `Canonical album ID \`${canonId}\` not found in the database.` };
        }
        
        const resolvedCanonId = (canonRes.rows[0].canonicalId || canonRes.rows[0].id) as number;

        const targetRes = await db.execute({
            sql: `SELECT id, canonicalId FROM albums WHERE id = ?`,
            args:[targetId]
        });
        
        if (targetRes.rows.length === 0) {
            return { success: false, message: `Target album ID \`${targetId}\` not found in the database.` };
        }

        if (resolvedCanonId === targetId || resolvedCanonId === targetRes.rows[0].canonicalId) {
            return { success: false, message: "These IDs already resolve to the same canonical album." };
        }

        await db.execute({
            sql: `UPDATE albums SET canonicalId = ? WHERE id = ?`,
            args: [resolvedCanonId, targetId]
        });

        await db.execute({
            sql: `UPDATE albums SET canonicalId = ? WHERE canonicalId = ?`,
            args:[resolvedCanonId, targetId]
        });

        return { success: true, message: `Successfully linked album ID \`${targetId}\` to canonical album ID \`${canonId}\`.` };
    } catch (error) {
        console.error("Error in canonizeAlbumById:", error);
        return { success: false, message: "A database error occurred while trying to canonize the album." };
    }
}

export async function getRandomTopUnhighlightedAlbum(topLimit: number): Promise<string | null> {
    try {
        const { cte, args } = buildAlbumSumsCTE({ minRatings: MIN_RATINGS_TO_RANK });

        const sql = `
            ${cte},
            ${RANKED_CTE},
            EligibleTopAlbums AS (
                SELECT r.albumId as slug
                FROM Ranked r
                JOIN albums a ON a.slug = r.albumId
                WHERE a.albumHighlight IS NULL
                ORDER BY r.albumRank ASC
                LIMIT ?
            )
            SELECT slug FROM EligibleTopAlbums ORDER BY RANDOM() LIMIT 1;
        `;
        args.push(MIN_RATINGS_TO_RANK, topLimit);
        const result = await db.execute({ sql, args });

        if (result.rows.length === 0) {
            console.warn("[DB] getRandomTopUnhighlightedAlbum found no eligible albums matching the criteria.");
            return null;
        }
        return result.rows[0].slug as string;

    } catch (e) {
        console.error("[DB] FATAL ERROR in getRandomTopUnhighlightedAlbum:", e);
        throw e;
    }
}

export async function markAlbumAsHighlighted(slug: string) {
    await db.execute({
        sql: `UPDATE albums SET albumHighlight = CURRENT_TIMESTAMP WHERE slug = ?`,
        args: [slug]
    });
}

//#region Helper Methods
function normalizeString(str: string): string {
    const normalized = str.toLowerCase().replace(/[\s\p{P}]/gu, '');
    return normalized === '' ? str.toLowerCase().replace(/\s/g, '') : normalized;
}

function getBaseName(albumName: string): string {
    const base = albumName
        .replace(/\s*[\(\[].*?(remaster|edition|deluxe|version|anniversary|expanded).*?[\)\]]/gi, '')
        .replace(/\s*-.*?(remaster|edition|deluxe|version|anniversary|expanded).*$/gi, '')
        .trim();

    return base === '' ? albumName : base;
}

export function generateSlug(artistName: string, albumName: string, releaseYear?: string | null): string {
    const artistPart = normalizeString(artistName);
    const albumPart = normalizeString(getBaseName(albumName));

    const yearPart = (releaseYear && releaseYear !== "0" && releaseYear.length === 4) 
        ? `-${releaseYear}` 
        : '';
    
    return `${artistPart}-${albumPart}${yearPart}`;
}
//#endregion