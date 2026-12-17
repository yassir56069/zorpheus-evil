import {
    APIChatInputApplicationCommandInteraction,
    InteractionResponseType,
    APIApplicationCommandInteractionDataStringOption,
    APIApplicationCommandInteractionDataUserOption,
    ComponentType,
    APIMessageComponentButtonInteraction,
} from 'discord-api-types/v10';
import { NextResponse } from 'next/server';
import { getMusicPageAlbums, saveMusicPageSession, getMusicPageSession, MusicPageOptions } from '@/utils/database/music-page-service';
import { mapLastFmTagToGenre } from '@/utils/database/genre-service';
import { withRenderLock, ChartBusyError } from '@/utils/render-lock';
import sharp from 'sharp';
import { createCanvas, loadImage, Image } from 'canvas';

// libvips keeps an operation cache + spawns a thread pool; both cost RAM on a 512mb box.
// NOTE: these are process-wide, so they also affect any other command using sharp.
sharp.cache(false);
sharp.concurrency(1);

const CARD_WIDTH = 800;
const CARD_HEIGHT = 140;
const COVER_SIZE = 120;
const PAGE_SIZE = 5;
const MAX_COVER_BYTES = 3 * 1024 * 1024;
// Worst-case decode is ~4 bytes/pixel, so 12MP caps a single decode at roughly 48MB
const MAX_COVER_PIXELS = 12_000_000;
// Refuse to start a render if the process is already this close to the 512mb machine limit.
// Native memory (sharp/cairo/sqlite) isn't covered by --max-old-space-size, so watch RSS instead.
const MEMORY_GUARD_BYTES = Number(process.env.MUSIC_PAGE_MAX_RSS_MB ?? 380) * 1024 * 1024;

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(0)}MB`;
function logMem(label: string) {
    if (process.env.MUSIC_PAGE_MEM_LOG !== '1') return;
    const m = process.memoryUsage();
    console.log(`[MUSIC PAGE][mem] ${label} rss=${mb(m.rss)} heapUsed=${mb(m.heapUsed)} external=${mb(m.external)} arrayBuffers=${mb(m.arrayBuffers)}`);
}

// --- TEMPORARY DIAGNOSTICS: remove once the freeze is understood ---
function trace(label: string, t0: number) {
    console.log(`[MUSIC PAGE][trace] +${(performance.now() - t0).toFixed(0)}ms ${label}`);
}

let lagMonitorStarted = false;
/** Logs whenever the event loop was blocked for >1s (a sync native call, e.g. sqlite/canvas, hogging the thread). */
function startLagMonitor() {
    if (lagMonitorStarted) return;
    lagMonitorStarted = true;
    let last = performance.now();
    setInterval(() => {
        const now = performance.now();
        const lag = now - last - 500;
        last = now;
        if (lag > 1000) console.warn(`[EVENT LOOP] blocked for ~${lag.toFixed(0)}ms`);
    }, 500).unref();
}
// --- end diagnostics ---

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

/** Reads a response body but bails out as soon as it exceeds maxBytes (content-length can be missing or lie). */
async function readCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > maxBytes || !res.body) return null;

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
            await reader.cancel();
            return null;
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks, total);
}

/**
 * Downloads a cover and shrinks it to 120x120 immediately, so the full-size image
 * never lives in memory longer than this function call. Returns null on any failure.
 */
async function loadCover(url?: string | null): Promise<Image | null> {
    if (!url) return null;
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) return null;

        const input = await readCapped(res, MAX_COVER_BYTES);
        if (!input) return null;

        // JPEGs use shrink-on-load; sequentialRead streams PNG/WebP rows instead of decoding the whole bitmap at once
        const small = await sharp(input, { limitInputPixels: MAX_COVER_PIXELS, failOn: 'none', sequentialRead: true })
            .resize(COVER_SIZE, COVER_SIZE, { fit: 'cover' })
            .png()
            .toBuffer();

        return await loadImage(small);
    } catch {
        return null;
    }
}

/**
 * Renders the whole page on ONE canvas (~2MB for 5 cards) and processes covers one at a time,
 * instead of one canvas + one sharp composite per album.
 */
export async function createMusicPageImage(albums: any[], page: number, limit: number): Promise<Buffer> {
    const canvas = createCanvas(CARD_WIDTH, Math.max(albums.length, 1) * CARD_HEIGHT);
    const ctx = canvas.getContext('2d');
    const t0 = performance.now();

    for (let index = 0; index < albums.length; index++) {
        const album = albums[index];
        const cover = await loadCover(album.coverArtUrl);
        trace(`render: cover ${index + 1}/${albums.length} ${cover ? 'ok' : 'fallback'}`, t0);

        ctx.save();
        ctx.translate(0, index * CARD_HEIGHT);

        // Card background
        ctx.fillStyle = 'rgba(30,30,30,0.8)';
        roundRect(ctx, 0, 5, CARD_WIDTH, CARD_HEIGHT - 10, 10);
        ctx.fill();

        // Cover art (rounded via clip) or grey fallback
        ctx.save();
        roundRect(ctx, 15, 10, COVER_SIZE, COVER_SIZE, 15);
        ctx.clip();
        if (cover) {
            ctx.drawImage(cover, 15, 10, COVER_SIZE, COVER_SIZE);
        } else {
            ctx.fillStyle = '#323232';
            ctx.fillRect(15, 10, COVER_SIZE, COVER_SIZE);
        }
        ctx.restore();

        // Text
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';

        ctx.fillStyle = 'white';
        ctx.font = 'bold 24px "Courier New", "Noto Sans JP"';
        const albumName = album.name.length > 35 ? album.name.substring(0, 32) + '...' : album.name;
        ctx.fillText(albumName, 150, 30);

        ctx.fillStyle = '#AAAAAA';
        ctx.font = '20px "Courier New", "Noto Sans JP"';
        const artistName = album.artistName.length > 40 ? album.artistName.substring(0, 37) + '...' : album.artistName;
        ctx.fillText(artistName, 150, 65);

        ctx.textAlign = 'right';
        ctx.fillStyle = 'white';
        ctx.font = 'bold 36px "Courier New"';
        ctx.fillText((Number(album.weightedScore) / 2).toFixed(2), CARD_WIDTH - 30, 30);

        ctx.fillStyle = '#AAAAAA';
        ctx.font = '16px "Courier New"';
        ctx.fillText(`${album.ratingCount} ratings`, CARD_WIDTH - 30, 75);

        // Rank badge (top-left of the cover)
        const globalRank = (page - 1) * limit + index + 1;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
        roundRect(ctx, 15, 10, 32, 24, 5);
        ctx.fill();

        ctx.fillStyle = 'white';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = 'bold 14px "Courier New"';
        ctx.fillText(`${globalRank}`, 31, 22);

        ctx.restore();
    }

    trace('render: drawn, encoding png', t0);
    const png = canvas.toBuffer('image/png');
    trace(`render: png encoded ${(png.length / 1024).toFixed(0)}KB`, t0);
    // Setting the size to 0 releases the native cairo surface now instead of waiting for GC
    canvas.width = 0;
    canvas.height = 0;
    return png;
}

async function updateResponse(appId: string, token: string, data: any) {
    await fetch(`https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
    });
}

