// app/commands/chart.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataStringOption,
  APIApplicationCommandInteractionDataBooleanOption,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import sharp, { type OverlayOptions } from 'sharp';
import path from 'path';
import { createCanvas, registerFont } from 'canvas';
import { getUserLastFM, getAllLastFMUsers } from '@/utils/database/user-service';
import { waitUntil } from '@/utils/background';

//#region Config / memory guards

// Hard caps so a single chart can never balloon past a few tens of MB.
const MAX_GRID_DIM = 10; // up to 10x10
const MAX_TILES = 100;
const COVER_FETCH_CONCURRENCY = 6; // parallel cover downloads
const LASTFM_FETCH_CONCURRENCY = 4; // parallel Last.fm calls (server chart)
const COVER_TIMEOUT_MS = 8000;
const MAX_COVER_BYTES = 3 * 1024 * 1024; // refuse absurd "covers"
const MAX_QUEUED_RENDERS = 3; // renders waiting behind the active one
const MAX_UPLOAD_BYTES = 9 * 1024 * 1024; // Discord default upload cap is 10MB
const GREY_PLACEHOLDER_ID = '2a96cbd8b46e442fc41c2b86b821562f';

// libvips: don't keep decoded images cached, and don't spin up extra threads/buffers.
// (These are process-wide settings, so they also apply to any other command using sharp.)
sharp.cache(false);
sharp.concurrency(1);

//#endregion

//#region Fonts

try {
  registerFont(path.join(process.cwd(), 'public', 'fonts', 'cour.ttf'), { family: 'Courier New' });
  registerFont(path.join(process.cwd(), 'public', 'fonts', 'NotoSansJP-Bold.ttf'), {
    family: 'Noto Sans JP',
  });
} catch (error) {
  console.error(
    "CRITICAL: Could not register fonts. Make sure 'cour.ttf' and 'NotoSansJP-Bold.ttf' exist in public/fonts/ and are copied into the Docker image.",
    error
  );
}

//#endregion

//#region Types

type Album = {
  name: string;
  artist: { name: string };
  image: { '#text': string; size: string }[];
  playcount: number | string;
};

type ChartOptions = {
  gridWidth: number;
  gridHeight: number;
  displayStyle: string; // 'no_names' | 'under' | 'topster'
  period: string;
  filterRemastered: boolean;
  filterGreys: boolean;
};

type ChartResult =
  | { errorContent: string }
  | { errorContent?: undefined; buffer: Buffer; filename: string; content: string };

const PERIOD_DISPLAY_NAMES: Record<string, string> = {
  '7day': 'Last 7 Days',
  '1month': 'Last Month',
  '3month': 'Last 3 Months',
  '6month': 'Last 6 Months',
  '12month': 'Last Year',
  overall: 'All Time',
};

//#endregion

//#region Album filtering helpers (unchanged logic)

function isGreyImage(album: Album): boolean {
  const imageUrl =
    album.image.find((img) => img.size === 'extralarge')?.['#text'] ||
    album.image.find((img) => img.size === 'large')?.['#text'] ||
    '';
  return !imageUrl || imageUrl.trim() === '' || imageUrl.includes(`/${GREY_PLACEHOLDER_ID}.png`);
}

function normalizeString(str: string): string {
  const normalized = str.toLowerCase().replace(/[\s\p{P}]/gu, '');
  return normalized === '' ? str.toLowerCase().replace(/\s/g, '') : normalized;
}

function getBaseName(albumName: string): string {
  const base = albumName
    .replace(/\s*[(\[].*?remaster.*?[)\]]/gi, '')
    .replace(/\s*-.*?remaster.*/gi, '')
    .replace(/\s*[(\[].*?[)\]]/g, '')
    .replace(/\s*-.*$/, '')
    .trim();
  return base === '' ? albumName : base;
}

function isBetterVersion(current: Album, incoming: Album): boolean {
  const currentIsRemaster = current.name.toLowerCase().includes('remaster');
  const incomingIsRemaster = incoming.name.toLowerCase().includes('remaster');
  if (currentIsRemaster && !incomingIsRemaster) return true;
  if (!currentIsRemaster && !incomingIsRemaster) {
    return incoming.name.length < current.name.length;
  }
  return false;
}

