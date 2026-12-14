/* eslint-disable @typescript-eslint/no-explicit-any */
// app/commands/album.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataStringOption,
  ComponentType,
  APIApplicationCommandInteractionDataIntegerOption,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import {
  getAlbumWithStats,
  searchAlbums,
  updateAlbumCoverArt,
  getAlbumRatings,
  getOrCreateAlbum,
  canonizeAlbum,
  searchArtists,
  canonizeAlbumById,
  MIN_RATINGS_TO_RANK,
} from '@/utils/database/album-service';
import { getUserLastFM } from '@/utils/database/user-service';
import { getMergedAlbumGenres } from '@/utils/database/genre-service';
import {
  FEATURE_ELIGIBLE_MAX_RATINGS,
  getAlbumFeatureInfo,
  getAlbumFeaturedState,
} from '@/utils/database/feature-service';
import { waitUntil as defaultWaitUntil } from '@/utils/background';

const LASTFM_API_KEY = process.env.LASTFM_API_KEY;
const APP_ID = process.env.DISCORD_APPLICATION_ID;

export async function editInteractionResponse(token: string, data: any) {
  if (!APP_ID) {
    console.error('[ALBUM] ERROR: Missing DISCORD_APPLICATION_ID');
    return;
  }

  const url = `https://discord.com/api/v10/webhooks/${APP_ID}/${token}/messages/@original`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });

  if (!res.ok) {
    const errorText = await res.text();
    console.error(`[ALBUM] Discord Webhook Update Failed: ${res.status}`, errorText);
  }
}

function getStars(score: number): string {
  const fullStars = Math.floor(score / 2);
  const halfStar = score % 2 !== 0 ? '½' : '';
  const emptyStars = 5 - fullStars - (halfStar ? 1 : 0);
  return '★'.repeat(fullStars) + halfStar + '☆'.repeat(emptyStars);
}

function titleCase(str: string): string {
  return str.replace(
    /\w\S*/g,
    (txt) => txt.charAt(0).toUpperCase() + txt.substr(1).toLowerCase()
  );
}

function formatAlbumStats(
  avgScore: number | null,
  weightedScore: number | null,
  rank: number | null,
  totalRatings: number,
  featureScore?: number | null
): string {
  const isRanked = rank !== null;
  const activeScore = isRanked && weightedScore !== null ? weightedScore : avgScore;
  const rawScore = activeScore !== null ? Number(activeScore) / 2 : null;
  const scoreStr = rawScore !== null ? rawScore.toFixed(2) : 'N/A';
  const rankDisplay = isRanked ? `#${rank}` : 'Unranked';

  let scoreColor = '\u001b[1;33m';
  let rankColor = '\u001b[1;34m';

  if (!isRanked) {
    scoreColor = '\u001b[1;30m';
    rankColor = '\u001b[1;30m';
  } else {
    if (rawScore !== null) {
      if (rawScore >= 4.0) scoreColor = '\u001b[1;32m';
      else if (rawScore < 3.0) scoreColor = '\u001b[1;31m';
    }
    if (rank <= 10) rankColor = '\u001b[1;35m';
    else if (rank <= 50) rankColor = '\u001b[1;33m';
  }

  const featureScoreLine =
    featureScore !== null && featureScore !== undefined
      ? `\n\u001b[2;34m 🌟 Feature Score : \u001b[1;36m${featureScore}\u001b[0m`
      : '';

  return `\`\`\`ansi
\u001b[2;34m ⭐ Score         : ${scoreColor}${scoreStr}\u001b[0m${featureScoreLine}
\u001b[2;34m 🏆 Overall Rank  : ${rankColor}${rankDisplay}\u001b[0m
\u001b[2;34m 👥 Total Ratings : \u001b[1;34m${totalRatings}\u001b[0m
\`\`\``;
}

async function resolveCurrentAlbumSlug(discordUserId: string): Promise<{ slug?: string; error?: string }> {
  const lastfmUsername = (await getUserLastFM(discordUserId)) as string | null;

  if (!lastfmUsername) {
    return {
      error: `You haven't registered your Last.fm username yet! Use the \`/join\` command first, or provide an album slug directly.`,
    };
  }

  const apiUrl = `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${encodeURIComponent(lastfmUsername)}&api_key=${LASTFM_API_KEY}&format=json&limit=1`;
  const response = await fetch(apiUrl);
  const data = await response.json();

  if (data.error || !data.recenttracks || !data.recenttracks.track?.length) {
    return { error: `Could not find any recent tracks for user \`${lastfmUsername}\`.` };
  }

  const track = data.recenttracks.track[0];
  const artist = track.artist['#text'];
  const albumName = track.album['#text'];
  const albumMbid = track.album.mbid || null;

  if (!albumName) {
    return {
      error: `Your current track (**${track.name}** by **${artist}**) doesn't have an album associated with it. Please provide an album slug directly.`,
    };
  }

  const albumRecord = await getOrCreateAlbum({
    name: albumName,
    artistName: artist,
    mbid: albumMbid,
    userId: discordUserId,
  });

  if (!albumRecord) {
    return { error: `❌ Failed to process the album **${albumName}** by **${artist}**.` };
  }

  return { slug: albumRecord.slug as string };
}

