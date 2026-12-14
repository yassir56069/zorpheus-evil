// app/commands/rc.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataStringOption,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import { db } from '@/utils/db';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type WaitUntilFn = (promise: Promise<any>) => void;

// --- Shared cover helpers (re-used by featured.ts) ---

export async function fetchImageBuffer(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch image: ${response.statusText} for URL: ${url}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

function normalizeString(str: string): string {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

export async function isValidImageUrl(
  url: string | null | undefined,
  timeout = 2500
): Promise<boolean> {
  if (!url) return false;
  if (
    url ===
    'https://lastfm.freetls.fastly.net/i/u/300x300/2a96cbd8b46e442fc41c2b86b821562f.png'
  ) {
    return false;
  }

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

async function findCoverOnMusicBrainz(artist: string, album: string): Promise<string | null> {
  const userAgent = process.env.MUSICBRAINZ_USER_AGENT;
  if (!userAgent) return null;

  try {
    const musicBrainzUrl = `https://musicbrainz.org/ws/2/release/?query=release:${encodeURIComponent(
      album
    )}%20AND%20artist:${encodeURIComponent(artist)}&fmt=json`;
    const mbResponse = await fetch(musicBrainzUrl, { headers: { 'User-Agent': userAgent } });
    if (!mbResponse.ok) return null;

    const mbData = await mbResponse.json();
    const releaseId = mbData.releases?.[0]?.id;
    if (!releaseId) return null;

    const coverArtUrl = `https://coverartarchive.org/release/${releaseId}`;
    const caResponse = await fetch(coverArtUrl);
    if (!caResponse.ok) return null;

    const caData = await caResponse.json();
    const frontImage = caData.images?.find((img: { front: boolean }) => img.front);
    return frontImage?.image || null;
  } catch (error) {
    console.error('Error fetching from MusicBrainz/Cover Art Archive:', error);
    return null;
  }
}

export async function findCoverArt(artist: string, album: string): Promise<string | null> {
  try {
    const searchTerm = `${artist} ${album}`;
    const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(
      searchTerm
    )}&entity=album&limit=5`;
    const response = await fetch(itunesUrl);
    const data = await response.json();

    if (data.resultCount > 0) {
      const bestMatch =
        data.results.find(
          (r: { collectionName: string }) =>
            r.collectionName.toLowerCase() === album.toLowerCase()
        ) || data.results[0];
      return bestMatch.artworkUrl100.replace('100x100', '1000x1000');
    }
  } catch (error) {
    console.error('Error fetching from iTunes:', error);
  }

  const musicBrainzArt = await findCoverOnMusicBrainz(artist, album);
  if (musicBrainzArt) return musicBrainzArt;

  return null;
}

// --- DB & Cover Lookup Core Logic ---

async function getLastfmUsername(discordUserId: string): Promise<string | null> {
  const result = await db.execute({
    sql: 'SELECT userLastFMUserName FROM users WHERE userDiscordId = ? LIMIT 1',
    args: [discordUserId],
  });
  const row = result.rows[0] as { userLastFMUserName?: string | null } | undefined;
  return row?.userLastFMUserName || null;
}

interface RcResult {
  imageBuffer?: Buffer;
  errorContent?: string;
}

async function resolveCoverBySearch(initialSearchQuery: string): Promise<RcResult> {
  const apiKey = process.env.LASTFM_API_KEY;
  let finalAlbumArtUrl: string | null = null;

  const searchQueries = [initialSearchQuery, normalizeString(initialSearchQuery)].filter(
    (v, i, a) => a.indexOf(v) === i
  );

  for (const query of searchQueries) {
    const apiUrl = `https://ws.audioscrobbler.com/2.0/?method=album.search&album=${encodeURIComponent(
      query
    )}&api_key=${apiKey}&format=json&limit=1`;
    const response = await fetch(apiUrl);
    const data = await response.json();

    if (data.error || !data.results?.albummatches?.album?.[0]) continue;

    const album = data.results.albummatches.album[0];
    const artUrl = album.image.find(
      (img: { size: string }) => img.size === 'extralarge'
    )?.['#text'];

    if (await isValidImageUrl(artUrl)) {
      finalAlbumArtUrl = artUrl;
    } else {
      finalAlbumArtUrl = await findCoverArt(album.artist, album.name);
    }

    if (finalAlbumArtUrl) break;
  }

  if (!finalAlbumArtUrl) {
    return { errorContent: `Could not find album art for \`${initialSearchQuery}\`.` };
  }

  finalAlbumArtUrl = finalAlbumArtUrl.replace(/\/\d+x\d+\//, '/1000x1000/');
  const imageBuffer = await fetchImageBuffer(finalAlbumArtUrl);
  return { imageBuffer };
}

