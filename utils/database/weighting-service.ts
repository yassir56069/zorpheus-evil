import { db } from '@/utils/db';

const MIN = 1;
const MAX = 10;
const ZMAX = 2.5;          // z-score that maps to the scale's extremes
const STRENGTH_K = 40;     // ratings needed for ~50% normalization strength
const MAX_STRENGTH = 0.9;  // never fully discard a user's raw scale

// Inverse normal CDF (Acklam's approximation)
function probit(p: number): number {
    const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
    const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
    const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
    const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
    const plow = 0.02425;

    if (p < plow) {
        const q = Math.sqrt(-2 * Math.log(p));
        return (((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1);
    }
    if (p > 1 - plow) {
        const q = Math.sqrt(-2 * Math.log(1 - p));
        return -(((((c[0]*q+c[1])*q+c[2])*q+c[3])*q+c[4])*q+c[5]) / ((((d[0]*q+d[1])*q+d[2])*q+d[3])*q+1);
    }
    const q = p - 0.5, r = q * q;
    return (((((a[0]*r+a[1])*r+a[2])*r+a[3])*r+a[4])*r+a[5])*q / (((((b[0]*r+b[1])*r+b[2])*r+b[3])*r+b[4])*r+1);
}

/** counts: score -> number of ratings. Returns score -> weighted value. */
export function buildScoreMap(counts: Map<number, number>, target: number): Map<number, number> {
    const scores = [...counts.keys()].sort((a, b) => a - b);
    const n = scores.reduce((s, k) => s + counts.get(k)!, 0);
    const result = new Map<number, number>();
    if (n === 0) return result;

    const strength =
        Math.min(MAX_STRENGTH, n / (n + STRENGTH_K)) *
        Math.min(1, (scores.length - 1) / 2); // 1 distinct score -> 0, 2 -> 0.5, 3+ -> 1

    let below = 0;
    for (const s of scores) {
        const c = counts.get(s)!;
        const p = (below + c / 2) / n; // mid-rank percentile
        below += c;

        const z = Math.max(-ZMAX, Math.min(ZMAX, probit(p)));
        const normalized = z >= 0
            ? target + (z / ZMAX) * (MAX - target)
            : target + (z / ZMAX) * (target - MIN);

        result.set(s, s + strength * (normalized - s));
    }
    return result;
}

export async function getTargetAverage(): Promise<number> {
    const r = await db.execute({ sql: `SELECT value FROM system_stats WHERE key = 'target_rating_avg'`, args: [] });
    return (r.rows[0]?.value as number) ?? 6;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapStatements(userId: string, map: Map<number, number>): any[] {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stmts: any[] = [{ sql: `DELETE FROM user_score_map WHERE userId = ?`, args: [userId] }];
    for (const [score, weighted] of map) {
        stmts.push({
            sql: `INSERT INTO user_score_map (userId, score, weighted) VALUES (?, ?, ?)`,
            args: [userId, score, weighted],
        });
    }
    return stmts;
}

/**
 * Cheap: call after every rating change.
 * Only score > 0 counts: 0 is the archival "unrated" marker used elsewhere in the
 * codebase and would distort the user's distribution.
 */
export async function recomputeUserMap(userId: string, target?: number) {
    const t = target ?? await getTargetAverage();
    const r = await db.execute({
        sql: `SELECT score, COUNT(*) AS count FROM ratings WHERE userId = ? AND score > 0 GROUP BY score`,
        args: [userId],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const counts = new Map<number, number>(r.rows.map((row: any) => [Number(row.score), Number(row.count)]));
    await db.batch(mapStatements(userId, buildScoreMap(counts, t)), "write");
}

/** Run once to backfill, after bulk changes, or when the target average changes. */
export async function recomputeAllUsers(target?: number) {
    const t = target ?? await getTargetAverage();
    const r = await db.execute({
        sql: `SELECT userId, score, COUNT(*) AS count FROM ratings WHERE score > 0 GROUP BY userId, score`,
        args: [],
    });

    const byUser = new Map<string, Map<number, number>>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const row of r.rows as any[]) {
        if (!byUser.has(row.userId)) byUser.set(row.userId, new Map());
        byUser.get(row.userId)!.set(Number(row.score), Number(row.count));
    }

    const userIds = [...byUser.keys()];
    const USERS_PER_BATCH = 20;
    for (let i = 0; i < userIds.length; i += USERS_PER_BATCH) {
        const stmts = userIds
            .slice(i, i + USERS_PER_BATCH)
            .flatMap(u => mapStatements(u, buildScoreMap(byUser.get(u)!, t)));
        await db.batch(stmts, "write");
    }
}

/** Admin command: change the global average. */
export async function setTargetAverage(newTarget: number) {
    await db.execute({
        sql: `INSERT INTO system_stats (key, value, updatedAt) VALUES ('target_rating_avg', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = CURRENT_TIMESTAMP`,
        args: [newTarget],
    });
    await recomputeAllUsers(newTarget);
}
