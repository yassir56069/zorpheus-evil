import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataStringOption,
  APIApplicationCommandInteractionDataUserOption,
  APIEmbed,
  APIActionRowComponent,
  APIStringSelectComponent,
  ComponentType,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import { searchUserRatings, UserRatingSearchResult } from '@/utils/database/album-service';
import { getUserDisplayName } from '@/utils/database/user-service';
import { editInteractionResponse } from './album';

interface UserRatingsPayload {
  content?: string;
  embeds?: APIEmbed[];
  components?: APIActionRowComponent<APIStringSelectComponent>[];
}

function getStars(score: number): string {
  const fullStars = Math.floor(score / 2);
  const halfStar = score % 2 !== 0 ? '½' : '';
  const emptyStars = 5 - fullStars - (halfStar ? 1 : 0);
  return '★'.repeat(fullStars) + halfStar + '☆'.repeat(emptyStars);
}

async function buildUserRatingsPayload(
  targetUserId: string,
  fallbackUserName: string,
  searchTerm: string
): Promise<UserRatingsPayload> {
  const dbName = await getUserDisplayName(targetUserId);
  const displayName = dbName || fallbackUserName;

  console.log(`[USER-RATINGS] Searching ratings for user ${targetUserId} with query: ${searchTerm}`);
  const ratedAlbums = await searchUserRatings(targetUserId, searchTerm);

  if (ratedAlbums.length === 0) {
    return {
      content: `❌ Could not find any ratings by **${displayName}** matching \`${searchTerm}\`.`,
    };
  }

  return renderUserRatingsEmbed(ratedAlbums, displayName, searchTerm).data;
}

async function parsePrefixUserRatingsArgs(message: Message, args: string[]): Promise<{
  targetUserId: string;
  fallbackUserName: string;
  searchTerm: string;
}> {
  let targetUserId: string | undefined;
  const queryTokens: string[] = [];

  for (const token of args) {
    const mentionMatch = token.match(/^<@!?(\d{17,20})>$/);
    const rawIdMatch = !mentionMatch ? token.match(/^(\d{17,20})$/) : null;
    const matchedId = mentionMatch?.[1] || rawIdMatch?.[1];

    if (matchedId && !targetUserId) {
      targetUserId = matchedId;
    } else {
      queryTokens.push(token);
    }
  }

  const searchTerm = queryTokens.join(' ').trim();

  if (!targetUserId) {
    return {
      targetUserId: message.author.id,
      fallbackUserName: message.author.username,
      searchTerm,
    };
  }

  const mentionedUser = message.mentions.users.get(targetUserId);
  if (mentionedUser) {
    return {
      targetUserId,
      fallbackUserName: mentionedUser.username,
      searchTerm,
    };
  }

  const fetchedUser = await message.client.users.fetch(targetUserId).catch(() => null);
  return {
    targetUserId,
    fallbackUserName: fetchedUser?.username || 'User',
    searchTerm,
  };
}

// Slash command handler (/user-ratings)
export async function handleUserRatingsSearch(
  interaction: APIChatInputApplicationCommandInteraction,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  waitUntil: (promise: Promise<any>) => void
) {
  console.log('[USER-RATINGS] Received /user-ratings command');
  const options = interaction.data.options ?? [];
  const queryOption = options.find((opt) => opt.name === 'searchterm') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;
  const userOption = options.find((opt) => opt.name === 'user') as
    | APIApplicationCommandInteractionDataUserOption
    | undefined;

  if (!queryOption) return new NextResponse('Missing query', { status: 400 });
  const searchTerm = queryOption.value.trim();

  if (!searchTerm) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: '❌ Please provide a search term.' },
    });
  }

  if (searchTerm.length > 100) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: '❌ Search term is too long. Please keep it under 100 characters.' },
    });
  }

  const targetUserId = userOption
    ? userOption.value
    : interaction.member?.user?.id || interaction.user?.id;
  if (!targetUserId) return new NextResponse('Missing user ID', { status: 400 });

  let targetUserName = 'User';
  if (userOption && interaction.data.resolved?.users?.[targetUserId]) {
    targetUserName = interaction.data.resolved.users[targetUserId].username;
  } else if (!userOption) {
    targetUserName = interaction.member?.user?.username || interaction.user?.username || 'User';
  }

  waitUntil(
    (async () => {
      try {
        const payload = await buildUserRatingsPayload(targetUserId, targetUserName, searchTerm);
        await editInteractionResponse(interaction.token, payload);
      } catch (error) {
        console.error('[USER-RATINGS] Search Background Error:', error);
        await editInteractionResponse(interaction.token, {
          content: '❌ An error occurred while searching user ratings.',
        });
      }
    })()
  );

  return NextResponse.json({ type: InteractionResponseType.DeferredChannelMessageWithSource });
}

// Prefix command handler (.userratings / .ur)
export async function handlePrefixUserRatingsSearch(message: Message, args: string[]) {
  try {
    const { targetUserId, fallbackUserName, searchTerm } = await parsePrefixUserRatingsArgs(
      message,
      args
    );

    if (!searchTerm) {
      await message.reply({
        content: '❌ Please provide a search term. Usage: `.ur [@user] <search term>`',
      });
      return;
    }

    if (searchTerm.length > 100) {
      await message.reply({
        content: '❌ Search term is too long. Please keep it under 100 characters.',
      });
      return;
    }

    const payload = await buildUserRatingsPayload(targetUserId, fallbackUserName, searchTerm);
    await message.reply({
      content: payload.content,
      embeds: payload.embeds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      components: payload.components as any,
    });
  } catch (error) {
    console.error('[Prefix USER-RATINGS] Search Error:', error);
    await message.reply({
      content: '❌ An error occurred while searching user ratings.',
    });
  }
}

export function renderUserRatingsEmbed(
  albums: UserRatingSearchResult[],
  displayName: string,
  searchTerm: string
): { data: UserRatingsPayload } {
  const formatLine = (a: UserRatingSearchResult) => {
    const yearPrefix = `\`[${a.releaseYear || '????'}]\``;
    const rawScore = (Number(a.userScore) / 2).toFixed(1);
    const starInt = Math.round(Number(a.userScore));
    const starsDisplay = getStars(starInt);

    return `${yearPrefix} **${rawScore}** ${starsDisplay} : \`${a.artistName} - ${a.name}\``;
  };

  let description = '';

  for (const album of albums) {
    const line = formatLine(album) + '\n';

    if (description.length + line.length > 3900) {
      description += `*...and more (character limit reached)*\n`;
      break;
    }
    description += line;
  }

  return {
    data: {
      embeds: [
        {
          title: `Ratings Search: "${searchTerm}"`,
          description: description.trim(),
          color: 0x9b59b6,
          author: {
            name: `${displayName}'s Ratings`,
          },
          footer: { text: `Found ${albums.length} rated album(s)` },
        },
      ],
      components:
        albums.length > 0
          ? [
              {
                type: ComponentType.ActionRow,
                components: [
                  {
                    type: ComponentType.StringSelect,
                    custom_id: 'album_search_select',
                    placeholder: "View a specific album's details...",
                    options: albums.slice(0, 25).map((a) => ({
                      label: a.name.substring(0, 100),
                      description: `${a.artistName} | Year: ${a.releaseYear || 'Unknown'}`.substring(
                        0,
                        100
                      ),
                      value: a.slug.substring(0, 100),
                    })),
                  },
                ],
              },
            ]
          : [],
    },
  };
}