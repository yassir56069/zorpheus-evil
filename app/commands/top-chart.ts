/* eslint-disable @typescript-eslint/no-explicit-any */
// app/commands/top-chart.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataStringOption,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import path from 'path';
import sharp, { type OverlayOptions } from 'sharp';
import { createCanvas, registerFont } from 'canvas';
import { getTopAlbums, getTopUnratedAlbums } from '@/utils/database/album-service';
import { mapLastFmTagToGenre } from '@/utils/database/genre-service';
import { waitUntil as defaultWaitUntil } from '@/utils/background';
import { withRenderLock, ChartBusyError } from '@/utils/render-lock';

//#region Config & Fonts

const MAX_TILES = 100;
const MAX_DIM = 15;
const COVER_FETCH_CONCURRENCY = 4;
const COVER_TIMEOUT_MS = 8000;
const MAX_COVER_BYTES = 3 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 9 * 1024 * 1024;
const BUSY_MESSAGE = "⏳ I'm rendering a few charts right now — try again in a few seconds.";

sharp.cache(false);
sharp.concurrency(1);

try {
  registerFont(path.join(process.cwd(), 'public', 'fonts', 'cour.ttf'), { family: 'Courier New' });
} catch {
  // Font may already be registered by chart.ts
}

//#endregion

//#region Types

type TopChartOpts = {
  page: number;
  gridWidth: number;
  gridHeight: number;
  period?: string;
  rawGenre?: string;
};

type TopChartResult =
  | { errorContent: string }
  | { errorContent?: undefined; buffer: Buffer; filename: string; content: string };

const DAYS_MAP: Record<string, number> = {
  week: 7,
  month: 30,
  year: 365,
};

//#endregion

//#region Concurrency & Fetch Helpers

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

async function fetchCoverBuffer(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(COVER_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_COVER_BYTES) throw new Error(`Cover too large (${declared} bytes)`);

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_COVER_BYTES) throw new Error(`Cover too large (${buf.length} bytes)`);
  return buf;
}

//#endregion

//#region Shared Builder (Slash & Prefix)

function formatGenreDisplay(mappedGenre: string): string {
  return mappedGenre
    .split(' ')
    .map((w) =>
      w
        .split('-')
        .map((x) => x.charAt(0).toUpperCase() + x.slice(1))
        .join('-')
    )
    .join(' ');
}

async function buildRankedChart(
  kind: 'top' | 'unrated',
  userId: string | null,
  opts: TopChartOpts
): Promise<TopChartResult> {
  const { page, gridWidth, gridHeight, period, rawGenre } = opts;
  const limit = gridWidth * gridHeight;

  let genreToQuery: string | undefined;
  let displayGenre = '';

  if (rawGenre) {
    const mappedGenre = mapLastFmTagToGenre(rawGenre);
    if (!mappedGenre) {
      return {
        errorContent: `⚠️ I couldn't map \`${rawGenre}\` to a valid database genre. Please try a different genre.`,
      };
    }
    genreToQuery = mappedGenre;
    displayGenre = formatGenreDisplay(mappedGenre);
  }

  const days = period ? DAYS_MAP[period] : undefined;

  const albums =
    kind === 'unrated'
      ? await getTopUnratedAlbums(userId!, { page, limit, days, genre: genreToQuery })
      : await getTopAlbums({ page, limit, days, genre: genreToQuery });

  if (!albums || albums.length === 0) {
    const genreText = displayGenre ? `**${displayGenre}** ` : '';
    if (kind === 'unrated') {
      return {
        errorContent: `No unrated ${genreText}albums found for you on page ${page}. You've heard them all!`,
      };
    }
    return { errorContent: `No rated ${genreText}albums found for page ${page}.` };
  }

  const { buffer, ext } = await createRankedChartImage(albums, gridWidth, gridHeight, page, limit);

  if (kind === 'unrated') {
    const baseTitle = displayGenre ? `Top Unrated ${displayGenre} Albums` : 'Top Unrated Albums';
    const timePeriodTitle = period ? `${baseTitle} (${period})` : `${baseTitle} (All Time)`;
    const pageText = page > 1 ? ` - Page ${page}` : '';
    return {
      buffer,
      filename: `unrated-chart.${ext}`,
      content: `### ${timePeriodTitle}${pageText}\n-# *Highly rated server albums you haven't rated yet!*`,
    };
  }

  const baseTitle = displayGenre ? `Top Rated ${displayGenre} Albums` : 'Top Rated Albums';
  const timePeriodTitle = period ? `${baseTitle} (${period})` : `${baseTitle} (All Time)`;
  const pageText = page > 1 ? ` - Page ${page}` : '';

  return {
    buffer,
    filename: `top-chart.${ext}`,
    content: `### 🏆 ${timePeriodTitle}${pageText}`,
  };
}

