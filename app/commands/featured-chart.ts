/* eslint-disable @typescript-eslint/no-explicit-any */
// app/commands/featured-chart.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import path from 'path';
import sharp, { type OverlayOptions } from 'sharp';
import { createCanvas, registerFont } from 'canvas';
import { getTopFeaturedAlbums } from '@/utils/database/feature-service';
import { withRenderLock, ChartBusyError } from '@/utils/render-lock';

const CHART_LIMIT = 8;
const COVER_FETCH_CONCURRENCY = 4;
const COVER_TIMEOUT_MS = 8000;
const MAX_COVER_BYTES = 3 * 1024 * 1024;
const BUSY_MESSAGE = "⏳ I'm rendering a few charts right now — try again in a few seconds.";

sharp.cache(false);
sharp.concurrency(1);

try {
  registerFont(path.join(process.cwd(), 'public', 'fonts', 'cour.ttf'), { family: 'Courier New' });
  registerFont(path.join(process.cwd(), 'public', 'fonts', 'NotoSansJP-Bold.ttf'), {
    family: 'Noto Sans JP',
  });
} catch {
  // Fonts may already be registered
}

const MASK_SVG = Buffer.from(
  `<svg><rect x="0" y="0" width="120" height="120" rx="15" ry="15" fill="white"/></svg>`
);

let fallbackArtPromise: Promise<Buffer> | null = null;
function getFallbackArt(): Promise<Buffer> {
  if (!fallbackArtPromise) {
    fallbackArtPromise = sharp({
      create: {
        width: 120,
        height: 120,
        channels: 4,
        background: { r: 50, g: 50, b: 50, alpha: 1 },
      },
    })
      .composite([{ input: MASK_SVG, blend: 'dest-in' }])
      .png({ compressionLevel: 6 })
      .toBuffer()
      .catch((err) => {
        fallbackArtPromise = null;
        throw err;
      });
  }
  return fallbackArtPromise;
}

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

async function buildFeaturedChartPayload(page: number): Promise<{
  content: string;
  chartBuffer?: Buffer;
}> {
  const safePage = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
  const albums = await getTopFeaturedAlbums(safePage, CHART_LIMIT);

  if (!albums || albums.length === 0) {
    return { content: `No featured albums found on page ${safePage}.` };
  }

  const chartBuffer = await createFeaturedListImage(albums, safePage, CHART_LIMIT);
  const pageText = safePage > 1 ? ` - Page ${safePage}` : '';

  return {
    content: `### 🌟 Top Featured Albums${pageText}`,
    chartBuffer,
  };
}

// Slash command handler (/featured-chart)
export async function handleFeaturedChart(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void
) {
  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
      headers: { 'Content-Type': 'application/json' },
    }
  );

  const processChart = async () => {
    try {
      const options = interaction.data.options || [];
      const rawPage = (options.find((opt) => opt.name === 'page') as any)?.value;
      const page = rawPage ? Number(rawPage) : 1;

      const { content, chartBuffer } = await buildFeaturedChartPayload(page);

      if (!chartBuffer) {
        await updateResponse(interaction, { content });
        return;
      }

      const formData = new FormData();
      formData.append(
        'file',
        new Blob([Uint8Array.from(chartBuffer)], { type: 'image/png' }),
        'featured-chart.png'
      );
      formData.append('payload_json', JSON.stringify({ content }));

      await fetch(
        `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`,
        {
          method: 'PATCH',
          body: formData,
        }
      );
    } catch (error) {
      console.error('Featured Chart Error:', error);
      await updateResponse(interaction, {
        content:
          error instanceof ChartBusyError
            ? BUSY_MESSAGE
            : 'An error occurred while generating your featured chart.',
      }).catch(() => {});
    }
  };

  waitUntil(processChart());
  return new NextResponse(null, { status: 204 });
}

// Prefix command handler (.featuredchart [page])
export async function handlePrefixFeaturedChart(message: Message, args: string[]) {
  const rawPage = args[0] ? parseInt(args[0], 10) : 1;
  const page = !isNaN(rawPage) && rawPage >= 1 ? rawPage : 1;

  const statusMsg = await message.reply({
    content: '⏳ Generating featured albums chart...',
  });

  try {
    const { content, chartBuffer } = await buildFeaturedChartPayload(page);

    await statusMsg.edit({
      content,
      files: chartBuffer
        ? [{ attachment: chartBuffer, name: 'featured-chart.png' }]
        : undefined,
    });
  } catch (error) {
    console.error('[Prefix .featuredchart Error]', error);
    await statusMsg
      .edit({
        content:
          error instanceof ChartBusyError
            ? BUSY_MESSAGE
            : 'An error occurred while generating your featured chart.',
      })
      .catch(() => {});
  }
}

