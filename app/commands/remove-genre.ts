// app/commands/remove-genre.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIMessageComponentSelectMenuInteraction,
  ComponentType,
  APIActionRowComponent,
  APIComponentInMessageActionRow,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import { getAlbumById, getOrCreateAlbum } from '@/utils/database/album-service';
import { getUserLastFM } from '@/utils/database/user-service';
import { removeAlbumGenre, VALID_GENRES } from '@/utils/database/genre-service';
import { editInteractionResponse } from './album';
import {
  COMMAND_PERMISSIONS,
  hasInteractionPermission,
  hasPrefixPermission,
} from '@/utils/permissions';

const LASTFM_API_KEY = process.env.LASTFM_API_KEY;

function titleCase(str: string): string {
  return str.replace(
    /\w\S*/g,
    (txt) => txt.charAt(0).toUpperCase() + txt.substring(1).toLowerCase()
  );
}

async function buildRemoveGenrePayload(
  discordUserId: string,
  rawAlbumId?: string
): Promise<{
  content: string;
  components?: APIActionRowComponent<APIComponentInMessageActionRow>[];
}> {
  let targetAlbumId: number | undefined;
  let targetAlbumName = '';
  let targetAlbumArtist = '';

  if (rawAlbumId !== undefined && rawAlbumId.trim() !== '') {
    const parsed = Number(rawAlbumId.trim());
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return {
        content: `❌ Invalid album ID \`${rawAlbumId}\`. Provide a numeric album ID or omit it to use your current Last.fm track.`,
      };
    }

    const albumRecord = await getAlbumById(parsed);
    if (!albumRecord) {
      return { content: `❌ Could not find an album with ID \`${parsed}\`.` };
    }

    targetAlbumId = albumRecord.id as number;
    targetAlbumName = albumRecord.name as string;
    targetAlbumArtist = albumRecord.artistName as string;
  } else {
    const lastfmUsername = (await getUserLastFM(discordUserId)) as string | null;
    if (!lastfmUsername) {
      return {
        content: `You haven't registered your Last.fm username yet! Provide an album ID directly.`,
      };
    }

    const apiUrl = `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${encodeURIComponent(
      lastfmUsername
    )}&api_key=${LASTFM_API_KEY}&format=json&limit=1`;
    const response = await fetch(apiUrl);
    const data = await response.json();

    if (data.error || !data.recenttracks || data.recenttracks.track.length === 0) {
      return { content: `Could not find any recent tracks for user \`${lastfmUsername}\`.` };
    }

    const track = data.recenttracks.track[0];
    const artist = track.artist['#text'];
    const albumName = track.album['#text'];
    const albumMbid = track.album.mbid || null;

    if (!albumName) {
      return {
        content: `Your current track doesn't have an album associated with it. Please provide an album ID directly.`,
      };
    }

    const albumRecord = await getOrCreateAlbum({
      name: albumName,
      artistName: artist,
      mbid: albumMbid,
      userId: discordUserId,
    });

    if (!albumRecord) {
      return { content: `❌ Failed to process the album.` };
    }

    targetAlbumId = albumRecord.id as number;
    targetAlbumName = albumRecord.name as string;
    targetAlbumArtist = albumRecord.artistName as string;
  }

  const sortedGenres = [...VALID_GENRES].sort();
  if (sortedGenres.length === 0) {
    return { content: `❌ No valid genres are configured.` };
  }

  const components: APIActionRowComponent<APIComponentInMessageActionRow>[] = [];
  for (let i = 0; i < sortedGenres.length && components.length < 5; i += 25) {
    const chunk = sortedGenres.slice(i, i + 25).map((g) => ({
      label: titleCase(g),
      value: `${targetAlbumId}::${g}`,
    }));

    const startLetter = chunk[0].label.charAt(0).toUpperCase();
    const endLetter = chunk[chunk.length - 1].label.charAt(0).toUpperCase();

    components.push({
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.StringSelect,
          custom_id: `remove_genre_select_${components.length + 1}`,
          placeholder: `Select a genre to remove (${startLetter}-${endLetter})`,
          options: chunk,
        },
      ],
    });
  }

  return {
    content: `🗑️ **Remove a genre** from **${targetAlbumName}** by **${targetAlbumArtist}** (ID: \`${targetAlbumId}\`):\nChoose a genre from the dropdowns below.`,
    components,
  };
}