function albumKey(album: Album, filterRemastered: boolean): string {
  const artistPart = normalizeString(album.artist.name);
  const baseName = filterRemastered ? getBaseName(album.name) : album.name;
  return `${artistPart}-${normalizeString(baseName)}`;
}

function getCoverUrl(album: Album): string | null {
  if (isGreyImage(album)) return null;
  return (
    album.image.find((img) => img.size === 'extralarge')?.['#text'] ||
    album.image.find((img) => img.size === 'large')?.['#text'] ||
    null
  );
}

//#endregion

//#region Concurrency helpers

/** Run `fn` over `items` with at most `limit` in flight. `fn` must not throw. */
async function mapPool<T>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

class ChartBusyError extends Error {}

// Only one compose/encode step runs at a time; a few can wait, the rest are rejected.
let renderChain: Promise<unknown> = Promise.resolve();
let renderWaiting = 0;

async function withRenderLock<T>(fn: () => Promise<T>): Promise<T> {
  if (renderWaiting >= MAX_QUEUED_RENDERS) throw new ChartBusyError();
  renderWaiting++;
  const run = renderChain.then(fn);
  renderChain = run.catch(() => {});
  try {
    return await run;
  } finally {
    renderWaiting--;
  }
}

//#endregion

//#region Last.fm + image fetching

async function fetchTopAlbums(username: string, period: string, limit: number): Promise<Album[]> {
  const url = new URL('https://ws.audioscrobbler.com/2.0/');
  url.searchParams.set('method', 'user.gettopalbums');
  url.searchParams.set('user', username);
  url.searchParams.set('period', period);
  url.searchParams.set('api_key', process.env.LASTFM_API_KEY ?? '');
  url.searchParams.set('format', 'json');
  url.searchParams.set('limit', String(limit));

  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  const data = await res.json();
  if (data.error || !Array.isArray(data.topalbums?.album)) {
    throw new Error(`Last.fm API error${data.message ? `: ${data.message}` : ''}`);
  }
  return data.topalbums.album as Album[];
}

async function fetchCoverBuffer(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(COVER_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_COVER_BYTES) throw new Error(`Cover too large (${declared} bytes)`);

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_COVER_BYTES) throw new Error(`Cover too large (${buf.length} bytes)`);
  return buf;
}

const placeholderCache = new Map<number, Buffer>();

async function getPlaceholderTile(size: number): Promise<Buffer> {
  let tile = placeholderCache.get(size);
  if (!tile) {
    tile = await sharp({
      create: { width: size, height: size, channels: 3, background: { r: 50, g: 50, b: 50 } },
    })
      .jpeg()
      .toBuffer();
    placeholderCache.set(size, tile);
  }
  return tile;
}

/** Download one cover and shrink it straight to its final tile size (small JPEG). */
async function buildTile(url: string | null, size: number): Promise<Buffer> {
  if (url) {
    try {
      const raw = await fetchCoverBuffer(url);
      return await sharp(raw, { limitInputPixels: 25_000_000 })
        .resize(size, size, { fit: 'cover' })
        .jpeg({ quality: 90 })
        .toBuffer();
    } catch (error) {
      console.error(`[chart] Failed to build tile for ${url}:`, error);
    }
  }
  return getPlaceholderTile(size);
}

//#endregion

//#region Rendering

function truncate(text: string, max: number): string {
  return text.length > max ? text.substring(0, max - 3) + '...' : text;
}

function fontFor(size: number): string {
  return `bold ${size}px "Courier New", "Noto Sans JP"`;
}

/** One canvas per ROW of 'under' labels (instead of one per album). */
function renderUnderLabelRow(
  labels: string[],
  imageSize: number,
  rowWidth: number,
  rowHeight: number,
  fontSize: number
): Buffer {
  const canvas = createCanvas(rowWidth, rowHeight);
  const ctx = canvas.getContext('2d');
  ctx.font = fontFor(fontSize);
  ctx.fillStyle = 'white';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  labels.forEach((text, i) => ctx.fillText(text, i * imageSize + imageSize / 2, 15));
  const buf = canvas.toBuffer('image/png');
  canvas.width = 0; // release the native backing surface right away
  canvas.height = 0;
  return buf;
}

