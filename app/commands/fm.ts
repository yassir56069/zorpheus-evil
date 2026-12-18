// app/commands/fm.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataStringOption,
  APIMessageComponentButtonInteraction,
  ButtonStyle,
  APIApplicationCommandInteractionDataBooleanOption,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import { getUserLastFM, getUserLastFMSessionKey } from '@/utils/database/user-service';
import { Vibrant } from 'node-vibrant/node';
import { syncAlbumCover, generateSlug } from '@/utils/database/album-service';
import { linkAlbumGenres } from '@/utils/database/genre-service';
import { loveTrack } from '@/utils/lastfm-auth';
import { waitUntil } from '@/utils/background';
import { resolvePlaceholder, type PlaceholderImage } from '@/utils/database/placeholder-service';

const LASTFM_RED_ICON = 'https://www.last.fm/static/images/lastfm_avatar_twitter.52a5d69a85ac.png';

//#region Helper Functions

function cleanArtistName(artist: string): string {
  const topicPattern = /\s-\sTopic\s*-?$/i;
  if (topicPattern.test(artist)) {
    return artist.replace(topicPattern, '').trim();
  }
  return artist;
}

async function isValidImageUrl(url: string | null | undefined, timeout = 2500): Promise<boolean> {
  if (!url) return false;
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
    if (frontImage?.image) return frontImage.image;
  } catch (error) {
    console.error('Error fetching from MusicBrainz/Cover Art Archive:', error);
  }
  return null;
}

async function findCoverArt(artist: string, album: string): Promise<string | null> {
  try {
    const searchTerm = `${artist} ${album}`;
    const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(searchTerm)}&entity=album&limit=5`;
    const response = await fetch(itunesUrl);
    const data = await response.json();
    if (data.resultCount > 0) {
      const bestMatch =
        data.results.find(
          (r: { collectionName: string }) => r.collectionName.toLowerCase() === album.toLowerCase()
        ) || data.results[0];
      return bestMatch.artworkUrl100.replace('100x100', '1000x1000');
    }
  } catch (error) {
    console.error('Error fetching from iTunes:', error);
  }

  return await findCoverOnMusicBrainz(artist, album);
}

async function getDominantColor(imageUrl: string): Promise<number | null> {
  try {
    const palette = await Vibrant.from(imageUrl).getPalette();
    const vibrantSwatch = palette.Vibrant || palette.Muted || palette.LightVibrant;
    if (vibrantSwatch?.hex) {
      return parseInt(vibrantSwatch.hex.substring(1), 16);
    }
  } catch (error) {
    console.error('Error getting dominant color:', error);
  }
  return null;
}

/**
 * Edits the deferred/original message. When a placeholder is supplied it is sent as a file
 * attachment (referenced by the embed via attachment://). `attachments: []` otherwise, so a
 * placeholder from a previous render is removed on re-sync.
 */
async function patchOriginal(
  webhookUrl: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: Record<string, any>,
  placeholder?: PlaceholderImage | null
) {
  if (!placeholder) {
    return fetch(webhookUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, attachments: [] }),
    });
  }

  const formData = new FormData();
  formData.append(
    'payload_json',
    JSON.stringify({ ...body, attachments: [{ id: 0, filename: placeholder.filename }] })
  );
  formData.append(
    'files[0]',
    new Blob([new Uint8Array(placeholder.buffer)], { type: placeholder.mimeType }),
    placeholder.filename
  );
  return fetch(webhookUrl, { method: 'PATCH', body: formData });
}

function getBaseUrl(): string {
  if (process.env.NEXT_PUBLIC_APP_URL) return process.env.NEXT_PUBLIC_APP_URL;
  if (process.env.FLY_APP_NAME) return `https://${process.env.FLY_APP_NAME}.fly.dev`;
  return 'http://localhost:3000';
}

function encodeLoveId(userId: string, artist: string, track: string): string {
  const prefix = `love_fm_${userId}_`;
  const maxPayload = 99 - prefix.length;
  let payload = `${artist}||${track}`;
  if (payload.length > maxPayload) {
    payload = payload.substring(0, maxPayload);
  }
  return `${prefix}${payload}`;
}

