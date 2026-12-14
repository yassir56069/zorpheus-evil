/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIEmbed,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import {
  getTopAlbums,
  getDonorAlbums,
  MIN_RATINGS_TO_RANK,
  getTopUnratedAlbums,
} from '@/utils/database/album-service';
import { mapLastFmTagToGenre } from '@/utils/database/genre-service';

const APP_ID = process.env.DISCORD_APPLICATION_ID;

const DAYS_MAP: Record<string, number> = {
  week: 7,
  month: 30,
  year: 365,
};

const PERIOD_ALIASES: Record<string, 'week' | 'month' | 'year'> = {
  week: 'week',
  weekly: 'week',
  '7d': 'week',
  month: 'month',
  monthly: 'month',
  '30d': 'month',
  year: 'year',
  yearly: 'year',
  '365d': 'year',
};

interface ListPayload {
  content?: string;
  embeds?: APIEmbed[];
}

interface AlbumListQuery {
  page: number;
  period?: string;
  rawGenre?: string;
}

async function editInteractionResponse(token: string, data: ListPayload) {
  if (!APP_ID) return;
  const url = `https://discord.com/api/v10/webhooks/${APP_ID}/${token}/messages/@original`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    console.error(`[DISCORD] Failed to edit interaction (${res.status}):`, await res.text().catch(() => ''));
  }
}

function getSlashListOptions(interaction: APIChatInputApplicationCommandInteraction): AlbumListQuery {
  const options = interaction.data.options ?? [];
  const rawPage = Number((options.find((opt) => opt.name === 'page') as any)?.value || 1);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const period = (options.find((opt) => opt.name === 'period') as any)?.value as string | undefined;
  const rawGenre = (options.find((opt) => opt.name === 'genre') as any)?.value as string | undefined;
  return { page, period, rawGenre };
}

function parsePrefixListArgs(args: string[]): AlbumListQuery {
  let page: number | undefined;
  let period: 'week' | 'month' | 'year' | undefined;
  const genreTokens: string[] = [];

  for (const token of args) {
    const lower = token.toLowerCase();
    if (!period && PERIOD_ALIASES[lower]) {
      period = PERIOD_ALIASES[lower];
    } else if (page === undefined && /^\d+$/.test(token)) {
      page = Math.max(1, parseInt(token, 10));
    } else if (lower !== 'all' && lower !== 'alltime') {
      genreTokens.push(token);
    }
  }

  return {
    page: page ?? 1,
    period,
    rawGenre: genreTokens.length > 0 ? genreTokens.join(' ') : undefined,
  };
}

function resolveGenre(rawGenre?: string): {
  genreToQuery?: string;
  displayGenre: string;
  error?: string;
} {
  if (!rawGenre) return { displayGenre: '' };

  const mappedGenre = mapLastFmTagToGenre(rawGenre);
  if (!mappedGenre) {
    return {
      displayGenre: '',
      error: `⚠️ I couldn't map \`${rawGenre}\` to a valid database genre. Please try a different genre.`,
    };
  }

  // Formats "post-punk" -> "Post-Punk" / "hip hop" -> "Hip Hop"
  const displayGenre = mappedGenre
    .split(' ')
    .map((w: string) => w.split('-').map((x: string) => x.charAt(0).toUpperCase() + x.slice(1)).join('-'))
    .join(' ');

  return { genreToQuery: mappedGenre, displayGenre };
}