async function sendMusicPageResponse(appId: string, token: string, sessionId: string, page: number, params: MusicPageOptions) {
    // Fetch one extra row to know whether a next page exists
    const t0 = performance.now();
    startLagMonitor();
    trace(`page ${page} start`, t0);
    logMem(`page ${page} start`);
    const albums = await getMusicPageAlbums(params, page, PAGE_SIZE + 1);
    logMem(`page ${page} after query`);
    trace(`query done, ${albums.length} rows`, t0);

    if (albums.length === 0) {
        await updateResponse(appId, token, { content: `No albums found for your query parameters on page ${page}.`, components: [] });
        return;
    }

    const hasNext = albums.length > PAGE_SIZE;
    const pageAlbums = albums.slice(0, PAGE_SIZE);

    if (process.memoryUsage().rss > MEMORY_GUARD_BYTES) {
        console.warn(`[MUSIC PAGE] Skipping render, rss=${mb(process.memoryUsage().rss)} is over the guard`);
        throw new ChartBusyError();
    }

    const imageBuffer = await withRenderLock(() => createMusicPageImage(pageAlbums, page, PAGE_SIZE));
    logMem(`page ${page} after render`);
    trace('render done', t0);

    const formData = new FormData();
    formData.append('file', new Blob([new Uint8Array(imageBuffer)], { type: 'image/png' }), 'music-page.png');

    const components = [
        {
            type: ComponentType.ActionRow,
            components: [
                {
                    type: ComponentType.Button,
                    style: 1,
                    custom_id: `mpage:${sessionId}:${page - 1}`,
                    label: '◀ Previous',
                    disabled: page <= 1,
                },
                {
                    type: ComponentType.Button,
                    style: 1,
                    custom_id: `mpage:${sessionId}:${page + 1}`,
                    label: 'Next ▶',
                    disabled: !hasNext,
                },
            ],
        },
    ];

    formData.append('payload_json', JSON.stringify({
        content: `### 🎵 Music Page - Page ${page}`,
        components,
        attachments: [], // drop the previous page's image; the new upload is added on top
    }));

    const res = await fetch(`https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`, {
        method: 'PATCH',
        body: formData,
    });
    if (!res.ok) console.error('[MUSIC PAGE] Discord PATCH failed:', res.status, await res.text());
    trace(`discord PATCH ${res.status}`, t0);
}