async function buildFmMessagePayload(params: {
  discordUserId: string;
  lastfmUsername: string;
  applyYoutubeScrobbleFix: boolean;
}) {
  const { discordUserId, lastfmUsername, applyYoutubeScrobbleFix } = params;
  const apiKey = process.env.LASTFM_API_KEY;

  if (!apiKey) {
    return { errorContent: '❌ `LASTFM_API_KEY` is not configured on the server.' };
  }

  const apiUrl = `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${encodeURIComponent(lastfmUsername)}&api_key=${apiKey}&format=json&limit=1`;
  const response = await fetch(apiUrl);
  const data = await response.json();

  if (data.error || !data.recenttracks || !data.recenttracks.track?.length) {
    return { errorContent: `Could not find any recent tracks for user \`${lastfmUsername}\`.` };
  }

  const track = data.recenttracks.track[0];
  let artist = track.artist['#text'];
  const trackName = track.name;
  const albumName = track.album['#text'];

  if (applyYoutubeScrobbleFix) {
    artist = cleanArtistName(artist);
  }

  let formattedDuration = '';
  try {
    const trackInfoUrl = `https://ws.audioscrobbler.com/2.0/?method=track.getInfo&api_key=${apiKey}&artist=${encodeURIComponent(artist)}&track=${encodeURIComponent(trackName)}&format=json`;
    const trackInfoResponse = await fetch(trackInfoUrl);
    const trackInfoData = await trackInfoResponse.json();
    const durationMs = trackInfoData?.track?.duration;
    if (durationMs && parseInt(durationMs) > 0) {
      const durationSeconds = Math.floor(parseInt(durationMs) / 1000);
      const minutes = Math.floor(durationSeconds / 60);
      const seconds = durationSeconds % 60;
      formattedDuration = `-# ⏱ (${minutes}:${seconds.toString().padStart(2, '0')})`;
    }
  } catch (e) {
    console.error('Could not fetch track duration:', e);
  }

  let lastfmTags: string[] = [];
  if (albumName) {
    try {
      const albumInfoUrl = `https://ws.audioscrobbler.com/2.0/?method=album.getInfo&api_key=${apiKey}&artist=${encodeURIComponent(artist)}&album=${encodeURIComponent(albumName)}&format=json`;
      const albumInfoResponse = await fetch(albumInfoUrl);
      const albumInfoData = await albumInfoResponse.json();

      const tags = albumInfoData?.album?.tags?.tag;
      if (Array.isArray(tags)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        lastfmTags = tags.map((t: any) => t.name);
      } else if (typeof tags === 'object' && tags !== null) {
        lastfmTags = [tags.name];
      }
    } catch (e) {
      console.error('Could not fetch album tags:', e);
    }
  }

  let albumArtUrl =
    track.image?.find((img: { size: string }) => img.size === 'extralarge')?.['#text'] ||
    track.image?.find((img: { size: string }) => img.size === 'large')?.['#text'] ||
    track.image?.[track.image.length - 1]?.['#text'];

  if (
    !(await isValidImageUrl(albumArtUrl)) ||
    albumArtUrl?.includes('2a96cbd8b46e442fc41c2b86b821562f')
  ) {
    albumArtUrl = await findCoverArt(artist, albumName);
  }

  // No art found anywhere: fall back to the user's placeholder, else the default one.
  // (Only hits the DB on this failure path.)
  let placeholder: PlaceholderImage | null = null;
  if (!albumArtUrl) {
    placeholder = await resolvePlaceholder(discordUserId);
    if (!placeholder) {
      return {
        errorContent: `Could not find album art for **${trackName}** by **${artist}**.`,
      };
    }
  }

  // Never sync a placeholder as if it were the album's real cover.
  if (albumArtUrl && discordUserId !== '508817156847173632' && albumName) {
    waitUntil(
      (async () => {
        await syncAlbumCover(artist, albumName, albumArtUrl, discordUserId);
        if (lastfmTags.length > 0) {
          const slug = generateSlug(artist, albumName);
          await linkAlbumGenres(slug, lastfmTags, discordUserId);
        }
      })()
    );
  }

  const dominantColor = albumArtUrl ? await getDominantColor(albumArtUrl) : null;
  const isNowPlaying = track['@attr']?.nowplaying;
  const footerText = isNowPlaying
    ? `Currently listening: ${lastfmUsername}`
    : `Last scrobbled by: ${lastfmUsername}`;

  const minTitleLength = 20;
  const paddingNeeded = Math.max(0, minTitleLength - trackName.length);
  const paddedTitle = trackName + '⠀'.repeat(paddingNeeded);

  const embed = {
    title: paddedTitle,
    description: `${artist} •  ${albumName} \n${formattedDuration}`,
    color: dominantColor || 0xd51007,
    thumbnail: { url: placeholder ? `attachment://${placeholder.filename}` : albumArtUrl },
    footer: { text: footerText, icon_url: LASTFM_RED_ICON },
  };

  const loveCustomId = encodeLoveId(discordUserId, artist, trackName);
  const components = [
    {
      type: 1,
      components: [
        {
          type: 2,
          style: ButtonStyle.Secondary,
          label: 'Re-sync',
          custom_id: `resync_fm_${discordUserId}`,
        },
        {
          type: 2,
          style: ButtonStyle.Secondary,
          label: '🖤',
          custom_id: loveCustomId,
        },
      ],
    },
  ];

  return { embed, components, placeholder };
}