//#endregion

//#region Image Rendering

async function createRankedChartImage(
  albums: any[],
  gridWidth: number,
  gridHeight: number,
  page: number,
  limit: number
): Promise<{ buffer: Buffer; ext: 'png' | 'jpg' }> {
  const totalTiles = gridWidth * gridHeight;
  const imageSize = totalTiles > 36 ? 150 : totalTiles > 25 ? 200 : 300;
  const canvasWidth = imageSize * gridWidth;
  const canvasHeight = imageSize * gridHeight;

  const tileOps: OverlayOptions[] = new Array(albums.length);

  // Phase 1: Bounded-parallel fetch + resize + badge bake into small JPEG tiles
  await mapPool(albums, COVER_FETCH_CONCURRENCY, async (album, index) => {
    const row = Math.floor(index / gridWidth);
    const col = index % gridWidth;
    const left = col * imageSize;
    const top = row * imageSize;
    const globalRank = album.serverRank || (page - 1) * limit + index + 1;

    let baseTile: Buffer | null = null;
    try {
      const url = album.coverArtUrl;
      if (url) {
        const raw = await fetchCoverBuffer(url);
        baseTile = await sharp(raw, { limitInputPixels: 25_000_000 })
          .resize(imageSize, imageSize, { fit: 'cover' })
          .jpeg({ quality: 92 })
          .toBuffer();
      }
    } catch {
      baseTile = null;
    }

    const badgeCanvas = createCanvas(imageSize, imageSize);
    const ctx = badgeCanvas.getContext('2d');

    if (!baseTile) {
      ctx.fillStyle = '#232323';
      ctx.fillRect(0, 0, imageSize, imageSize);
      const artist = album.artist || album.artistName || 'Unknown Artist';
      const title = album.name || album.title || album.album || 'Unknown Album';
      drawMissingAlbumText(ctx, `${artist} - ${title}`, imageSize);
    }

    const score = Number((album.weightedScore || album.avgScore) / 2).toFixed(2);

    ctx.font = `bold ${Math.floor(imageSize / 12)}px "Courier New"`;
    const textMetrics = ctx.measureText(score);
    const badgeWidth = textMetrics.width + 14;
    const badgeHeight = imageSize / 8;
    const bx = imageSize - badgeWidth - 5;
    const by = imageSize - badgeHeight - 5;

    ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
    roundRect(ctx, bx, by, badgeWidth, badgeHeight, 5);
    ctx.fill();

    ctx.fillStyle = 'white';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(score, bx + badgeWidth / 2, by + badgeHeight * 0.7);

    const rankSize = imageSize / 7;
    ctx.fillStyle = 'rgba(255, 215, 0, 0.9)';
    roundRect(ctx, 5, 5, rankSize * 1.2, rankSize, 3);
    ctx.fill();

    ctx.fillStyle = 'black';
    ctx.font = `bold ${Math.floor(rankSize * 0.6)}px "Courier New"`;
    ctx.fillText(`${globalRank}`, 5 + rankSize * 0.6, 5 + rankSize * 0.7);

    let bakedTile: Buffer;
    if (!baseTile) {
      // No sharp pipeline needed at all for placeholder tiles
      bakedTile = badgeCanvas.toBuffer('image/jpeg', { quality: 0.9 });
      badgeCanvas.width = 0;
      badgeCanvas.height = 0;
    } else {
      const badgeBuffer = badgeCanvas.toBuffer('image/png');
      badgeCanvas.width = 0;
      badgeCanvas.height = 0;
      bakedTile = await sharp(baseTile)
        .composite([{ input: badgeBuffer, left: 0, top: 0 }])
        .jpeg({ quality: 90 })
        .toBuffer();
    }

    tileOps[index] = { input: bakedTile, left, top };
  });

  // Phase 2: Serialized final composite via shared render lock
  return withRenderLock(async () => {
    const base = sharp({
      create: {
        width: canvasWidth,
        height: canvasHeight,
        channels: 3,
        background: { r: 15, g: 15, b: 15 },
      },
    }).composite(tileOps);

    tileOps.length = 0;

    if (albums.length <= 9) {
      const png = await base.png({ compressionLevel: 6 }).toBuffer();
      if (png.length <= MAX_UPLOAD_BYTES) return { buffer: png, ext: 'png' };
      const jpg = await sharp(png).jpeg({ quality: 88 }).toBuffer();
      return { buffer: jpg, ext: 'jpg' };
    }

    const jpg = await base
      .jpeg({ quality: 90, chromaSubsampling: '4:4:4' })
      .toBuffer();

    if (jpg.length <= MAX_UPLOAD_BYTES) return { buffer: jpg, ext: 'jpg' };

    const smallerJpg = await sharp(jpg).jpeg({ quality: 78 }).toBuffer();
    return { buffer: smallerJpg, ext: 'jpg' };
  });
}