/** One canvas for the whole 'topster' panel (instead of a background + one per row). */
function renderTopsterPanel(
  albums: Album[],
  gridWidth: number,
  gridHeight: number,
  panelWidth: number,
  panelHeight: number,
  imageSize: number,
  fontSize: number,
  lineHeight: number,
  charLimit: number
): Buffer {
  const canvas = createCanvas(panelWidth, panelHeight);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'black';
  ctx.fillRect(0, 0, panelWidth, panelHeight);
  ctx.font = fontFor(fontSize);
  ctx.fillStyle = 'white';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';

  for (let row = 0; row < gridHeight; row++) {
    const rowTop = row * imageSize;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, rowTop, panelWidth, imageSize); // keep long rows from bleeding into the next
    ctx.clip();
    albums.slice(row * gridWidth, (row + 1) * gridWidth).forEach((album, i) => {
      const line = truncate(`${album.artist.name} - ${album.name}`, charLimit);
      ctx.fillText(line, 10, rowTop + 15 + i * lineHeight);
    });
    ctx.restore();
  }

  const buf = canvas.toBuffer('image/png');
  canvas.width = 0;
  canvas.height = 0;
  return buf;
}

async function createChartImage(
  albums: Album[],
  gridWidth: number,
  gridHeight: number,
  displayStyle: string
): Promise<{ buffer: Buffer; ext: 'png' | 'jpg' }> {
  const imageSize = gridWidth > 8 || gridHeight > 8 ? 150 : 300;
  const underTextHeight = displayStyle === 'under' ? 40 : 0;
  const topsterTextWidth = displayStyle === 'topster' ? 450 : 0;

  const dense = imageSize === 150;
  const fontSize = dense ? 11 : 14;
  const lineHeight = dense ? 15 : 22;
  const charLimit = dense ? 60 : 48;

  const gridPixelWidth = imageSize * gridWidth;
  const canvasWidth = gridPixelWidth + topsterTextWidth;
  const canvasHeight = (imageSize + underTextHeight) * gridHeight;

  // Phase 1 (outside the render lock): bounded-parallel download + shrink to tiny JPEG tiles.
  const tiles: Buffer[] = new Array(albums.length);
  await mapPool(albums, COVER_FETCH_CONCURRENCY, async (album, i) => {
    tiles[i] = await buildTile(getCoverUrl(album), imageSize);
  });

  // Phase 2 (serialized): composite, encode.
  return withRenderLock(async () => {
    const ops: OverlayOptions[] = albums.map((_, i) => ({
      input: tiles[i],
      left: (i % gridWidth) * imageSize,
      top: Math.floor(i / gridWidth) * (imageSize + underTextHeight),
    }));

    if (displayStyle === 'under') {
      for (let row = 0; row < gridHeight; row++) {
        const labels = albums
          .slice(row * gridWidth, (row + 1) * gridWidth)
          .map((a) => truncate(`${a.artist.name} - ${a.name}`, 40));
        ops.push({
          input: renderUnderLabelRow(labels, imageSize, gridPixelWidth, underTextHeight, fontSize),
          left: 0,
          top: row * (imageSize + underTextHeight) + imageSize,
        });
      }
    }

    if (displayStyle === 'topster') {
      ops.push({
        input: renderTopsterPanel(
          albums,
          gridWidth,
          gridHeight,
          topsterTextWidth,
          canvasHeight,
          imageSize,
          fontSize,
          lineHeight,
          charLimit
        ),
        left: gridPixelWidth,
        top: 0,
      });
    }

    const png = await sharp({
      create: {
        width: canvasWidth,
        height: canvasHeight,
        channels: 4,
        background: { r: 20, g: 20, b: 20, alpha: 1 },
      },
    })
      .composite(ops)
      .png({ compressionLevel: 6 })
      .toBuffer();

    if (png.length <= MAX_UPLOAD_BYTES) return { buffer: png, ext: 'png' as const };

    // Rare: a very dense chart that PNG can't fit under Discord's cap.
    const jpg = await sharp(png).jpeg({ quality: 88 }).toBuffer();
    return { buffer: jpg, ext: 'jpg' as const };
  });
}

//#endregion

//#region Shared builders (used by slash AND prefix)

function parseSize(value: string): { w: number; h: number } | null {
  const m = /^(\d{1,2})x(\d{1,2})$/i.exec(value.trim());
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (w < 1 || h < 1 || w > MAX_GRID_DIM || h > MAX_GRID_DIM || w * h > MAX_TILES) return null;
  return { w, h };
}