//#region Unrated Albums
async function buildListUnratedPayload(
  userId: string,
  { page, period, rawGenre }: AlbumListQuery
): Promise<ListPayload> {
  const days = period ? DAYS_MAP[period] : undefined;
  const { genreToQuery, displayGenre, error } = resolveGenre(rawGenre);
  if (error) return { content: error };

  const limit = 20;
  const albums = await getTopUnratedAlbums(userId, { page, limit, days, genre: genreToQuery });

  if (!albums || albums.length === 0) {
    const genreText = displayGenre ? `**${displayGenre}** ` : '';
    return {
      content: `✅ You've rated all the highly ranked ${genreText}albums on page ${page}!`,
    };
  }

  const list = albums
    .map((a, i) => {
      const rank = (page - 1) * limit + (i + 1);
      const scoreValue = a.weightedScore || a.avgScore;
      const score = (Number(scoreValue) / 2).toFixed(2);
      const artist = a.artistName?.substring(0, 40) || 'Unknown Artist';
      const name = a.name?.substring(0, 40) || 'Unknown Album';
      const serverRankStr = a.serverRank ? ` \`[#${a.serverRank}]\`` : '';

      return `**${rank}.** ${artist} - *${name}*${serverRankStr} • **${score}** ★ \`(${a.ratingCount})\``;
    })
    .join('\n');

  const baseTitle = displayGenre ? `Top Unrated ${displayGenre} Albums` : 'Top Unrated Albums';
  const title = period ? `${baseTitle} (${period})` : `${baseTitle} (All Time)`;

  return {
    embeds: [
      {
        title: `📖 ${title}`,
        description: list + `\n\n-# *Highly rated server albums you haven't rated yet!*`,
        color: 0x9b59b6,
        footer: { text: `Page ${page} • Based on server averages` },
      },
    ],
  };
}

export async function handleListUnrated(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void
) {
  const query = getSlashListOptions(interaction);
  const userId = (interaction.member?.user?.id || interaction.user?.id) as string;

  const { error } = resolveGenre(query.rawGenre);
  if (error) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: error },
    });
  }

  waitUntil(
    (async () => {
      try {
        const payload = await buildListUnratedPayload(userId, query);
        await editInteractionResponse(interaction.token, payload);
      } catch (err) {
        console.error('[LIST-UNRATED] Error:', err);
        await editInteractionResponse(interaction.token, {
          content: '❌ Error fetching unrated list.',
        });
      }
    })()
  );

  return NextResponse.json({
    type: InteractionResponseType.DeferredChannelMessageWithSource,
  });
}

export async function handlePrefixListUnrated(message: Message, args: string[]) {
  try {
    const query = parsePrefixListArgs(args);
    const payload = await buildListUnratedPayload(message.author.id, query);
    await message.reply(payload);
  } catch (err) {
    console.error('[Prefix LIST-UNRATED] Error:', err);
    await message.reply({ content: '❌ Error fetching unrated list.' });
  }
}
//#endregion

//#region Top Albums
async function buildTopAlbumsPayload({
  page,
  period,
  rawGenre,
}: AlbumListQuery): Promise<ListPayload> {
  const days = period ? DAYS_MAP[period] : undefined;
  const { genreToQuery, displayGenre, error } = resolveGenre(rawGenre);
  if (error) return { content: error };

  const limit = 20;
  const albums = await getTopAlbums({ page, limit, days, genre: genreToQuery });

  if (!albums || albums.length === 0) {
    const genreText = displayGenre ? `**${displayGenre}** ` : '';
    return {
      content: `❌ No rated ${genreText}albums found on page ${page}.`,
    };
  }

  const list = albums
    .map((a, i) => {
      const rank = (page - 1) * limit + (i + 1);
      const score = (Number(a.weightedScore) / 2).toFixed(2);
      const artist = a.artistName.substring(0, 40);
      const name = a.name.substring(0, 40);

      return `**${rank}.** ${artist} - *${name}* • **${score}** ★ \`(${a.ratingCount})\``;
    })
    .join('\n');

  const baseTitle = displayGenre ? `Top Rated ${displayGenre} Albums` : 'Top Rated Albums';
  const title = period ? `${baseTitle} (Last ${period})` : `${baseTitle} (All Time)`;
  const minRatings = genreToQuery ? 3 : MIN_RATINGS_TO_RANK;

  return {
    embeds: [
      {
        title: `🏆 ${title}`,
        description: list,
        color: 0x2f3136,
        footer: { text: `Page ${page} • Minimum ${minRatings} ratings required` },
      },
    ],
  };
}

