// app/commands/cover.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataStringOption,
  APIApplicationCommandInteractionDataBooleanOption,
  APIMessageComponentButtonInteraction,
  ButtonStyle,
  ComponentType,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import { Vibrant } from 'node-vibrant/node';
import { generateSlug, syncAlbumCover } from '@/utils/database/album-service';
import { getUserLastFM } from '@/utils/database/user-service';
import { linkAlbumGenres } from '@/utils/database/genre-service';
import { waitUntil } from '@/utils/background';
import { resolvePlaceholder, type PlaceholderImage } from '@/utils/database/placeholder-service';

const LASTFM_RED_ICON = 'https://www.last.fm/static/images/lastfm_avatar_twitter.52a5d69a85ac.png';
const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB cap for 512MB VM + Discord limits
const MAX_COLOR_SAMPLE_BYTES = 2 * 1024 * 1024; // 2 MB cap for Vibrant color extraction
const FETCH_TIMEOUT_MS = 8000;

// --- Types ---

interface CoverImage {
  url: string;
  colorUrl: string;
  source: 'iTunes' | 'MusicBrainz' | 'Last.fm';
  color: number | null;
}

interface CoverSession {
  userId: string;
  artist: string;
  album: string;
  covers: CoverImage[];
  currentIndex: number;
  expiresAt: number;
}

// --- In-Memory Session Store (replaces @vercel/kv on Fly.io) ---

const globalForCover = globalThis as unknown as {
  coverSessions?: Map<string, CoverSession>;
};

function getSessionStore(): Map<string, CoverSession> {
  if (!globalForCover.coverSessions) {
    globalForCover.coverSessions = new Map<string, CoverSession>();
  }
  return globalForCover.coverSessions;
}

function setCoverSession(sessionId: string, session: Omit<CoverSession, 'expiresAt'>) {
  const store = getSessionStore();
  const now = Date.now();

  // Opportunistic cleanup of expired sessions
  for (const [key, val] of store.entries()) {
    if (val.expiresAt <= now) store.delete(key);
  }

  store.set(sessionId, { ...session, expiresAt: now + SESSION_TTL_MS });
}

function getCoverSession(sessionId: string): CoverSession | null {
  const store = getSessionStore();
  const session = store.get(sessionId);
  if (!session) return null;

  if (session.expiresAt <= Date.now()) {
    store.delete(sessionId);
    return null;
  }
  return session;
}

// --- Helper Functions ---

async function isValidImageUrl(url: string | null | undefined, timeout = 2500): Promise<boolean> {
  if (!url) return false;
  if (url.includes('2a96cbd8b46e442fc41c2b86b821562f')) return false;

  try {
    const response = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) return false;

    const contentType = response.headers.get('content-type');
    if (contentType && !contentType.startsWith('image/')) return false;

    const contentLength = Number(response.headers.get('content-length') || '0');
    if (contentLength > MAX_IMAGE_BYTES) return false;

    return true;
  } catch {
    return false;
  }
}

async function fetchImageBytes(
  url: string,
  maxBytes = MAX_IMAGE_BYTES,
  timeoutMs = FETCH_TIMEOUT_MS
): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const contentType = response.headers.get('content-type');
    if (contentType && !contentType.startsWith('image/')) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const contentLength = Number(response.headers.get('content-length') || '0');
    if (contentLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    if (!response.body) {
      const buf = new Uint8Array(await response.arrayBuffer());
      return buf.byteLength <= maxBytes ? buf : null;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;

        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => {});
      return null;
    }

    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  } catch {
    return null;
  }
}

async function getDominantColor(imageUrl: string): Promise<number | null> {
  try {
    const bytes = await fetchImageBytes(imageUrl, MAX_COLOR_SAMPLE_BYTES, 5000);
    if (!bytes) return null;

    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const palette = await Vibrant.from(buffer).getPalette();
    const vibrantSwatch = palette.Vibrant || palette.Muted || palette.LightVibrant;
    if (vibrantSwatch?.hex) {
      return parseInt(vibrantSwatch.hex.substring(1), 16);
    }
  } catch {
    /* Silent catch */
  }
  return null;
}

async function ensureCoverColor(cover: CoverImage): Promise<number | null> {
  if (cover.color !== null) return cover.color;
  cover.color = await getDominantColor(cover.colorUrl);
  return cover.color;
}

// --- Fetching Logic ---

interface CAAImage {
  front?: boolean;
  image?: string;
  thumbnails?: {
    '250'?: string;
    '500'?: string;
    '1200'?: string;
    small?: string;
    large?: string;
  };
}