async function buildUserChart(username: string, opts: ChartOptions): Promise<ChartResult> {
  const { gridWidth, gridHeight, displayStyle, period, filterRemastered, filterGreys } = opts;
  const limit = gridWidth * gridHeight;

  let rawAlbums: Album[];
  try {
    rawAlbums = await fetchTopAlbums(username, period, Math.max(limit * 3, 150));
  } catch (error) {
    console.error('[chart] Last.fm error:', error);
    return {
      errorContent: `Could not fetch top albums for \`${username}\`. Check the username and try again.`,
    };
  }

  const dedup = new Map<string, Album>();
  for (const album of rawAlbums) {
    if (filterGreys && isGreyImage(album)) continue;
    const key = albumKey(album, filterRemastered);
    const existing = dedup.get(key);
    if (!existing || isBetterVersion(existing, album)) dedup.set(key, album);
  }
  rawAlbums = []; // let the raw response be collected before we render

  const finalAlbums = Array.from(dedup.values()).slice(0, limit);
  if (finalAlbums.length < limit) {
    return {
      errorContent: `Could not find enough albums for \`${username}\` after filtering. Found ${finalAlbums.length}.`,
    };
  }

  const { buffer, ext } = await createChartImage(finalAlbums, gridWidth, gridHeight, displayStyle);
  return {
    buffer,
    filename: `chart.${ext}`,
    content: `-# *Top Albums (${PERIOD_DISPLAY_NAMES[period] ?? period}) - **${username}***`,
  };
}

async function buildServerChart(opts: ChartOptions): Promise<ChartResult> {
  const { gridWidth, gridHeight, displayStyle, period, filterRemastered, filterGreys } = opts;
  const limit = gridWidth * gridHeight;

  const usernames = Array.from(new Set((await getAllLastFMUsers()).filter(Boolean))) as string[];
  if (usernames.length === 0) {
    return { errorContent: 'No users have registered their Last.fm accounts yet.' };
  }

  // Aggregate each user's response as it arrives, then drop it. Never hold every response at once.
  const totals = new Map<string, Album & { playcount: number }>();

  await mapPool(usernames, LASTFM_FETCH_CONCURRENCY, async (username) => {
    try {
      const albums = await fetchTopAlbums(username, period, 200);
      for (const album of albums) {
        if (filterGreys && isGreyImage(album)) continue;
        const key = albumKey(album, filterRemastered);
        const playCount = parseInt(String(album.playcount), 10) || 0;
        const existing = totals.get(key);
        if (existing) {
          existing.playcount += playCount;
          if (isBetterVersion(existing, album)) {
            existing.name = album.name;
            existing.image = album.image;
          }
        } else {
          totals.set(key, { ...album, playcount: playCount });
        }
      }
    } catch (error) {
      console.error(`[chart] Skipping ${username}:`, error);
    }
  });

  const sorted = Array.from(totals.values())
    .sort((a, b) => b.playcount - a.playcount)
    .slice(0, limit);
  totals.clear();

  if (sorted.length < limit) {
    return {
      errorContent: `Not enough unique albums found for a ${gridWidth}x${gridHeight} chart. Found ${sorted.length}.`,
    };
  }

  const { buffer, ext } = await createChartImage(sorted, gridWidth, gridHeight, displayStyle);
  return {
    buffer,
    filename: `server-chart.${ext}`,
    content: `-# *OrpheusCore Top Albums (${PERIOD_DISPLAY_NAMES[period] ?? period})*`,
  };
}

const BUSY_MESSAGE = '⏳ I\'m rendering a few charts right now — try again in a few seconds.';

//#endregion

//#region Slash helpers

type SlashOptions = ChartOptions & { user: string | null };

function readSlashOptions(interaction: APIChatInputApplicationCommandInteraction): SlashOptions | null {
  const options = interaction.data.options ?? [];
  const str = (name: string) =>
    (
      options.find((o) => o.name === name) as
        | APIApplicationCommandInteractionDataStringOption
        | undefined
    )?.value;
  const bool = (name: string) =>
    (
      options.find((o) => o.name === name) as
        | APIApplicationCommandInteractionDataBooleanOption
        | undefined
    )?.value;

  const size = parseSize(str('size') || '3x3');
  if (!size) return null;

  return {
    user: str('user') || null,
    gridWidth: size.w,
    gridHeight: size.h,
    displayStyle: str('labelling') || 'no_names',
    period: str('period') || '7day',
    filterRemastered: bool('filter_remastered') ?? true,
    filterGreys: bool('filter_greys') ?? true,
  };
}