async function resolveCoverByUser(lastfmUsername: string): Promise<RcResult> {
  const apiKey = process.env.LASTFM_API_KEY;
  const apiUrl = `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${encodeURIComponent(
    lastfmUsername
  )}&api_key=${apiKey}&format=json&limit=1`;

  const response = await fetch(apiUrl);
  const data = await response.json();

  if (data.error || !data.recenttracks || data.recenttracks.track.length === 0) {
    return {
      errorContent: `Could not find any recent tracks for user \`${lastfmUsername}\`.`,
    };
  }

  const track = data.recenttracks.track[0];
  let albumArtUrl = track.image.find(
    (img: { size: string }) => img.size === 'extralarge'
  )?.['#text'];

  if (!(await isValidImageUrl(albumArtUrl))) {
    albumArtUrl = await findCoverArt(track.artist['#text'], track.album['#text']);
  }

  if (!albumArtUrl) {
    return {
      errorContent: `Could not find album art for **${track.name}** by **${track.artist['#text']}**.`,
    };
  }

  albumArtUrl = albumArtUrl.replace(/\/\d+x\d+\//, '/1000x1000/');
  const imageBuffer = await fetchImageBuffer(albumArtUrl);
  return { imageBuffer };
}

async function patchOriginalWithRcResult(
  interaction: APIChatInputApplicationCommandInteraction,
  result: RcResult
) {
  const url = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;

  if (result.imageBuffer) {
    const formData = new FormData();
    formData.append('file', new Blob([Uint8Array.from(result.imageBuffer)], { type: 'image/png' }), 'cover.png');
    await fetch(url, { method: 'PATCH', body: formData });
  } else {
    await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: result.errorContent || 'An error occurred while processing your request.',
      }),
    });
  }
}

// --- Slash command handler (/rc) ---

export async function handleRc(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil?: WaitUntilFn
) {
  const options = interaction.data.options;
  const searchOption = options?.find((opt) => opt.name === 'search') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;

  if (searchOption?.value) {
    const query = searchOption.value;
    const task = async () => {
      try {
        const result = await resolveCoverBySearch(query);
        await patchOriginalWithRcResult(interaction, result);
      } catch (error) {
        console.error('[Slash /rc search Error]', error);
        await patchOriginalWithRcResult(interaction, {
          errorContent: 'An error occurred while processing your request.',
        });
      }
    };

    if (waitUntil) waitUntil(task());
    else void task();

    return NextResponse.json({
      type: InteractionResponseType.DeferredChannelMessageWithSource,
    });
  }

  const discordUserId = interaction.member?.user.id || interaction.user?.id || '';
  const lastfmUsername = await getLastfmUsername(discordUserId);

  if (!lastfmUsername) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: {
        content:
          'Please register your Last.fm username with `/join` first, or use the `/rc search:<album name>` option.',
        flags: 1 << 6,
      },
    });
  }

  const task = async () => {
    try {
      const result = await resolveCoverByUser(lastfmUsername);
      await patchOriginalWithRcResult(interaction, result);
    } catch (error) {
      console.error('[Slash /rc user Error]', error);
      await patchOriginalWithRcResult(interaction, {
        errorContent: 'An error occurred while fetching data from Last.fm.',
      });
    }
  };

  if (waitUntil) waitUntil(task());
  else void task();

  return NextResponse.json({
    type: InteractionResponseType.DeferredChannelMessageWithSource,
  });
}

// --- Prefix command handler (.rc [search]) ---

export async function handlePrefixRc(message: Message, args: string[]) {
  const query = args.join(' ').trim();

  if (query) {
    const statusMsg = await message.reply({ content: '⏳ Fetching cover art...' });
    try {
      const result = await resolveCoverBySearch(query);
      if (result.imageBuffer) {
        await statusMsg.edit({
          content: '',
          files: [{ attachment: result.imageBuffer, name: 'cover.png' }],
        });
      } else {
        await statusMsg.edit({ content: result.errorContent || 'Could not find album art.' });
      }
    } catch (error) {
      console.error('[Prefix .rc search Error]', error);
      await statusMsg.edit({ content: 'An error occurred while processing your request.' });
    }
    return;
  }

  const lastfmUsername = await getLastfmUsername(message.author.id);
  if (!lastfmUsername) {
    await message.reply({
      content:
        'Please set your Last.fm username with `.join <username>` or `.register <username>` first, or use `.rc <album name>`.',
    });
    return;
  }

  const statusMsg = await message.reply({ content: '⏳ Fetching cover art...' });
  try {
    const result = await resolveCoverByUser(lastfmUsername);
    if (result.imageBuffer) {
      await statusMsg.edit({
        content: '',
        files: [{ attachment: result.imageBuffer, name: 'cover.png' }],
      });
    } else {
      await statusMsg.edit({ content: result.errorContent || 'Could not find album art.' });
    }
  } catch (error) {
    console.error('[Prefix .rc user Error]', error);
    await statusMsg.edit({ content: 'An error occurred while fetching data from Last.fm.' });
  }
}