const BUSY_MESSAGE = '⏳ The bot is busy rendering other images right now. Please try again in a moment.';

async function processCommand(interaction: APIChatInputApplicationCommandInteraction) {
    try {
        const actingUserId = interaction.member?.user.id || interaction.user?.id;
        if (!actingUserId) return;

        const options = interaction.data.options || [];

        const rawGenres = (options.find(o => o.name === 'genres') as APIApplicationCommandInteractionDataStringOption)?.value;
        const rawArtists = (options.find(o => o.name === 'artists') as APIApplicationCommandInteractionDataStringOption)?.value;
        const rawTitles = (options.find(o => o.name === 'titles') as APIApplicationCommandInteractionDataStringOption)?.value;
        const userId = (options.find(o => o.name === 'user') as APIApplicationCommandInteractionDataUserOption)?.value;
        const rawMinRating = (options.find(o => o.name === 'rating_filter') as any)?.value;
        const minRating = rawMinRating !== undefined ? Number(rawMinRating) : undefined;
        const sort = ((options.find(o => o.name === 'sort') as APIApplicationCommandInteractionDataStringOption)?.value || 'highest') as 'highest' | 'popular' | 'unrated' | 'recent';

        const genres = rawGenres ? rawGenres.split(',').map(g => mapLastFmTagToGenre(g.trim())).filter(Boolean) as string[] : [];
        const artists = rawArtists ? rawArtists.split(',').map(a => a.trim()).filter(Boolean) : [];
        const titles = rawTitles ? rawTitles.split(',').map(t => t.trim()).filter(Boolean) : [];

        const params: MusicPageOptions = { genres, artists, titles, userId, minRating, sort, actingUserId };

        // Session only stores the (tiny) filter params so buttons can rebuild the query; custom_id is limited to 100 chars.
        const sessionId = await saveMusicPageSession(params);
        await sendMusicPageResponse(interaction.application_id, interaction.token, sessionId, 1, params);
    } catch (e) {
        if (e instanceof ChartBusyError) {
            await updateResponse(interaction.application_id, interaction.token, { content: BUSY_MESSAGE });
            return;
        }
        console.error('[MUSIC PAGE] Error generating:', e);
        await updateResponse(interaction.application_id, interaction.token, { content: 'An error occurred while generating the music page.' });
    }
}

async function processButton(interaction: APIMessageComponentButtonInteraction, sessionId: string, page: number) {
    try {
        const params = await getMusicPageSession(sessionId);
        if (!params) {
            await updateResponse(interaction.application_id, interaction.token, { content: 'This music page session has expired.', components: [] });
            return;
        }
        await sendMusicPageResponse(interaction.application_id, interaction.token, sessionId, page, params);
    } catch (e) {
        if (e instanceof ChartBusyError) {
            // Keep the current image/buttons, just tell the user to click again
            await updateResponse(interaction.application_id, interaction.token, { content: BUSY_MESSAGE });
            return;
        }
        console.error('[MUSIC PAGE] Button error:', e);
    }
}

/**
 * Acks the interaction through Discord's REST callback and WAITS for it to land before any work starts.
 * Returning the deferred response from the route isn't enough here: libsql's local file client runs
 * queries synchronously, so the DB work kicked off right after waitUntil() can hog the event loop and
 * delay the HTTP response past Discord's 3s limit.
 */
async function ackInteraction(
    interaction: { id: string; token: string },
    type: InteractionResponseType.DeferredChannelMessageWithSource | InteractionResponseType.DeferredMessageUpdate
) {
    const res = await fetch(`https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type }),
    });
    if (!res.ok) console.error('[MUSIC PAGE] Ack failed:', res.status, await res.text());
}

export async function handleMusicPage(
    interaction: APIChatInputApplicationCommandInteraction,
    waitUntil: (promise: Promise<any>) => void
) {
    const t0 = performance.now();
    await ackInteraction(interaction, InteractionResponseType.DeferredChannelMessageWithSource);
    trace('slash command acked', t0);
    waitUntil(processCommand(interaction));
    return new NextResponse(null, { status: 204 });
}

export async function handleMusicPageButton(
    interaction: APIMessageComponentButtonInteraction,
    waitUntil: (promise: Promise<any>) => void
) {
    const [, sessionId, pageStr] = interaction.data.custom_id.split(':');
    const page = parseInt(pageStr, 10);

    const t0 = performance.now();
    await ackInteraction(interaction, InteractionResponseType.DeferredMessageUpdate);
    trace('button acked', t0);
    waitUntil(processButton(interaction, sessionId, page));
    return new NextResponse(null, { status: 204 });
}