//#endregion

//#region Slash Command (/fm)

export async function handleFm(interaction: APIChatInputApplicationCommandInteraction) {
  const options = interaction.data.options ?? [];
  const usernameOption = options.find((opt) => opt.name === 'username') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;
  const youtubeScrobbleOption = options.find((opt) => opt.name === 'youtube_scrobble') as
    | APIApplicationCommandInteractionDataBooleanOption
    | undefined;
  const applyYoutubeScrobbleFix = youtubeScrobbleOption?.value !== false;

  const discordUserId = interaction.member?.user.id || interaction.user?.id || '';
  const lastfmUsername = usernameOption
    ? usernameOption.value
    : await getUserLastFM(discordUserId);

  if (!lastfmUsername) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: {
        content: `You haven't registered your Last.fm username yet! Use the \`/join\` command first, or provide a username directly with \`/fm username: <username>\`.`,
        flags: 1 << 6,
      },
    });
  }

  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
    }
  );

  const webhookUrl = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;

  waitUntil(
    (async () => {
      try {
        const result = await buildFmMessagePayload({
          discordUserId,
          lastfmUsername,
          applyYoutubeScrobbleFix,
        });

        if (result.errorContent) {
          await fetch(webhookUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: result.errorContent }),
          });
          return;
        }

        await patchOriginal(
          webhookUrl,
          { embeds: [result.embed], components: result.components },
          result.placeholder
        );

        setTimeout(() => {
          fetch(webhookUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ components: [] }),
          }).catch(() => {});
        }, 60000);
      } catch (error) {
        console.error('[/fm Error]', error);
        await fetch(webhookUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'An error occurred while fetching data from Last.fm.' }),
        });
      }
    })()
  );

  return new NextResponse(null, { status: 204 });
}

//#endregion

//#region Prefix Command (.fm)

export async function handlePrefixFm(message: Message, args: string[]) {
  if ('sendTyping' in message.channel) {
    await message.channel.sendTyping().catch(() => {});
  }

  const discordUserId = message.author.id;
  let lastfmUsername: string | null = null;

  // Support `.fm`, `.fm @user`, or `.fm lastfm_username`
  const mentionedUser = message.mentions.users.first();
  if (mentionedUser) {
    lastfmUsername = await getUserLastFM(mentionedUser.id);
    if (!lastfmUsername) {
      await message.reply({
        content: `**${mentionedUser.username}** hasn't registered their Last.fm username yet.`,
      });
      return;
    }
  } else if (args.length > 0) {
    lastfmUsername = args[0];
  } else {
    lastfmUsername = await getUserLastFM(discordUserId);
  }

  if (!lastfmUsername) {
    await message.reply({
      content: `You haven't registered your Last.fm username yet! Use \`/join\` first, or type \`.fm <username>\`.`,
    });
    return;
  }

  try {
    const result = await buildFmMessagePayload({
      discordUserId,
      lastfmUsername,
      applyYoutubeScrobbleFix: true,
    });

    if (result.errorContent) {
      await message.reply({ content: result.errorContent });
      return;
    }

    const sent = await message.reply({
      embeds: [result.embed!],
      files: result.placeholder
        ? [{ attachment: result.placeholder.buffer, name: result.placeholder.filename }]
        : undefined,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      components: result.components as any,
    });

    setTimeout(() => {
      sent.edit({ components: [] }).catch(() => {});
    }, 60000);
  } catch (error) {
    console.error('[.fm Error]', error);
    await message.reply({ content: 'An error occurred while fetching data from Last.fm.' });
  }
}