async function deferInteraction(interaction: APIChatInputApplicationCommandInteraction) {
  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
    }
  );
}

function originalMessageUrl(interaction: APIChatInputApplicationCommandInteraction): string {
  return `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;
}

async function patchText(webhookUrl: string, content: string) {
  await fetch(webhookUrl, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
}

async function patchChart(webhookUrl: string, result: Extract<ChartResult, { buffer: Buffer }>) {
  const form = new FormData();
  form.append('files[0]', new Blob([result.buffer as unknown as BlobPart]), result.filename);
  form.append(
    'payload_json',
    JSON.stringify({
      content: result.content,
      attachments: [{ id: 0, filename: result.filename }],
    })
  );

  const res = await fetch(webhookUrl, { method: 'PATCH', body: form });
  if (!res.ok) {
    console.error('[chart] Discord upload failed:', res.status, await res.text().catch(() => ''));
    await patchText(webhookUrl, 'Failed to upload the chart to Discord.');
  }
}

async function runSlash(
  interaction: APIChatInputApplicationCommandInteraction,
  kind: 'user' | 'server'
) {
  await deferInteraction(interaction);
  const webhookUrl = originalMessageUrl(interaction);

  waitUntil(
    (async () => {
      try {
        const opts = readSlashOptions(interaction);
        if (!opts) {
          await patchText(
            webhookUrl,
            `Invalid size. Use something like \`3x3\` (max \`${MAX_GRID_DIM}x${MAX_GRID_DIM}\`).`
          );
          return;
        }

        let result: ChartResult;
        if (kind === 'server') {
          result = await buildServerChart(opts);
        } else {
          const discordUserId = interaction.member?.user.id || interaction.user?.id || '';
          const username = opts.user || (await getUserLastFM(discordUserId));
          if (!username) {
            await patchText(webhookUrl, 'Please register your Last.fm username with `/join 🦇`.');
            return;
          }
          result = await buildUserChart(username as string, opts);
        }

        if (result.errorContent !== undefined) {
          await patchText(webhookUrl, result.errorContent);
          return;
        }
        await patchChart(webhookUrl, result);
      } catch (error) {
        console.error(`[/${kind === 'server' ? 'serverchart' : 'chart'} Error]`, error);
        await patchText(
          webhookUrl,
          error instanceof ChartBusyError ? BUSY_MESSAGE : 'An error occurred while generating the chart.'
        ).catch(() => {});
      }
    })()
  );

  return new NextResponse(null, { status: 204 });
}

//#endregion

//#region Slash Commands (/chart, /serverchart)

export async function handleChart(interaction: APIChatInputApplicationCommandInteraction) {
  return runSlash(interaction, 'user');
}

export async function handleServerChart(interaction: APIChatInputApplicationCommandInteraction) {
  return runSlash(interaction, 'server');
}

//#endregion

//#region Prefix Commands (.chart, .serverchart)

const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_-]{1,14}$/; // Last.fm: 2–15 chars

const PERIOD_ALIASES = new Map<string, string>([
  ['7d', '7day'], ['7day', '7day'], ['week', '7day'], ['w', '7day'],
  ['1m', '1month'], ['1month', '1month'], ['month', '1month'],
  ['3m', '3month'], ['3month', '3month'],
  ['6m', '6month'], ['6month', '6month'],
  ['12m', '12month'], ['12month', '12month'], ['1y', '12month'], ['year', '12month'], ['y', '12month'],
  ['overall', 'overall'], ['all', 'overall'], ['alltime', 'overall'], ['a', 'overall'],
]);

const LABEL_ALIASES = new Map<string, string>([
  ['under', 'under'],
  ['topster', 'topster'],
  ['none', 'no_names'], ['nonames', 'no_names'], ['no_names', 'no_names'],
]);

const CHART_USAGE =
  '**Usage:** `.chart [@user | lastfm_name] [size] [period] [under|topster|none] [keepremasters] [keepgreys]`\n' +
  `Example: \`.chart 4x4 1m topster\` — sizes up to \`${MAX_GRID_DIM}x${MAX_GRID_DIM}\`, ` +
  'periods: `7d 1m 3m 6m 12m overall`.';