async function fetchFromMusicBrainz(artist: string, album: string): Promise<CoverImage | null> {
  const userAgent = process.env.MUSICBRAINZ_USER_AGENT;
  if (!userAgent) return null;

  try {
    const musicBrainzUrl = `https://musicbrainz.org/ws/2/release/?query=release:${encodeURIComponent(album)}%20AND%20artist:${encodeURIComponent(artist)}&fmt=json`;
    const mbResponse = await fetch(musicBrainzUrl, {
      headers: { 'User-Agent': userAgent },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!mbResponse.ok) return null;

    const mbData = await mbResponse.json();
    const releaseId = mbData.releases?.[0]?.id;
    if (!releaseId) return null;

    const caResponse = await fetch(`https://coverartarchive.org/release/${releaseId}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!caResponse.ok) return null;

    const caData = await caResponse.json();
    const frontImage: CAAImage | undefined = caData.images?.find((img: CAAImage) => img.front);
    if (!frontImage) return null;

    // Prefer bounded Cover Art Archive thumbnails over raw unresized scans
    const displayUrl =
      frontImage.thumbnails?.['1200'] ||
      frontImage.thumbnails?.large ||
      frontImage.thumbnails?.['500'] ||
      frontImage.image;

    const colorUrl =
      frontImage.thumbnails?.['250'] ||
      frontImage.thumbnails?.small ||
      frontImage.thumbnails?.['500'] ||
      displayUrl;

    if (displayUrl && colorUrl && (await isValidImageUrl(displayUrl))) {
      return { url: displayUrl, colorUrl, source: 'MusicBrainz', color: null };
    }
  } catch (e) {
    console.error('MB Error', e);
  }
  return null;
}

async function fetchFromITunes(artist: string, album: string): Promise<CoverImage | null> {
  try {
    const searchTerm = `${artist} ${album}`;
    const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(searchTerm)}&entity=album&limit=1`;
    const response = await fetch(itunesUrl, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;

    const data = await response.json();

    if (data.resultCount > 0) {
      const thumbUrl: string | undefined = data.results[0]?.artworkUrl100;
      if (!thumbUrl) return null;

      const highResUrl = thumbUrl.replace('100x100', '1000x1000');
      if (await isValidImageUrl(highResUrl)) {
        return { url: highResUrl, colorUrl: thumbUrl, source: 'iTunes', color: null };
      }
    }
  } catch (e) {
    console.error('iTunes Error', e);
  }
  return null;
}

async function processLastFmUrl(url: string | null): Promise<CoverImage | null> {
  if (!url) return null;
  const highResUrl = url.replace(/\/\d+x\d+\//, '/1000x1000/');
  if (await isValidImageUrl(highResUrl)) {
    return { url: highResUrl, colorUrl: url, source: 'Last.fm', color: null };
  }
  return null;
}

async function collectAllCovers(
  artist: string,
  album: string,
  lastFmUrl: string | null
): Promise<CoverImage[]> {
  const results = await Promise.allSettled([
    fetchFromITunes(artist, album),
    fetchFromMusicBrainz(artist, album),
    processLastFmUrl(lastFmUrl),
  ]);

  const covers: CoverImage[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) {
      if (!covers.some((c) => c.url === result.value!.url)) {
        covers.push(result.value);
      }
    }
  }

  const priority = { iTunes: 0, MusicBrainz: 1, 'Last.fm': 2 };
  covers.sort((a, b) => priority[a.source] - priority[b.source]);
  return covers;
}

async function fetchAlbumTags(artist: string, album: string): Promise<string[]> {
  const apiKey = process.env.LASTFM_API_KEY;
  if (!apiKey || !album) return [];

  try {
    const url = `https://ws.audioscrobbler.com/2.0/?method=album.getinfo&api_key=${apiKey}&artist=${encodeURIComponent(artist)}&album=${encodeURIComponent(album)}&format=json`;
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) return [];
    const data = await response.json();

    if (data.album?.tags?.tag) {
      const tags = Array.isArray(data.album.tags.tag)
        ? data.album.tags.tag
        : [data.album.tags.tag];
      return tags.map((t: { name: string }) => t.name);
    }
  } catch (e) {
    console.error('Error fetching Last.fm tags:', e);
  }
  return [];
}

// --- Response Helpers ---

function buildComponents(sessionId: string, current: number, total: number) {
  if (total <= 1) return [];

  return [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          custom_id: `cov_prev_${sessionId}`,
          style: ButtonStyle.Secondary,
          label: '◀',
          disabled: current === 0,
        },
        {
          type: ComponentType.Button,
          custom_id: `cov_stat_${sessionId}`,
          style: ButtonStyle.Secondary,
          label: `${current + 1} / ${total}`,
          disabled: true,
        },
        {
          type: ComponentType.Button,
          custom_id: `cov_next_${sessionId}`,
          style: ButtonStyle.Secondary,
          label: '▶',
          disabled: current === total - 1,
        },
      ],
    },
  ];
}