//#endregion

//#region Button Handlers (Re-sync & Love)

export async function handleFmResync(interaction: APIMessageComponentButtonInteraction) {
  const originalUserId = interaction.data.custom_id.split('_')[2];
  const actingUserId = interaction.member?.user.id || interaction.user?.id || '';

  if (actingUserId !== originalUserId) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: "This button isn't for you!", flags: 1 << 6 },
    });
  }

  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: InteractionResponseType.DeferredMessageUpdate }),
    }
  );

  const webhookUrl = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;
  const lastfmUsername = await getUserLastFM(actingUserId);

  if (!lastfmUsername) {
    await fetch(webhookUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: "It seems you're no longer registered. Please use `/join`.",
        embeds: [],
        components: [],
      }),
    });
    return new NextResponse(null, { status: 204 });
  }

  waitUntil(
    (async () => {
      try {
        const result = await buildFmMessagePayload({
          discordUserId: actingUserId,
          lastfmUsername,
          applyYoutubeScrobbleFix: true,
        });

        if (result.errorContent) {
          await fetch(webhookUrl, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: result.errorContent, embeds: [], attachments: [] }),
          });
          return;
        }

        await patchOriginal(
          webhookUrl,
          { embeds: [result.embed], components: result.components },
          result.placeholder
        );
      } catch (error) {
        console.error('Error during fm re-sync:', error);
        await fetch(webhookUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'An error occurred while re-syncing from Last.fm.' }),
        });
      }
    })()
  );

  return new NextResponse(null, { status: 204 });
}

export async function handleFmLove(interaction: APIMessageComponentButtonInteraction) {
  const customId = interaction.data.custom_id;
  const actingUserId = interaction.member?.user.id || interaction.user?.id || '';

  const withoutPrefix = customId.replace('love_fm_', '');
  const underscoreIdx = withoutPrefix.indexOf('_');
  const originalUserId = withoutPrefix.substring(0, underscoreIdx);
  const payload = withoutPrefix.substring(underscoreIdx + 1);

  if (actingUserId !== originalUserId) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: "This button isn't for you!", flags: 1 << 6 },
    });
  }

  const separatorIdx = payload.indexOf('||');
  const artist = separatorIdx !== -1 ? payload.substring(0, separatorIdx) : payload;
  const trackName = separatorIdx !== -1 ? payload.substring(separatorIdx + 2) : '';

  const sessionKey = await getUserLastFMSessionKey(actingUserId);

  if (!sessionKey) {
    const baseUrl = getBaseUrl();
    const callbackUrl = encodeURIComponent(
      `${baseUrl}/api/lastfm-callback?state=${actingUserId}&artist=${encodeURIComponent(artist)}&track=${encodeURIComponent(trackName)}`
    );
    const authUrl = `https://www.last.fm/api/auth/?api_key=${process.env.LASTFM_API_KEY}&cb=${callbackUrl}`;

    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: {
        content: `🔐 To love tracks on Last.fm, you need to connect your account once.\n\n**[Click here to authorize →](<${authUrl}>)**\n\nAfter authorizing, **${trackName}** by **${artist}** will be loved automatically and future 🖤 presses will work instantly.`,
        flags: 1 << 6,
      },
    });
  }

  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: InteractionResponseType.DeferredMessageUpdate }),
    }
  );

  const webhookUrl = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;

  waitUntil(
    (async () => {
      try {
        await loveTrack(artist, trackName, sessionKey);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const originalComponents = (interaction.message.components ?? []) as any[];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const updatedComponents = originalComponents.map((row: any) => ({
          ...row,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          components: row.components.map((component: any) => {
            if ('custom_id' in component && component.custom_id === customId) {
              return { ...component, label: '❤️' };
            }
            return component;
          }),
        }));

        await fetch(webhookUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ components: updatedComponents }),
        });
      } catch (err) {
        console.error('[Love Track Error]', err);
        await fetch(
          `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              content: `❌ Failed to love the track. Your session may have expired — press 🖤 again to re-authenticate.`,
              flags: 1 << 6,
            }),
          }
        );
      }
    })()
  );

  return new NextResponse(null, { status: 204 });
}

//#endregion