async function buildAlbumSearchPayload(searchTerm: string, legacySearch: boolean) {
  const hits = await searchAlbums(searchTerm, legacySearch);

  if (hits.length === 0) {
    return { content: `❌ No albums found matching \`${searchTerm}\`.` };
  }

  const seenValues = new Set<string>();
  const uniqueOptions = [];

  for (const hit of hits) {
    const value = hit.slug.substring(0, 100);
    if (!seenValues.has(value)) {
      seenValues.add(value);
      uniqueOptions.push({
        label: hit.name.substring(0, 100),
        description: `${hit.artistName} ${hit.releaseYear ? `(${hit.releaseYear})` : ''}`.substring(0, 100),
        value,
      });
    }
  }

  if (uniqueOptions.length === 1) {
    const result = await renderAlbumEmbed(uniqueOptions[0].value);
    return {
      content: `🔍 Found exactly 1 match for \`${searchTerm}\`!`,
      ...result.data,
    };
  }

  return {
    content: `🔍 Found **${uniqueOptions.length}** results for \`${searchTerm}\`.\nSelect one below to view its ratings!`,
    components: [
      {
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.StringSelect,
            custom_id: 'album_search_select',
            placeholder: 'Choose an album to view',
            options: uniqueOptions,
          },
        ],
      },
    ],
  };
}

//#region Slash Handlers

export async function handleAlbum(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void = defaultWaitUntil
) {
  const options = interaction.data.options ?? [];
  const slugOption = options.find((opt) => opt.name === 'slug-value') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;
  const discordUserId = (interaction.member?.user?.id || interaction.user?.id || '') as string;

  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
    }
  );

  waitUntil(
    (async () => {
      try {
        let targetSlug: string | undefined = slugOption?.value;

        if (!targetSlug) {
          const resolved = await resolveCurrentAlbumSlug(discordUserId);
          if (resolved.error) {
            await editInteractionResponse(interaction.token, { content: resolved.error });
            return;
          }
          targetSlug = resolved.slug;
        }

        if (!targetSlug) {
          await editInteractionResponse(interaction.token, {
            content: `❌ Could not resolve the album slug.`,
          });
          return;
        }

        const result = await renderAlbumEmbed(targetSlug);
        await editInteractionResponse(interaction.token, result.data);
      } catch (error) {
        console.error('[ALBUM] FATAL error in background task:', error);
        await editInteractionResponse(interaction.token, {
          content: `❌ An internal error occurred while retrieving the album.`,
        });
      }
    })()
  );

  return new NextResponse(null, { status: 204 });
}