async function sendFinalResponse(
  appId: string,
  token: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  embedData: any,
  coverImage: CoverImage | PlaceholderImage,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  components: any[]
) {
  try {
    let imageBytes: Uint8Array<ArrayBuffer>;
    let filename = 'cover.png';

    const footerEmbed = {
      ...embedData,
      footer: {
        ...embedData.footer,
        text: `${embedData.footer.text} • Source: ${coverImage.source}`,
      },
    };

    if ('buffer' in coverImage) {
      // Placeholder: bytes come straight from the DB, no download needed
      imageBytes = new Uint8Array(coverImage.buffer);
      filename = `cover.${coverImage.filename.split('.').pop() ?? 'png'}`;
    } else {
      const downloaded = await fetchImageBytes(coverImage.url);

      if (!downloaded) {
        console.error(`Failed to download image from ${coverImage.url}`);
        await fetch(`https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`, {
          method: 'PATCH',
          body: JSON.stringify({ embeds: [footerEmbed], components }),
          headers: { 'Content-Type': 'application/json' },
        });
        return;
      }
      imageBytes = downloaded;
    }

    const formData = new FormData();

    const payload = {
      embeds: [footerEmbed],
      components,
      attachments: [{ id: 0, filename }],
    };

    formData.append('payload_json', JSON.stringify(payload));
    formData.append('files[0]', new Blob([imageBytes]), filename);

    const response = await fetch(
      `https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`,
      { method: 'PATCH', body: formData, signal: AbortSignal.timeout(15000) }
    );

    if (!response.ok) {
      console.error(`Discord API Error: ${response.status}`);
    }
  } catch (error) {
    console.error('Error sending combined response:', error);
  }
}

// --- Shared Core Builder (for /cover and .cover) ---

async function prepareCoverData(params: {
  sessionId: string;
  userId: string;
  artist: string;
  albumName: string;
  rawLastFmUrl: string | null;
  footerText: string;
}) {
  const { sessionId, userId, artist, albumName, rawLastFmUrl, footerText } = params;
  const covers = await collectAllCovers(artist, albumName, rawLastFmUrl);

  if (covers.length === 0) {
    // No art found: fall back to the user's placeholder, else the default one.
    // Nothing is synced/stored for the album, and there are no ◀ ▶ buttons.
    const placeholder = await resolvePlaceholder(userId);
    if (!placeholder) {
      return {
        errorContent: `Could not find album art for **${albumName}** by **${artist}**.`,
      };
    }

    const embed = {
      title: albumName,
      description: `-# by **${artist}**\n-# No album art found, showing a placeholder`,
      color: 0xd51007,
      footer: { text: footerText, icon_url: LASTFM_RED_ICON },
    };
    return { embed, currentCover: placeholder as CoverImage | PlaceholderImage, components: [] };
  }

  const bestCover = covers[0].url;

  if (userId !== '508817156847173632' && albumName) {
    waitUntil(
      (async () => {
        await syncAlbumCover(artist, albumName, bestCover, userId);
        const lastfmTags = await fetchAlbumTags(artist, albumName);
        if (lastfmTags.length > 0) {
          const slug = generateSlug(artist, albumName);
          await linkAlbumGenres(slug, lastfmTags, userId);
        }
      })()
    );
  }

  setCoverSession(sessionId, {
    userId,
    artist,
    album: albumName,
    covers,
    currentIndex: 0,
  });

  const currentCover = covers[0];
  const color = await ensureCoverColor(currentCover);

  const embed = {
    title: albumName,
    description: `-# by **${artist}**`,
    color: color || 0xd51007,
    footer: { text: footerText, icon_url: LASTFM_RED_ICON },
  };

  const components = buildComponents(sessionId, 0, covers.length);
  return { embed, currentCover: currentCover as CoverImage | PlaceholderImage, components };
}