function drawMissingAlbumText(ctx: any, text: string, imageSize: number) {
  const padding = 15;
  const maxWidth = imageSize - padding * 2;
  const maxHeight = imageSize - padding * 2;

  let fontSize = Math.floor(imageSize / 8);
  let lines: string[] = [];
  let lineHeight = 0;

  while (fontSize > 10) {
    ctx.font = `bold ${fontSize}px "Courier New"`;
    const words = text.split(' ');
    let currentLine = words[0] || '';
    lines = [];

    for (let i = 1; i < words.length; i++) {
      const word = words[i];
      const width = ctx.measureText(currentLine + ' ' + word).width;
      if (width < maxWidth) {
        currentLine += ' ' + word;
      } else {
        lines.push(currentLine);
        currentLine = word;
      }
    }
    lines.push(currentLine);

    lineHeight = fontSize * 1.3;
    const totalHeight = lines.length * lineHeight;
    const maxLineWidth = Math.max(...lines.map((l) => ctx.measureText(l).width));

    if (totalHeight <= maxHeight && maxLineWidth <= maxWidth) break;
    fontSize -= 2;
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const totalHeight = lines.length * lineHeight;
  let startY = (imageSize - totalHeight) / 2 + lineHeight / 2;

  lines.forEach((line) => {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.fillText(line, imageSize / 2 + 2, startY + 2);
    ctx.fillStyle = '#DDDDDD';
    ctx.fillText(line, imageSize / 2, startY);
    startY += lineHeight;
  });
}

function roundRect(ctx: any, x: number, y: number, width: number, height: number, radius: number) {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + width - radius, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
  ctx.lineTo(x + width, y + height - radius);
  ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  ctx.lineTo(x + radius, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

//#endregion

//#region Slash Handlers (/top-chart & /top-unrated)

function readSlashOpts(interaction: APIChatInputApplicationCommandInteraction): TopChartOpts | null {
  const options = interaction.data.options || [];
  const rawPage = (options.find((opt) => opt.name === 'page') as any)?.value;
  const page = rawPage ? Math.max(1, Number(rawPage)) : 1;

  const sizeStr =
    (
      options.find((opt) => opt.name === 'size') as
        | APIApplicationCommandInteractionDataStringOption
        | undefined
    )?.value || '5x5';
  const [w, h] = sizeStr.split('x').map(Number);
  if (!w || !h || w < 1 || h < 1 || w > MAX_DIM || h > MAX_DIM || w * h > MAX_TILES) {
    return null;
  }

  const period = (options.find((opt) => opt.name === 'period') as any)?.value as
    | string
    | undefined;
  const rawGenre = (
    options.find((opt) => opt.name === 'genre') as
      | APIApplicationCommandInteractionDataStringOption
      | undefined
  )?.value;

  return { page, gridWidth: w, gridHeight: h, period, rawGenre };
}

async function updateResponse(interaction: APIChatInputApplicationCommandInteraction, data: any) {
  await fetch(
    `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }
  );
}

async function runSlashTopChart(
  kind: 'top' | 'unrated',
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void = defaultWaitUntil
) {
  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
      headers: { 'Content-Type': 'application/json' },
    }
  );

  waitUntil(
    (async () => {
      try {
        const userId = (interaction.member?.user?.id || interaction.user?.id || '') as string;
        if (kind === 'unrated' && !userId) {
          await updateResponse(interaction, { content: '⚠️ Could not identify your user ID.' });
          return;
        }

        const opts = readSlashOpts(interaction);
        if (!opts) {
          await updateResponse(interaction, { content: '⚠️ Invalid chart size.' });
          return;
        }

        const result = await buildRankedChart(kind, userId, opts);
        if (result.errorContent !== undefined) {
          await updateResponse(interaction, { content: result.errorContent });
          return;
        }

        const formData = new FormData();
        formData.append(
          'files[0]',
          new Blob([result.buffer as unknown as BlobPart]),
          result.filename
        );
        formData.append(
          'payload_json',
          JSON.stringify({
            content: result.content,
            attachments: [{ id: 0, filename: result.filename }],
          })
        );

        await fetch(
          `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`,
          { method: 'PATCH', body: formData }
        );
      } catch (error) {
        console.error(`[${kind} Top Chart Error]`, error);
        await updateResponse(interaction, {
          content:
            error instanceof ChartBusyError
              ? BUSY_MESSAGE
              : 'An error occurred while generating the chart. The grid might be too large.',
        }).catch(() => {});
      }
    })()
  );

  return new NextResponse(null, { status: 204 });
}

export async function handleTopChart(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void = defaultWaitUntil
) {
  return runSlashTopChart('top', interaction, waitUntil);
}

export async function handleUnratedTopChart(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void = defaultWaitUntil
) {
  return runSlashTopChart('unrated', interaction, waitUntil);
}

//#endregion

//#region Prefix Handlers (.topchart / .tc & .topunrated / .tu)

const PERIOD_ALIASES: Record<string, string> = {
  week: 'week',
  w: 'week',
  '7d': 'week',
  month: 'month',
  m: 'month',
  '1m': 'month',
  '30d': 'month',
  year: 'year',
  y: 'year',
  '1y': 'year',
  '12m': 'year',
  overall: 'overall',
  all: 'overall',
  alltime: 'overall',
};

function parsePrefixTopChartArgs(
  args: string[]
): { ok: true; opts: TopChartOpts } | { ok: false; error: string } {
  const opts: TopChartOpts = {
    page: 1,
    gridWidth: 5,
    gridHeight: 5,
  };
  const genreTokens: string[] = [];

  for (const raw of args) {
    const t = raw.toLowerCase();

    const sizeMatch = /^(\d{1,2})x(\d{1,2})$/.exec(t);
    if (sizeMatch) {
      const w = Number(sizeMatch[1]);
      const h = Number(sizeMatch[2]);
      if (w < 1 || h < 1 || w > MAX_DIM || h > MAX_DIM || w * h > MAX_TILES) {
        return {
          ok: false,
          error: `⚠️ Size must be up to ${MAX_TILES} tiles (e.g. \`5x5\`, \`10x10\`).`,
        };
      }
      opts.gridWidth = w;
      opts.gridHeight = h;
      continue;
    }

    if (PERIOD_ALIASES[t]) {
      opts.period = PERIOD_ALIASES[t] !== 'overall' ? PERIOD_ALIASES[t] : undefined;
      continue;
    }

    const pageMatch = /^(?:p|page)?(\d{1,3})$/.exec(t);
    if (pageMatch) {
      opts.page = Math.max(1, Number(pageMatch[1]));
      continue;
    }

    genreTokens.push(raw);
  }

  if (genreTokens.length > 0) {
    opts.rawGenre = genreTokens.join(' ');
  }

  return { ok: true, opts };
}

function startTyping(message: Message): () => void {
  const channel = message.channel;
  if (!('sendTyping' in channel)) return () => {};
  const tick = () => channel.sendTyping().catch(() => {});
  tick();
  const id = setInterval(tick, 8000);
  return () => clearInterval(id);
}

async function runPrefixTopChart(kind: 'top' | 'unrated', message: Message, args: string[]) {
  const parsed = parsePrefixTopChartArgs(args);
  if (!parsed.ok) {
    await message.reply({ content: parsed.error });
    return;
  }

  const stopTyping = startTyping(message);
  try {
    const result = await buildRankedChart(kind, message.author.id, parsed.opts);
    if (result.errorContent !== undefined) {
      await message.reply({ content: result.errorContent });
      return;
    }

    await message.reply({
      content: result.content,
      files: [{ attachment: result.buffer, name: result.filename }],
    });
  } catch (error) {
    console.error(`[.${kind === 'unrated' ? 'topunrated' : 'topchart'} Error]`, error);
    await message
      .reply({
        content:
          error instanceof ChartBusyError
            ? BUSY_MESSAGE
            : 'An error occurred while generating the chart.',
      })
      .catch(() => {});
  } finally {
    stopTyping();
  }
}

export async function handlePrefixTopChart(message: Message, args: string[]) {
  return runPrefixTopChart('top', message, args);
}

export async function handlePrefixUnratedTopChart(message: Message, args: string[]) {
  return runPrefixTopChart('unrated', message, args);
}

//#endregion