export async function handleTopAlbums(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void
) {
  const query = getSlashListOptions(interaction);

  const { error } = resolveGenre(query.rawGenre);
  if (error) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: error },
    });
  }

  waitUntil(
    (async () => {
      try {
        const payload = await buildTopAlbumsPayload(query);
        await editInteractionResponse(interaction.token, payload);
      } catch (err) {
        console.error('[TOP-ALBUMS] Error:', err);
        await editInteractionResponse(interaction.token, {
          content: '❌ Error fetching rankings.',
        });
      }
    })()
  );

  return NextResponse.json({
    type: InteractionResponseType.DeferredChannelMessageWithSource,
  });
}

export async function handlePrefixTopAlbums(message: Message, args: string[]) {
  try {
    const query = parsePrefixListArgs(args);
    const payload = await buildTopAlbumsPayload(query);
    await message.reply(payload);
  } catch (err) {
    console.error('[Prefix TOP-ALBUMS] Error:', err);
    await message.reply({ content: '❌ Error fetching rankings.' });
  }
}
//#endregion

//#region Donor Albums
async function buildDonorAlbumsPayload({
  page,
  period,
  rawGenre,
}: AlbumListQuery): Promise<ListPayload> {
  const days = period ? DAYS_MAP[period] : undefined;
  const { genreToQuery, displayGenre, error } = resolveGenre(rawGenre);
  if (error) return { content: error };

  const limit = 20;
  const albums = await getDonorAlbums({ page, limit, days, genre: genreToQuery });

  if (!albums || albums.length === 0) {
    const genreText = displayGenre ? `**${displayGenre}** ` : '';
    return {
      content: `❌ No ${genreText}donor albums found on page ${page}.`,
    };
  }

  const minRatingsTarget = genreToQuery ? 3 : MIN_RATINGS_TO_RANK;

  const list = albums
    .map((a: { weightedScore: any; artistName: string; name: string; ratingCount: number }) => {
      const score = (Number(a.weightedScore) / 2).toFixed(2);
      const artist = a.artistName.substring(0, 40);
      const name = a.name.substring(0, 40);
      const needed = minRatingsTarget - a.ratingCount;

      return `**${artist}** - *${name}* • **${score}** ★ \`(${a.ratingCount}/${minRatingsTarget})\` *(Needs ${needed} more!)*`;
    })
    .join('\n');

  const baseTitle = displayGenre ? `${displayGenre} Chart Pushers` : 'Chart Pushers';
  const title = period ? `${baseTitle} (Last ${period})` : `${baseTitle} (All Time)`;

  return {
    content: 'Looking for something to listen to? These albums are just a few ratings away from charting! 👀',
    embeds: [
      {
        title: `📈 ${title}`,
        description: list,
        color: 0xe67e22,
        footer: { text: `Page ${page} • Needs ${minRatingsTarget} ratings to hit the main chart` },
      },
    ],
  };
}

export async function handleDonorAlbums(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil: (promise: Promise<any>) => void
) {
  const query = getSlashListOptions(interaction);

  const { error } = resolveGenre(query.rawGenre);
  if (error) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: error },
    });
  }

  waitUntil(
    (async () => {
      try {
        const payload = await buildDonorAlbumsPayload(query);
        await editInteractionResponse(interaction.token, payload);
      } catch (err) {
        console.error('[DONOR-ALBUMS] Error:', err);
        await editInteractionResponse(interaction.token, {
          content: '❌ Error fetching donor albums.',
        });
      }
    })()
  );

  return NextResponse.json({
    type: InteractionResponseType.DeferredChannelMessageWithSource,
  });
}

export async function handlePrefixDonorAlbums(message: Message, args: string[]) {
  try {
    const query = parsePrefixListArgs(args);
    const payload = await buildDonorAlbumsPayload(query);
    await message.reply(payload);
  } catch (err) {
    console.error('[Prefix DONOR-ALBUMS] Error:', err);
    await message.reply({ content: '❌ Error fetching donor albums.' });
  }
}
//#endregion