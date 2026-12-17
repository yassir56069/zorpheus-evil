.timer on
.headers on

-- Table sizes and existing indexes
SELECT COUNT(*) AS ratings FROM ratings;
SELECT COUNT(*) AS albums FROM albums;
.indexes ratings
.indexes albums
.indexes album_genres

-- 1) BASELINE: exactly what /top-albums runs (live CTE, no filters)
WITH CombinedRatings AS (
    SELECT COALESCE(c.slug, a.slug) AS albumId, r.userId,
           MAX(r.score) AS score, MAX(r.updatedAt) AS lastRated
    FROM ratings r
    JOIN albums a ON r.albumId = a.slug
    LEFT JOIN albums c ON a.canonicalId = c.id
    WHERE r.score > 0
    GROUP BY COALESCE(c.slug, a.slug), r.userId
),
AlbumSums AS (
    SELECT albumId, COUNT(userId) AS ratingCount, AVG(score) AS avgScore,
           (SUM(score) + (5 * COALESCE((SELECT AVG(score) FROM ratings WHERE score > 0), 7.0))) / (COUNT(userId) + 5) AS weightedScore,
           MAX(lastRated) AS mostRecentRating
    FROM CombinedRatings
    GROUP BY albumId
)
SELECT a.slug, s.ratingCount, s.weightedScore
FROM AlbumSums s
JOIN albums a ON s.albumId = a.slug
ORDER BY s.weightedScore DESC, s.ratingCount DESC, a.slug ASC
LIMIT 6;

-- 2) Same plus the NEW "unrated" filter. Replace YOUR_DISCORD_ID before running.
WITH CombinedRatings AS (
    SELECT COALESCE(c.slug, a.slug) AS albumId, r.userId,
           MAX(r.score) AS score, MAX(r.updatedAt) AS lastRated
    FROM ratings r
    JOIN albums a ON r.albumId = a.slug
    LEFT JOIN albums c ON a.canonicalId = c.id
    WHERE r.score > 0
    GROUP BY COALESCE(c.slug, a.slug), r.userId
),
AlbumSums AS (
    SELECT albumId, COUNT(userId) AS ratingCount, AVG(score) AS avgScore,
           (SUM(score) + (5 * COALESCE((SELECT AVG(score) FROM ratings WHERE score > 0), 7.0))) / (COUNT(userId) + 5) AS weightedScore,
           MAX(lastRated) AS mostRecentRating
    FROM CombinedRatings
    GROUP BY albumId
)
SELECT a.slug, s.ratingCount, s.weightedScore
FROM AlbumSums s
JOIN albums a ON s.albumId = a.slug
WHERE a.slug NOT IN (
    SELECT COALESCE(c.slug, o.slug)
    FROM ratings r
    JOIN albums o ON r.albumId = o.slug
    LEFT JOIN albums c ON o.canonicalId = c.id
    WHERE r.userId = 'YOUR_DISCORD_ID'
)
ORDER BY s.weightedScore DESC, s.ratingCount DESC, a.slug ASC
LIMIT 6;

-- 3) Query plan of the baseline (look for SCAN vs SEARCH ... USING INDEX, and AUTOMATIC INDEX)
EXPLAIN QUERY PLAN
WITH CombinedRatings AS (
    SELECT COALESCE(c.slug, a.slug) AS albumId, r.userId,
           MAX(r.score) AS score, MAX(r.updatedAt) AS lastRated
    FROM ratings r
    JOIN albums a ON r.albumId = a.slug
    LEFT JOIN albums c ON a.canonicalId = c.id
    WHERE r.score > 0
    GROUP BY COALESCE(c.slug, a.slug), r.userId
)
SELECT albumId, COUNT(userId) FROM CombinedRatings GROUP BY albumId;
