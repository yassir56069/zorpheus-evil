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
const MAX_COVER_BYTES = 5 * 1024 * 1024;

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

/**
 * Downloads a cover and shrinks it to 120x120 immediately, so the full-size image
 * never lives in memory longer than this function call. Returns null on any failure.
 */
async function loadCover(url?: string | null): Promise<Image | null> {
    if (!url) return null;
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) return null;

        const declared = Number(res.headers.get('content-length') ?? 0);
        if (declared > MAX_COVER_BYTES) return null;

        const input = Buffer.from(await res.arrayBuffer());
        if (input.length > MAX_COVER_BYTES) return null;

        // sharp uses shrink-on-load for JPEGs, so big covers are never fully decoded
        const small = await sharp(input, { limitInputPixels: 50_000_000, failOn: 'none' })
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

    for (let index = 0; index < albums.length; index++) {
        const album = albums[index];
        const cover = await loadCover(album.coverArtUrl);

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

    return canvas.toBuffer('image/png');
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
    const albums = await getMusicPageAlbums(params, page, PAGE_SIZE + 1);

    if (albums.length === 0) {
        await updateResponse(appId, token, { content: `No albums found for your query parameters on page ${page}.`, components: [] });
        return;
    }

    const hasNext = albums.length > PAGE_SIZE;
    const pageAlbums = albums.slice(0, PAGE_SIZE);

    const imageBuffer = await withRenderLock(() => createMusicPageImage(pageAlbums, page, PAGE_SIZE));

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

    await fetch(`https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`, {
        method: 'PATCH',
        body: formData,
    });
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
    await fetch(`https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type }),
    });
}

export async function handleMusicPage(
    interaction: APIChatInputApplicationCommandInteraction,
    waitUntil: (promise: Promise<any>) => void
) {
    await ackInteraction(interaction, InteractionResponseType.DeferredChannelMessageWithSource);
    waitUntil(processCommand(interaction));
    return new NextResponse(null, { status: 204 });
}

export async function handleMusicPageButton(
    interaction: APIMessageComponentButtonInteraction,
    waitUntil: (promise: Promise<any>) => void
) {
    const [, sessionId, pageStr] = interaction.data.custom_id.split(':');
    const page = parseInt(pageStr, 10);

    await ackInteraction(interaction, InteractionResponseType.DeferredMessageUpdate);
    waitUntil(processButton(interaction, sessionId, page));
    return new NextResponse(null, { status: 204 });
}