type ParsedPrefix =
  | { ok: false; error: string }
  | { ok: true; opts: ChartOptions; username: string | null };

function parsePrefixArgs(args: string[], allowUsername: boolean): ParsedPrefix {
  const opts: ChartOptions = {
    gridWidth: 3,
    gridHeight: 3,
    displayStyle: 'no_names',
    period: '7day',
    filterRemastered: true,
    filterGreys: true,
  };
  let username: string | null = null;

  for (const raw of args) {
    const t = raw.toLowerCase();

    if (/^<@!?\d+>$/.test(raw)) continue; // mentions are resolved by the caller

    if (/^\d+x\d+$/.test(t)) {
      const size = parseSize(t);
      if (!size) {
        return {
          ok: false,
          error: `Size must be between \`1x1\` and \`${MAX_GRID_DIM}x${MAX_GRID_DIM}\`.`,
        };
      }
      opts.gridWidth = size.w;
      opts.gridHeight = size.h;
    } else if (PERIOD_ALIASES.has(t)) {
      opts.period = PERIOD_ALIASES.get(t)!;
    } else if (LABEL_ALIASES.has(t)) {
      opts.displayStyle = LABEL_ALIASES.get(t)!;
    } else if (t === 'keepremasters' || t === '-r') {
      opts.filterRemastered = false;
    } else if (t === 'keepgreys' || t === '-g') {
      opts.filterGreys = false;
    } else if (allowUsername && !username && USERNAME_RE.test(raw)) {
      username = raw;
    } else {
      return { ok: false, error: `I didn't understand \`${raw}\`.\n${CHART_USAGE}` };
    }
  }

  return { ok: true, opts, username };
}

/** Keep the "typing…" indicator alive while a long render runs. */
function startTyping(message: Message): () => void {
  const channel = message.channel;
  if (!('sendTyping' in channel)) return () => {};
  const tick = () => channel.sendTyping().catch(() => {});
  tick();
  const id = setInterval(tick, 8000);
  return () => clearInterval(id);
}

async function replyWithChart(message: Message, result: ChartResult) {
  if (result.errorContent !== undefined) {
    await message.reply({ content: result.errorContent });
    return;
  }
  await message.reply({
    content: result.content,
    files: [{ attachment: result.buffer, name: result.filename }],
  });
}

export async function handlePrefixChart(message: Message, args: string[]) {
  const parsed = parsePrefixArgs(args, true);
  if (!parsed.ok) {
    await message.reply({ content: parsed.error });
    return;
  }

  const stopTyping = startTyping(message);
  try {
    let username = parsed.username;

    const mentioned = message.mentions.users.first();
    if (mentioned) {
      username = (await getUserLastFM(mentioned.id)) as string | null;
      if (!username) {
        await message.reply({
          content: `**${mentioned.username}** hasn't registered their Last.fm username yet.`,
        });
        return;
      }
    } else if (!username) {
      username = (await getUserLastFM(message.author.id)) as string | null;
      if (!username) {
        await message.reply({
          content: 'Please register your Last.fm username with `/join 🦇`, or type `.chart <username>`.',
        });
        return;
      }
    }

    await replyWithChart(message, await buildUserChart(username, parsed.opts));
  } catch (error) {
    console.error('[.chart Error]', error);
    await message
      .reply({
        content:
          error instanceof ChartBusyError ? BUSY_MESSAGE : 'An error occurred while generating the chart.',
      })
      .catch(() => {});
  } finally {
    stopTyping();
  }
}

export async function handlePrefixServerChart(message: Message, args: string[]) {
  const parsed = parsePrefixArgs(args, false);
  if (!parsed.ok) {
    await message.reply({ content: parsed.error });
    return;
  }

  const stopTyping = startTyping(message);
  try {
    await replyWithChart(message, await buildServerChart(parsed.opts));
  } catch (error) {
    console.error('[.serverchart Error]', error);
    await message
      .reply({
        content:
          error instanceof ChartBusyError ? BUSY_MESSAGE : 'An error occurred while generating the chart.',
      })
      .catch(() => {});
  } finally {
    stopTyping();
  }
}

//#endregion
