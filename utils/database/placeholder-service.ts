// utils/database/placeholder-service.ts
import { db } from '@/utils/db';

/**
 * Placeholder images live in their own tables (NOT on `users`) so that the many
 * `SELECT * FROM users` queries in the bot never drag image data along.
 * Image bytes are only read when an album-art lookup actually fails.
 */

export const MAX_PLACEHOLDER_BYTES = 1024 * 1024; // 1 MB
const DEFAULT_ASSET_NAME = 'default_placeholder';
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;

export interface PlaceholderImage {
  buffer: Buffer;
  mimeType: string;
  /** Attachment filename, e.g. "placeholder.png" (used for attachment:// URLs) */
  filename: string;
  /** Used in embed footers, mirrors CoverImage.source */
  source: 'Placeholder';
  kind: 'user' | 'default';
}

//#region Helpers

function toBuffer(value: unknown): Buffer | null {
  if (value == null) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

/** Detects the real image type from magic bytes (never trust a filename/content-type). */
export function detectImageType(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return { mime: 'image/png', ext: 'png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.toString('ascii', 0, 3) === 'GIF') return { mime: 'image/gif', ext: 'gif' };
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

function extFromMime(mime: string): string {
  switch (mime) {
    case 'image/jpeg': return 'jpg';
    case 'image/gif': return 'gif';
    case 'image/webp': return 'webp';
    default: return 'png';
  }
}

function build(buffer: Buffer, mimeType: string, kind: 'user' | 'default'): PlaceholderImage {
  return {
    buffer,
    mimeType,
    filename: `placeholder.${extFromMime(mimeType)}`,
    source: 'Placeholder',
    kind,
  };
}

export type ValidateResult =
  | { ok: true; buffer: Buffer; mime: string }
  | { ok: false; error: string };

export function validatePlaceholderBuffer(buffer: Buffer): ValidateResult {
  if (buffer.length === 0) return { ok: false, error: 'The image is empty.' };
  if (buffer.length > MAX_PLACEHOLDER_BYTES) {
    return {
      ok: false,
      error: `Image is too large (max ${Math.round(MAX_PLACEHOLDER_BYTES / 1024)} KB).`,
    };
  }
  const type = detectImageType(buffer);
  if (!type) return { ok: false, error: 'Unsupported image type. Use PNG, JPEG, GIF or WebP.' };
  return { ok: true, buffer, mime: type.mime };
}

/** Downloads an image (e.g. a Discord attachment URL) with a hard size cap. */
export async function downloadImage(url: string): Promise<ValidateResult> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { ok: false, error: `Could not download the image (HTTP ${res.status}).` };

    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MAX_PLACEHOLDER_BYTES) {
      return { ok: false, error: `Image is too large (max ${Math.round(MAX_PLACEHOLDER_BYTES / 1024)} KB).` };
    }
    return validatePlaceholderBuffer(Buffer.from(await res.arrayBuffer()));
  } catch (error) {
    console.error('[Placeholder] Download failed:', error);
    return { ok: false, error: 'Could not download the image.' };
  }
}

//#endregion

//#region Reads (only called when album art is missing)

let defaultCache: { value: PlaceholderImage; expiresAt: number } | null = null;

export async function getDefaultPlaceholder(): Promise<PlaceholderImage | null> {
  if (defaultCache && defaultCache.expiresAt > Date.now()) return defaultCache.value;

  try {
    const result = await db.execute({
      sql: 'SELECT mimeType, data FROM assets WHERE name = ?',
      args: [DEFAULT_ASSET_NAME],
    });
    const row = result.rows[0];
    const buffer = toBuffer(row?.data);
    if (!row || !buffer) return null;

    const value = build(buffer, String(row.mimeType), 'default');
    defaultCache = { value, expiresAt: Date.now() + DEFAULT_CACHE_TTL_MS };
    return value;
  } catch (error) {
    console.error('[DB Error] Fetching default placeholder:', error);
    return null;
  }
}

/** The user's own custom placeholder only (no fallback). Handy for /profile. */
export async function getUserPlaceholder(discordUserId: string): Promise<PlaceholderImage | null> {
  try {
    const result = await db.execute({
      sql: 'SELECT mimeType, data FROM user_placeholders WHERE userDiscordId = ?',
      args: [discordUserId],
    });
    const row = result.rows[0];
    const buffer = toBuffer(row?.data);
    if (!row || !buffer) return null;
    return build(buffer, String(row.mimeType), 'user');
  } catch (error) {
    console.error(`[DB Error] Fetching placeholder for ${discordUserId}:`, error);
    return null;
  }
}

/** Cheap existence check that doesn't load the image. */
export async function userHasPlaceholder(discordUserId: string): Promise<boolean> {
  try {
    const result = await db.execute({
      sql: 'SELECT 1 FROM user_placeholders WHERE userDiscordId = ? LIMIT 1',
      args: [discordUserId],
    });
    return result.rows.length > 0;
  } catch {
    return false;
  }
}

/** User's custom placeholder, else the default, else null. */
export async function resolvePlaceholder(discordUserId: string): Promise<PlaceholderImage | null> {
  return (await getUserPlaceholder(discordUserId)) ?? (await getDefaultPlaceholder());
}

//#endregion

//#region Writes

export async function setUserPlaceholder(
  discordUserId: string,
  buffer: Buffer
): Promise<{ ok: true } | { ok: false; error: string }> {
  const check = validatePlaceholderBuffer(buffer);
  if (!check.ok) return check;
  try {
    await db.execute({
      sql: `INSERT INTO user_placeholders (userDiscordId, mimeType, data, updatedAt)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(userDiscordId) DO UPDATE SET
              mimeType = excluded.mimeType,
              data = excluded.data,
              updatedAt = CURRENT_TIMESTAMP`,
      args: [discordUserId, check.mime, check.buffer],
    });
    return { ok: true };
  } catch (error) {
    console.error(`[DB Error] Saving placeholder for ${discordUserId}:`, error);
    return { ok: false, error: 'Database error while saving the image.' };
  }
}

export async function clearUserPlaceholder(discordUserId: string): Promise<void> {
  try {
    await db.execute({
      sql: 'DELETE FROM user_placeholders WHERE userDiscordId = ?',
      args: [discordUserId],
    });
  } catch (error) {
    console.error(`[DB Error] Clearing placeholder for ${discordUserId}:`, error);
  }
}

export async function setDefaultPlaceholder(
  buffer: Buffer
): Promise<{ ok: true } | { ok: false; error: string }> {
  const check = validatePlaceholderBuffer(buffer);
  if (!check.ok) return check;
  try {
    await db.execute({
      sql: `INSERT INTO assets (name, mimeType, data, updatedAt)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(name) DO UPDATE SET
              mimeType = excluded.mimeType,
              data = excluded.data,
              updatedAt = CURRENT_TIMESTAMP`,
      args: [DEFAULT_ASSET_NAME, check.mime, check.buffer],
    });
    defaultCache = null;
    return { ok: true };
  } catch (error) {
    console.error('[DB Error] Saving default placeholder:', error);
    return { ok: false, error: 'Database error while saving the image.' };
  }
}

//#endregion