async function createFeaturedListImage(
  albums: any[],
  page: number,
  limit: number
): Promise<Buffer> {
  const cardWidth = 800;
  const cardHeight = 140;
  const canvasWidth = cardWidth;
  const canvasHeight = Math.max(albums.length * cardHeight, cardHeight);

  // Phase 1: Bounded-parallel download + resize + rounded corner mask
  const roundedArts: Buffer[] = new Array(albums.length);
  await mapPool(albums, COVER_FETCH_CONCURRENCY, async (album, index) => {
    try {
      const url = album.coverArtUrl;
      if (!url) throw new Error('Missing');
      const raw = await fetchCoverBuffer(url);
      roundedArts[index] = await sharp(raw, { limitInputPixels: 25_000_000 })
        .resize(120, 120, { fit: 'cover' })
        .composite([{ input: MASK_SVG, blend: 'dest-in' }])
        .png({ compressionLevel: 6 })
        .toBuffer();
    } catch {
      roundedArts[index] = await getFallbackArt();
    }
  });

  // Phase 2: Draw all cards + text onto ONE canvas, then composite inside shared render lock
  return withRenderLock(async () => {
    const ops: OverlayOptions[] = new Array(albums.length + 1);

    // Draw card backgrounds first (underneath rounded cover art)
    const bgCanvas = createCanvas(canvasWidth, canvasHeight);
    const bgCtx = bgCanvas.getContext('2d');
    bgCtx.fillStyle = 'rgba(30, 30, 30, 0.8)';
    for (let index = 0; index < albums.length; index++) {
      roundRect(bgCtx, 0, index * cardHeight + 5, cardWidth, cardHeight - 10, 10);
      bgCtx.fill();
    }
    const cardsBgBuffer = bgCanvas.toBuffer('image/png');
    bgCanvas.width = 0;
    bgCanvas.height = 0;

    ops[0] = { input: cardsBgBuffer, left: 0, top: 0 };

    for (let index = 0; index < albums.length; index++) {
      ops[index + 1] = { input: roundedArts[index], left: 15, top: index * cardHeight + 10 };
    }
    roundedArts.length = 0;

    // Draw all text & rank badges onto ONE overlay canvas (on top of cover art)
    const textCanvas = createCanvas(canvasWidth, canvasHeight);
    const ctx = textCanvas.getContext('2d');

    for (let index = 0; index < albums.length; index++) {
      const album = albums[index];
      const top = index * cardHeight;

      ctx.fillStyle = 'white';
      ctx.font = 'bold 24px "Courier New", "Noto Sans JP"';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const albumName =
        album.name.length > 35 ? album.name.substring(0, 32) + '...' : album.name;
      ctx.fillText(albumName, 150, top + 30);

      ctx.fillStyle = '#AAAAAA';
      ctx.font = '20px "Courier New", "Noto Sans JP"';
      const artistName =
        album.artistName.length > 40
          ? album.artistName.substring(0, 37) + '...'
          : album.artistName;
      ctx.fillText(artistName, 150, top + 65);

      const points = album.featureScore || 0;
      ctx.fillStyle = 'white';
      ctx.font = 'bold 36px "Courier New"';
      ctx.textAlign = 'right';
      ctx.fillText(`${points} pts`, cardWidth - 30, top + 30);

      ctx.fillStyle = '#AAAAAA';
      ctx.font = '16px "Courier New"';
      ctx.fillText(`${album.ratingCount} ratings`, cardWidth - 30, top + 75);

      const globalRank = album.rank || (page - 1) * limit + index + 1;

      ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
      roundRect(ctx, 15, top + 10, 32, 24, 5);
      ctx.fill();

      ctx.fillStyle = 'white';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = 'bold 14px "Courier New"';
      ctx.fillText(`${globalRank}`, 31, top + 22);
    }

    const textOverlayBuffer = textCanvas.toBuffer('image/png');
    textCanvas.width = 0;
    textCanvas.height = 0;

    ops.push({ input: textOverlayBuffer, left: 0, top: 0 });

    const out = await sharp({
      create: {
        width: canvasWidth,
        height: canvasHeight,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite(ops)
      .png({ compressionLevel: 6 })
      .toBuffer();

    ops.length = 0;
    return out;
  });
}

function roundRect(
  ctx: any,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) {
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

async function updateResponse(interaction: any, data: any) {
  await fetch(
    `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }
  );
}