export async function handleAlbumSearch(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void = defaultWaitUntil
) {
  const options = interaction.data.options ?? [];
  const queryOption = options.find((opt) => opt.name === 'searchterm') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;
  const legacyOption = options.find((opt) => opt.name === 'legacy-search') as any;

  if (!queryOption) return new NextResponse('Missing query', { status: 400 });

  const searchTerm = queryOption.value;
  const legacySearch = legacyOption?.value === true;

  if (searchTerm.length > 100) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: {
        content: `❌ Search term is too long (${searchTerm.length} characters). Please keep it under 100 characters.`,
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

  waitUntil(
    (async () => {
      try {
        const payload = await buildAlbumSearchPayload(searchTerm, legacySearch);
        await editInteractionResponse(interaction.token, payload);
      } catch (error) {
        console.error('[ALBUM] Search Background Error:', error);
        await editInteractionResponse(interaction.token, {
          content: `❌ An error occurred while searching for \`${searchTerm}\`.`,
        });
      }
    })()
  );

  return new NextResponse(null, { status: 204 });
}

//#endregion

//#region Prefix Handlers (.album, .albumsearch)

export async function handlePrefixAlbum(message: Message, args: string[]) {
  if ('sendTyping' in message.channel) {
    await message.channel.sendTyping().catch(() => {});
  }

  try {
    const query = args.join(' ').trim();

    if (!query) {
      const resolved = await resolveCurrentAlbumSlug(message.author.id);
      if (resolved.error || !resolved.slug) {
        await message.reply({ content: resolved.error || '❌ Could not resolve the album slug.' });
        return;
      }
      const result = await renderAlbumEmbed(resolved.slug);
      await message.reply(result.data as any);
      return;
    }

    // If a single slug token is passed and matches directly, render it; otherwise search
    if (args.length === 1) {
      const direct = await getAlbumWithStats(query);
      if (direct) {
        const result = await renderAlbumEmbed(direct.slug);
        await message.reply(result.data as any);
        return;
      }
    }

    const searchPayload = await buildAlbumSearchPayload(query, false);
    await message.reply(searchPayload as any);
  } catch (error) {
    console.error('[Prefix .album Error]', error);
    await message.reply({ content: '❌ An error occurred while retrieving the album.' });
  }
}

export async function handlePrefixAlbumSearch(message: Message, args: string[]) {
  const searchTerm = args.join(' ').trim();
  if (!searchTerm) {
    await message.reply({ content: 'Usage: `.albumsearch <album or artist>`' });
    return;
  }
  if (searchTerm.length > 100) {
    await message.reply({
      content: `❌ Search term is too long (${searchTerm.length} characters). Please keep it under 100 characters.`,
    });
    return;
  }

  if ('sendTyping' in message.channel) {
    await message.channel.sendTyping().catch(() => {});
  }

  try {
    const payload = await buildAlbumSearchPayload(searchTerm, false);
    await message.reply(payload as any);
  } catch (error) {
    console.error('[Prefix .albumsearch Error]', error);
    await message.reply({ content: '❌ An error occurred while searching albums.' });
  }
}

//#endregion

export async function renderAlbumEmbed(slug: string) {
  const album = await getAlbumWithStats(slug);

  if (!album) {
    return { data: { content: `❌ Could not find album \`${slug}\` in database.` } };
  }

  let coverArtUrl = album.coverArtUrl;
  if (!coverArtUrl && LASTFM_API_KEY) {
    try {
      const res = await fetch(
        `https://ws.audioscrobbler.com/2.0/?method=album.getinfo&artist=${encodeURIComponent(album.artistName)}&album=${encodeURIComponent(album.name)}&api_key=${LASTFM_API_KEY}&format=json`
      );
      const data = await res.json();
      const img =
        data.album?.image?.find((i: any) => i.size === 'extralarge') ||
        data.album?.image?.find((i: any) => i.size === 'large');
      if (img?.['#text']) {
        coverArtUrl = img['#text'];
        await updateAlbumCoverArt(album.slug, coverArtUrl as string);
      }
    } catch (e) {
      console.error('[ALBUM] Last.fm fetch error:', e);
    }
  }

  const ratings = await getAlbumRatings(album.slug);
  const genres = await getMergedAlbumGenres(album.slug);

  const artistHits = await searchArtists(album.artistName);
  const exactArtist =
    artistHits.find((h) => h.artistName.toLowerCase() === album.artistName.toLowerCase()) ||
    artistHits[0];
  const albumCount = exactArtist ? exactArtist.albumCount : 1;

  const ratingsDisplay =
    ratings.length > 0
      ? ratings
          .map((r) => {
            if (r.score === 0) return `<@${r.userId}>: **-.-**`;
            return `<@${r.userId}>: **${(r.score / 2).toFixed(1)}** ${getStars(r.score)}`;
          })
          .join('\n')
      : 'No ratings yet.';

  const genresDisplay =
    genres.length > 0
      ? `🏷️ **Genres:** ${genres.map((g) => `\`${titleCase(g)}\``).join(', ')}\n\n`
      : '';

  const ratingCount = album.ratingCount || 0;
  const isFeatured = await getAlbumFeaturedState(album.slug);

  let featureScore: number | null = null;
  let featuredDateDisplay = '';

  if (isFeatured > 0) {
    const featureInfo = await getAlbumFeatureInfo(album.slug);
    if (featureInfo) {
      featureScore = featureInfo.featureScore;
      const unixTimestamp = Math.floor(
        new Date(featureInfo.startDate + 'T00:00:00.000Z').getTime() / 1000
      );
      featuredDateDisplay = `💽 **Featured On:** <t:${unixTimestamp}:D>\n\n`;
    }
  }

  const statsBlock = formatAlbumStats(
    album.avgScore,
    album.weightedScore ?? null,
    album.rank,
    album.ratingCount || 0,
    featureScore
  );

  const isFeatureEligible =
    ratingCount >= FEATURE_ELIGIBLE_MAX_RATINGS &&
    ratingCount < MIN_RATINGS_TO_RANK &&
    isFeatured === 0;
  const isCurrentlyFeatured = isFeatured === 1;
  const wasEverFeatured = isFeatured === 2;

  const bottomRowButtons: any[] = [
    {
      type: 2,
      style: 2,
      custom_id: `view_artist:${album.id}`,
      label: `${album.artistName} (${albumCount} Album${albumCount !== 1 ? 's' : ''})`,
      emoji: { name: '👨‍🎤' },
    },
  ];

  if (isFeatureEligible) {
    bottomRowButtons.push({
      type: 2,
      style: 1,
      custom_id: `feature_nominate:${album.slug}`,
      label: 'Nominate for Featured',
      emoji: { name: '⭐' },
    });
  } else if (isCurrentlyFeatured) {
    bottomRowButtons.push({
      type: 2,
      style: 2,
      custom_id: 'feature_noop',
      label: 'Currently Featured',
      emoji: { name: '🌟' },
      disabled: true,
    });
  } else if (wasEverFeatured) {
    bottomRowButtons.push({
      type: 2,
      style: 2,
      custom_id: 'feature_noop',
      label: 'Previously Featured',
      emoji: { name: '📅' },
      disabled: true,
    });
  }

  return {
    data: {
      embeds: [
        {
          title: `${isFeatured > 0 ? '📀 ' : ''}${album.artistName} - ${album.name}`,
          description:
            `**Release Year:** ${album.releaseYear || 'Unknown'}\n\n` +
            genresDisplay +
            featuredDateDisplay +
            statsBlock +
            `\n**Community Ratings:**\n${ratingsDisplay}`,
          color: isCurrentlyFeatured ? 0xf5a623 : 0x3498db,
          thumbnail: coverArtUrl ? { url: coverArtUrl } : undefined,
          footer: { text: `ID: ${album.id} | Slug: ${album.slug}` },
        },
      ],
      components: [
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.StringSelect,
              custom_id: 'rate_album_embed',
              placeholder: 'Rate this album',
              options: [
                { label: '[5.0] ★★★★★', value: '10' },
                { label: '[4.5] ★★★★½', value: '9' },
                { label: '[4.0] ★★★★', value: '8' },
                { label: '[3.5] ★★★½', value: '7' },
                { label: '[3.0] ★★★', value: '6' },
                { label: '[2.5] ★★½', value: '5' },
                { label: '[2.0] ★★', value: '4' },
                { label: '[1.5] ★½', value: '3' },
                { label: '[1.0] ★', value: '2' },
                { label: '[0.5] ½', value: '1' },
              ],
            },
          ],
        },
        {
          type: ComponentType.ActionRow,
          components: bottomRowButtons,
        },
      ],
    },
  };
}

export async function handleCanonizeAlbum(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void = defaultWaitUntil
) {
  const options = interaction.data.options ?? [];
  const targetSlugOpt = options.find((opt) => opt.name === 'target-slug') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;
  const canonSlugOpt = options.find((opt) => opt.name === 'canon-slug') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;

  if (!targetSlugOpt || !canonSlugOpt) {
    return new NextResponse('Missing required arguments', { status: 400 });
  }

  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
    }
  );

  waitUntil(
    (async () => {
      try {
        const result = await canonizeAlbum(targetSlugOpt.value, canonSlugOpt.value);
        await editInteractionResponse(interaction.token, {
          content: result.success
            ? `🔗 **Success:** ${result.message}`
            : `❌ **Failed:** ${result.message}`,
        });
      } catch (error) {
        console.error('[ALBUM] FATAL error in canonize-album task:', error);
        await editInteractionResponse(interaction.token, {
          content: `❌ An internal error occurred while canonizing the album.`,
        });
      }
    })()
  );

  return new NextResponse(null, { status: 204 });
}

export async function handleCanonizeAlbumById(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void = defaultWaitUntil
) {
  const options = interaction.data.options ?? [];
  const targetIdOpt = options.find((opt) => opt.name === 'target-id') as
    | APIApplicationCommandInteractionDataIntegerOption
    | undefined;
  const canonIdOpt = options.find((opt) => opt.name === 'canon-id') as
    | APIApplicationCommandInteractionDataIntegerOption
    | undefined;

  if (!targetIdOpt || !canonIdOpt) {
    return new NextResponse('Missing required arguments', { status: 400 });
  }

  const targetId = Number(targetIdOpt.value);
  const canonId = Number(canonIdOpt.value);
  const userId = interaction.member?.user?.id || interaction.user?.id || '';

  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
    }
  );

  waitUntil(
    (async () => {
      try {
        if (
          userId === '508817156847173632' ||
          userId === '259786443679858689' ||
          userId === '959791198938230784'
        ) {
          const result = await canonizeAlbumById(targetId, canonId);
          await editInteractionResponse(interaction.token, {
            content: result.success
              ? `🔗 **Success:** ${result.message}`
              : `❌ **Failed:** ${result.message}`,
          });
        } else {
          await editInteractionResponse(interaction.token, {
            content: `❌ No Canonizing for you 😾😾. Contact me if you need/want to use this command!`,
          });
        }
      } catch (error) {
        console.error('[ALBUM] FATAL error in canonize-album-id task:', error);
        await editInteractionResponse(interaction.token, {
          content: `❌ An internal error occurred while canonizing the album.`,
        });
      }
    })()
  );

  return new NextResponse(null, { status: 204 });
}