/**
 * Slash command handler (/remove-genre)
 */
export async function handleRemoveGenre(
  interaction: APIChatInputApplicationCommandInteraction,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  waitUntil: (promise: Promise<any>) => void
) {
  if (!hasInteractionPermission(interaction, COMMAND_PERMISSIONS.removeGenre)) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: '❌ You do not have permission to use this command.', flags: 64 },
    });
  }

  const options = interaction.data.options ?? [];
  const albumIdOption = options.find((opt) => opt.name === 'album-id');
  const rawAlbumId =
    albumIdOption && 'value' in albumIdOption ? String(albumIdOption.value) : undefined;
  const discordUserId = interaction.member?.user?.id || interaction.user?.id || '';

  waitUntil(
    (async () => {
      try {
        const payload = await buildRemoveGenrePayload(discordUserId, rawAlbumId);
        await editInteractionResponse(interaction.token, payload);
      } catch (error) {
        console.error(`[GENRE] FATAL error in remove-genre task:`, error);
        await editInteractionResponse(interaction.token, {
          content: `❌ An internal error occurred while fetching the album.`,
        });
      }
    })()
  );

  return NextResponse.json({ type: InteractionResponseType.DeferredChannelMessageWithSource });
}

/**
 * Prefix command handler (.removegenre / .rg [album-id])
 */
export async function handlePrefixRemoveGenre(message: Message, args: string[]) {
  if (!hasPrefixPermission(message, COMMAND_PERMISSIONS.removeGenre)) {
    await message.reply({ content: '❌ You do not have permission to use this command.' });
    return;
  }

  if ('sendTyping' in message.channel) {
    await message.channel.sendTyping().catch(() => {});
  }

  try {
    const payload = await buildRemoveGenrePayload(message.author.id, args[0]);
    await message.reply(payload);
  } catch (error) {
    console.error(`[GENRE] FATAL error in prefix .removegenre:`, error);
    await message.reply({ content: `❌ An internal error occurred while fetching the album.` });
  }
}

/**
 * Dropdown interaction handler (remove_genre_select_*)
 */
export async function handleRemoveGenreSelect(
  interaction: APIMessageComponentSelectMenuInteraction,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  waitUntil: (promise: Promise<any>) => void
) {
  if (!hasInteractionPermission(interaction, COMMAND_PERMISSIONS.removeGenre)) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: '❌ You do not have permission to remove genres.', flags: 64 },
    });
  }

  const selectedValue = interaction.data.values[0];
  const [albumIdStr, ...genreParts] = selectedValue.split('::');
  const genre = genreParts.join('::');

waitUntil(
    (async () => {
      try {
        const success = await removeAlbumGenre(Number(albumIdStr), genre);

        if (success) {
          await editInteractionResponse(interaction.token, {
            content: `✅ Successfully removed the tag \`${titleCase(genre)}\` from the album (and any canonized editions)!`,
            components: [],
          });
        } else {
          await editInteractionResponse(interaction.token, {
            content: `❌ Could not remove \`${titleCase(genre)}\`. It was not attached to this album or any canonized editions underneath it.`,
            components: [],
          });
        }
      } catch (error) {
        console.error(`[GENRE] error removing genre:`, error);
        await editInteractionResponse(interaction.token, {
          content: `❌ Failed to remove genre due to a database error.`,
          components: [],
        });
      }
    })()
  );

  return NextResponse.json({ type: InteractionResponseType.DeferredMessageUpdate });
}