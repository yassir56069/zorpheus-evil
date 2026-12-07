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

const LASTFM_RED_ICON = 'https://www.last.fm/static/images/lastfm_avatar_twitter.52a5d69a85ac.png';
const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes

// --- Types ---

interface CoverImage {
  url: string;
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

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, { method: 'HEAD', signal: controller.signal });
    clearTimeout(timeoutId);
    return response.ok;
  } catch {
    clearTimeout(timeoutId);
    return false;
  }
}

async function getDominantColor(imageUrl: string): Promise<number | null> {
  try {
    const palette = await Vibrant.from(imageUrl).getPalette();
    const vibrantSwatch = palette.Vibrant || palette.Muted || palette.LightVibrant;
    if (vibrantSwatch?.hex) {
      return parseInt(vibrantSwatch.hex.substring(1), 16);
    }
  } catch {
    /* Silent catch */
  }
  return null;
}

// --- Fetching Logic ---

async function fetchFromMusicBrainz(artist: string, album: string): Promise<CoverImage | null> {
  const userAgent = process.env.MUSICBRAINZ_USER_AGENT;
  if (!userAgent) return null;

  try {
    const musicBrainzUrl = `https://musicbrainz.org/ws/2/release/?query=release:${encodeURIComponent(album)}%20AND%20artist:${encodeURIComponent(artist)}&fmt=json`;
    const mbResponse = await fetch(musicBrainzUrl, { headers: { 'User-Agent': userAgent } });
    if (!mbResponse.ok) return null;

    const mbData = await mbResponse.json();
    const releaseId = mbData.releases?.[0]?.id;
    if (!releaseId) return null;

    const caResponse = await fetch(`https://coverartarchive.org/release/${releaseId}`);
    if (!caResponse.ok) return null;

    const caData = await caResponse.json();
    const frontImage = caData.images?.find((img: { front: boolean }) => img.front);

    if (frontImage?.image && (await isValidImageUrl(frontImage.image))) {
      const color = await getDominantColor(frontImage.image);
      return { url: frontImage.image, source: 'MusicBrainz', color };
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
    const response = await fetch(itunesUrl);
    const data = await response.json();

    if (data.resultCount > 0) {
      const bestMatch = data.results[0];
      const highResUrl = bestMatch.artworkUrl100.replace('100x100', '1000x1000');
      if (await isValidImageUrl(highResUrl)) {
        const color = await getDominantColor(highResUrl);
        return { url: highResUrl, source: 'iTunes', color };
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
    const color = await getDominantColor(highResUrl);
    return { url: highResUrl, source: 'Last.fm', color };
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
    const response = await fetch(url);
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
  coverImage: CoverImage,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  components: any[]
) {
  try {
    const imageResponse = await fetch(coverImage.url);

    if (!imageResponse.ok) {
      console.error(`Failed to download image from ${coverImage.url}`);
      await fetch(`https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`, {
        method: 'PATCH',
        body: JSON.stringify({ embeds: [embedData], components: [] }),
        headers: { 'Content-Type': 'application/json' },
      });
      return;
    }

    const imageBuffer = await imageResponse.arrayBuffer();
    const formData = new FormData();

    embedData.footer = {
      ...embedData.footer,
      text: `${embedData.footer.text} • Source: ${coverImage.source}`,
    };

    const payload = {
      embeds: [embedData],
      components,
      attachments: [{ id: 0, filename: 'cover.png' }],
    };

    formData.append('payload_json', JSON.stringify(payload));
    formData.append('files[0]', new Blob([imageBuffer]), 'cover.png');

    const response = await fetch(
      `https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`,
      { method: 'PATCH', body: formData }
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
    return {
      errorContent: `Could not find album art for **${albumName}** by **${artist}**.`,
    };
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
  const embed = {
    title: albumName,
    description: `-# by **${artist}**`,
    color: currentCover.color || 0xd51007,
    footer: { text: footerText, icon_url: LASTFM_RED_ICON },
  };

  const components = buildComponents(sessionId, 0, covers.length);
  return { embed, currentCover, components };
}

async function resolveAlbumSearch(searchQuery: string, username: string) {
  const apiKey = process.env.LASTFM_API_KEY;
  const apiUrl = `https://ws.audioscrobbler.com/2.0/?method=album.search&album=${encodeURIComponent(searchQuery)}&api_key=${apiKey}&format=json&limit=1`;
  const response = await fetch(apiUrl);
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
  const response = await fetch(apiUrl);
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

    const imageResponse = await fetch(coverImage.url);
    if (!imageResponse.ok) {
      await message.reply({ embeds: [embedData] });
      return;
    }

    const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());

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

  const embed = {
    title: session.album,
    description: `-# by **${session.artist}**`,
    color: currentCover.color || 0xd51007,
    footer: { text: originalFooterText, icon_url: LASTFM_RED_ICON },
  };

  const components = buildComponents(sessionId, newIndex, session.covers.length);

  waitUntil(
    sendFinalResponse(
      interaction.application_id,
      interaction.token,
      embed,
      currentCover,
      components
    )
  );

  return new NextResponse(null, { status: 204 });
}