async function resolveAlbumSearch(searchQuery: string, username: string) {
  const apiKey = process.env.LASTFM_API_KEY;
  const apiUrl = `https://ws.audioscrobbler.com/2.0/?method=album.search&album=${encodeURIComponent(searchQuery)}&api_key=${apiKey}&format=json&limit=1`;
  const response = await fetch(apiUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  const data = await response.json();
  const albumData = data.results?.albummatches?.album?.[0];

  if (!albumData) {
    return { errorContent: `Could not find album \`${searchQuery}\`.` };
  }

  const artist: string = albumData.artist;
  const albumName: string = albumData.name;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const lastFmUrl: string | null =
    albumData.image?.find((img: any) => img.size === 'extralarge')?.['#text'] ||
    albumData.image?.at(-1)?.['#text'] ||
    null;

  return {
    artist,
    albumName,
    lastFmUrl,
    footerText: `Searched by: ${username}`,
  };
}

async function resolveUserScrobble(lastfmUsername: string, applyYoutubeScrobbleFix: boolean) {
  const apiKey = process.env.LASTFM_API_KEY;
  const apiUrl = `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${encodeURIComponent(lastfmUsername)}&api_key=${apiKey}&format=json&limit=1`;
  const response = await fetch(apiUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  const data = await response.json();

  if (data.error || !data.recenttracks?.track?.length) {
    return { errorContent: `Could not find any recent tracks for user \`${lastfmUsername}\`.` };
  }

  const track = data.recenttracks.track[0];
  let artist: string = track.artist['#text'];
  const albumName: string = track.album['#text'];

  if (applyYoutubeScrobbleFix && artist.endsWith(' - Topic')) {
    artist = artist.replace(/\s-\sTopic\s*-?$/i, '').trim();
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const lastFmUrl: string | null =
    track.image?.find((img: any) => img.size === 'extralarge')?.['#text'] ||
    track.image?.at(-1)?.['#text'] ||
    null;
  const isNowPlaying = track['@attr']?.nowplaying;
  const footerText = isNowPlaying
    ? `Currently listening: ${lastfmUsername}`
    : `Last scrobbled by: ${lastfmUsername}`;

  return { artist, albumName, lastFmUrl, footerText };
}

// --- Slash Command (/cover) ---

export async function handleCover(interaction: APIChatInputApplicationCommandInteraction) {
  const options = interaction.data.options ?? [];
  const searchOption = options.find((opt) => opt.name === 'search') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;
  const youtubeScrobbleOption = options.find((opt) => opt.name === 'youtube_scrobble') as
    | APIApplicationCommandInteractionDataBooleanOption
    | undefined;
  const applyYoutubeScrobbleFix = youtubeScrobbleOption?.value !== false;

  const discordUserId = interaction.member?.user.id || interaction.user?.id || '';
  const discordUsername =
    interaction.member?.user.username || interaction.user?.username || 'Unknown';

  let lastfmUsername: string | null = null;
  if (!searchOption) {
    lastfmUsername = await getUserLastFM(discordUserId);
    if (!lastfmUsername) {
      return NextResponse.json({
        type: InteractionResponseType.ChannelMessageWithSource,
        data: {
          content: `You must register first.`,
          flags: 1 << 6,
        },
      });
    }
  }

  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
      headers: { 'Content-Type': 'application/json' },
    }
  );

  const webhookUrl = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;

  waitUntil(
    (async () => {
      try {
        const resolved = searchOption
          ? await resolveAlbumSearch(searchOption.value, discordUsername)
          : await resolveUserScrobble(lastfmUsername!, applyYoutubeScrobbleFix);

        if ('errorContent' in resolved && resolved.errorContent) {
          await fetch(webhookUrl, {
            method: 'PATCH',
            body: JSON.stringify({ content: resolved.errorContent }),
            headers: { 'Content-Type': 'application/json' },
          });
          return;
        }

        const prepared = await prepareCoverData({
          sessionId: interaction.id,
          userId: discordUserId,
          artist: resolved.artist!,
          albumName: resolved.albumName!,
          rawLastFmUrl: resolved.lastFmUrl!,
          footerText: resolved.footerText!,
        });

        if (prepared.errorContent) {
          await fetch(webhookUrl, {
            method: 'PATCH',
            body: JSON.stringify({ content: prepared.errorContent }),
            headers: { 'Content-Type': 'application/json' },
          });
          return;
        }

        await sendFinalResponse(
          interaction.application_id,
          interaction.token,
          prepared.embed,
          prepared.currentCover!,
          prepared.components!
        );
      } catch (error) {
        console.error('[/cover Error]', error);
        await fetch(webhookUrl, {
          method: 'PATCH',
          body: JSON.stringify({ content: 'An error occurred while fetching album art.' }),
          headers: { 'Content-Type': 'application/json' },
        });
      }
    })()
  );

  return new NextResponse(null, { status: 204 });
}

// --- Prefix Command (.cover) ---

export async function handlePrefixCover(message: Message, args: string[]) {
  if ('sendTyping' in message.channel) {
    await message.channel.sendTyping().catch(() => {});
  }

  const discordUserId = message.author.id;
  const searchQuery = args.join(' ').trim();

  try {
    let resolved;
    if (searchQuery) {
      resolved = await resolveAlbumSearch(searchQuery, message.author.username);
    } else {
      const lastfmUsername = await getUserLastFM(discordUserId);
      if (!lastfmUsername) {
        await message.reply({ content: `You must register first.` });
        return;
      }
      resolved = await resolveUserScrobble(lastfmUsername, true);
    }

    if ('errorContent' in resolved && resolved.errorContent) {
      await message.reply({ content: resolved.errorContent });
      return;
    }

    const prepared = await prepareCoverData({
      sessionId: message.id,
      userId: discordUserId,
      artist: resolved.artist!,
      albumName: resolved.albumName!,
      rawLastFmUrl: resolved.lastFmUrl!,
      footerText: resolved.footerText!,
    });

    if (prepared.errorContent) {
      await message.reply({ content: prepared.errorContent });
      return;
    }

    const coverImage = prepared.currentCover!;
    const embedData = {
      ...prepared.embed!,
      footer: {
        ...prepared.embed!.footer,
        text: `${prepared.embed!.footer.text} • Source: ${coverImage.source}`,
      },
    };

    if ('buffer' in coverImage) {
      await message.reply({
        embeds: [embedData],
        files: [{ attachment: coverImage.buffer, name: coverImage.filename }],
      });
      return;
    }

    const imageBytes = await fetchImageBytes(coverImage.url);
    if (!imageBytes) {
      await message.reply({
        embeds: [embedData],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        components: prepared.components as any,
      });
      return;
    }

    const imageBuffer = Buffer.from(imageBytes.buffer, imageBytes.byteOffset, imageBytes.byteLength);

    await message.reply({
      embeds: [embedData],
      files: [{ attachment: imageBuffer, name: 'cover.png' }],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      components: prepared.components as any,
    });
  } catch (error) {
    console.error('[.cover Error]', error);
    await message.reply({ content: 'An error occurred while fetching album art.' });
  }
}

// --- Button Interaction Handler (◀ / ▶) ---

export async function handleCoverButtonInteraction(
  interaction: APIMessageComponentButtonInteraction
) {
  const customId = interaction.data.custom_id;
  const [, action, sessionId] = customId.split('_');
  const actingUserId = interaction.member?.user.id || interaction.user?.id || '';

  const session = getCoverSession(sessionId);

  if (!session) {
    await fetch(
      `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
      {
        method: 'POST',
        body: JSON.stringify({ type: InteractionResponseType.DeferredMessageUpdate }),
        headers: { 'Content-Type': 'application/json' },
      }
    );
    await fetch(
      `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`,
      {
        method: 'PATCH',
        body: JSON.stringify({ components: [] }),
        headers: { 'Content-Type': 'application/json' },
      }
    );
    return new NextResponse(null, { status: 204 });
  }

  if (actingUserId !== session.userId) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: "This button isn't for you!", flags: 1 << 6 },
    });
  }

  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      body: JSON.stringify({ type: InteractionResponseType.DeferredMessageUpdate }),
      headers: { 'Content-Type': 'application/json' },
    }
  );

  let newIndex = session.currentIndex;
  if (action === 'prev') newIndex = Math.max(0, newIndex - 1);
  if (action === 'next') newIndex = Math.min(session.covers.length - 1, newIndex + 1);

  if (newIndex === session.currentIndex) {
    return new NextResponse(null, { status: 204 });
  }

  setCoverSession(sessionId, {
    userId: session.userId,
    artist: session.artist,
    album: session.album,
    covers: session.covers,
    currentIndex: newIndex,
  });

  const currentCover = session.covers[newIndex];
  const originalEmbed = interaction.message.embeds[0];
  const originalFooterText =
    originalEmbed?.footer?.text?.split(' • Source:')[0] || `Album: ${session.album}`;

  const components = buildComponents(sessionId, newIndex, session.covers.length);

  waitUntil(
    (async () => {
      const color = await ensureCoverColor(currentCover);
      const embed = {
        title: session.album,
        description: `-# by **${session.artist}**`,
        color: color || 0xd51007,
        footer: { text: originalFooterText, icon_url: LASTFM_RED_ICON },
      };

      await sendFinalResponse(
        interaction.application_id,
        interaction.token,
        embed,
        currentCover,
        components
      );
    })()
  );

  return new NextResponse(null, { status: 204 });
}