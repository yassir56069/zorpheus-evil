// app/api/interactions/route.ts
import { NextResponse } from 'next/server';
import {
  InteractionType,
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIMessageComponentInteraction,
  APIMessageComponentButtonInteraction,
  APIMessageComponentSelectMenuInteraction,
  ComponentType,
} from 'discord-api-types/v10';
import { verifyDiscordRequest } from '@/utils/verify-discord-request';
import { waitUntil } from '@/utils/background';
import {
  handleCountdown,
  handleCountdownInteraction,
} from '@/app/commands/countdown';
// Command handlers
import {
  handleProfile,
  handleProfileButtonInteraction,
} from '@/app/commands/profile';
import { handlePing } from '@/app/commands/ping';
import { handleFm, handleFmResync, handleFmLove } from '@/app/commands/fm';
import { handleCover, handleCoverButtonInteraction } from '@/app/commands/cover';
import { handleChart, handleServerChart } from '@/app/commands/chart';
import { handleTopChart, handleUnratedTopChart } from '@/app/commands/top-chart';
import {
  handleAlbum,
  handleAlbumSearch,
  renderAlbumEmbed,
  editInteractionResponse,
  handleCanonizeAlbum,
  handleCanonizeAlbumById,
} from '@/app/commands/album';
import {
  handleFeaturedAlbum,
  handleFeatureQueueAdd,
  handleFeatureQueueList,
  handleFeaturePoints,
  handleFeatureTick,
} from '@/app/commands/featured';
import {
  handleListUnrated,
  handleTopAlbums,
  handleDonorAlbums,
} from '@/app/commands/top-albums';
import { handleUserRatingsSearch } from '@/app/commands/user-ratings';
import { handleFeaturedChart } from '@/app/commands/featured-chart';
import { handleArtistSearch, renderArtistEmbed } from '@/app/commands/artists';
import { handleRate } from '@/app/commands/rate';
import { handleRc } from '@/app/commands/rc';
// Database services
import { upsertRating } from '@/utils/database/ratings-service';
import { getAlbumById, getOrCreateAlbum } from '@/utils/database/album-service';
import { handleImport } from '@/app/commands/import';
import { handleJoin } from '@/app/commands/join';
import { handleRegister } from '@/app/commands/register';
import { handleMusicPage, handleMusicPageButton } from '@/app/commands/music-page';
import { handleHelp, handleHelpButton } from '@/app/commands/help';
import { handleSetPlaceholder } from '@/app/commands/set-placeholder';

export async function POST(req: Request) {
  const { isValid, interaction } = await verifyDiscordRequest(
    req,
    process.env.DISCORD_PUBLIC_KEY!
  );

  if (!isValid || !interaction) {
    return new NextResponse('Invalid request signature', { status: 401 });
  }

  if (interaction.type === InteractionType.Ping) {
    return NextResponse.json({ type: InteractionResponseType.Pong });
  }

  //#region Slash Commands
  if (interaction.type === InteractionType.ApplicationCommand) {
    const { name } = interaction.data;

    switch (name) {
      case 'help':
        return handleHelp(interaction as APIChatInputApplicationCommandInteraction);
      case 'ping':
        return handlePing(interaction as APIChatInputApplicationCommandInteraction);
      case 'join':
        return handleJoin(interaction as APIChatInputApplicationCommandInteraction);
      case 'register':
        return handleRegister(interaction as APIChatInputApplicationCommandInteraction);
      case 'fm':
        return handleFm(interaction as APIChatInputApplicationCommandInteraction);
      case 'cover':
        return handleCover(interaction as APIChatInputApplicationCommandInteraction);
      case 'rc':
        return handleRc(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'chart':
        return handleChart(interaction as APIChatInputApplicationCommandInteraction);
      case 'serverchart':
        return handleServerChart(interaction as APIChatInputApplicationCommandInteraction);
      case 'top-chart':
        return handleTopChart(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'top-unrated':
        return handleUnratedTopChart(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'album':
        return handleAlbum(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'album-search':
        return handleAlbumSearch(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'artist-search':
        return handleArtistSearch(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'rate':
        return handleRate(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'import':
        return handleImport(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'canonize-album':
        return handleCanonizeAlbum(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'canonize-album-id':
        return handleCanonizeAlbumById(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'featured-album':
        return handleFeaturedAlbum(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'feature-queue': {
        const chatInteraction = interaction as APIChatInputApplicationCommandInteraction;
        const subName = chatInteraction.data.options?.[0]?.name;
        if (subName === 'add') {
          return handleFeatureQueueAdd(chatInteraction, waitUntil);
        }
        return handleFeatureQueueList(chatInteraction, waitUntil);
      }
      case 'feature-points':
        return handleFeaturePoints(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'feature-tick':
        return handleFeatureTick(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'featured-chart':
        return handleFeaturedChart(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'list-unrated':
        return handleListUnrated(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'top-albums':
        return handleTopAlbums(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'donor-albums':
        return handleDonorAlbums(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'user-ratings':
        return handleUserRatingsSearch(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'profile':
        return handleProfile(interaction as APIChatInputApplicationCommandInteraction);
      case 'music-page':
        return handleMusicPage(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'countdown':
        return handleCountdown(interaction as APIChatInputApplicationCommandInteraction);
      case 'set-placeholder':
        return handleSetPlaceholder(interaction as APIChatInputApplicationCommandInteraction);
      default:
        return new NextResponse('Unknown command', { status: 400 });
    }
  }
  //#endregion

  //#region Component Interactions (Menus & Buttons)
  if (interaction.type === InteractionType.MessageComponent) {
    const componentInteraction = interaction as APIMessageComponentInteraction;
    const customId = componentInteraction.data.custom_id;

    //#region Select Menus
    if (componentInteraction.data.component_type === ComponentType.StringSelect) {
      const selectInteraction = componentInteraction as APIMessageComponentSelectMenuInteraction;

      // Rating from /rate or .rate
      if (customId.startsWith('rate_select_')) {
        const userIdFromId = customId.replace('rate_select_', '');
        const actingUserId = selectInteraction.member?.user.id || selectInteraction.user?.id;

        if (actingUserId !== userIdFromId) {
          return NextResponse.json({
            type: InteractionResponseType.ChannelMessageWithSource,
            data: { content: "This menu isn't for you!", flags: 64 },
          });
        }

        const score = parseInt(selectInteraction.data.values[0], 10);
        const embed = selectInteraction.message.embeds[0];
        const description = embed?.description || '';
        const [artistName, albumName] = description
          .split(' - ')
          .map((s) => s.replace(/[\*\?]/g, '').trim());

        const album = await getOrCreateAlbum({
          name: albumName,
          artistName,
          userId: actingUserId!,
        });
        await upsertRating(actingUserId!, album!.slug as string, score);

        return NextResponse.json({
          type: InteractionResponseType.UpdateMessage,
          data: {
            content: `✅ Successfully rated **${albumName}** by **${artistName}**: **${score / 2}** stars.`,
            embeds: [],
            components: [],
          },
        });
      }

      // Rating from Embed (/album & /album-search)
      if (customId === 'rate_album_embed') {
        const actingUserId = selectInteraction.member?.user.id || selectInteraction.user?.id;
        const score = parseInt(selectInteraction.data.values[0], 10);

        if (!actingUserId) {
          return NextResponse.json({
            type: InteractionResponseType.ChannelMessageWithSource,
            data: { content: 'Unauthorized', flags: 64 },
          });
        }

        const embed = selectInteraction.message.embeds[0];
        const slugMatch = embed?.footer?.text?.match(/Slug: (.+)/);
        const slug = slugMatch ? slugMatch[1] : null;

        if (!slug) {
          return NextResponse.json({
            type: InteractionResponseType.ChannelMessageWithSource,
            data: { content: '❌ Could not determine album from embed.', flags: 64 },
          });
        }

        waitUntil(
          (async () => {
            try {
              await upsertRating(actingUserId, slug, score);
              const result = await renderAlbumEmbed(slug);
              await editInteractionResponse(interaction.token, { ...result.data });
            } catch (error) {
              console.error('[ALBUM] Background embed update error:', error);
            }
          })()
        );

        return NextResponse.json({
          type: InteractionResponseType.DeferredMessageUpdate,
        });
      }

      // Album Search Select (also used inside Artist Discography embed)
      if (customId === 'album_search_select') {
        const selectedSlug = componentInteraction.data.values[0];

        waitUntil(
          (async () => {
            try {
              const result = await renderAlbumEmbed(selectedSlug);
              await editInteractionResponse(interaction.token, {
                content: '',
                ...result.data,
              });
            } catch (error) {
              console.error('[ALBUM] Select Menu Background Error:', error);
              await editInteractionResponse(interaction.token, {
                content: '❌ An internal error occurred while retrieving the album.',
                embeds: [],
                components: [],
              });
            }
          })()
        );

        return NextResponse.json({
          type: InteractionResponseType.UpdateMessage,
          data: {
            content: `⏳ Fetching statistics and cover art for \`${selectedSlug}\`. This might take a moment...`,
            embeds: [],
            components: [],
          },
        });
      }

      // Artist Search Select
      if (customId === 'artist_search_select') {
        const selectedArtist = componentInteraction.data.values[0];

        waitUntil(
          (async () => {
            try {
              const result = await renderArtistEmbed(selectedArtist);
              await editInteractionResponse(interaction.token, {
                content: '',
                ...result.data,
              });
            } catch (error) {
              console.error('[ARTIST] Select Menu Background Error:', error);
              await editInteractionResponse(interaction.token, {
                content: '❌ Could not load discography.',
              });
            }
          })()
        );

        return NextResponse.json({
          type: InteractionResponseType.UpdateMessage,
          data: {
            content: `⏳ Loading discography for **${selectedArtist}**...`,
            embeds: [],
            components: [],
          },
        });
      }
    }
    //#endregion

    //#region Buttons
    if (componentInteraction.data.component_type === ComponentType.Button) {
      const buttonInteraction = componentInteraction as APIMessageComponentButtonInteraction;

      if (customId.startsWith('countdown_')) {
        return handleCountdownInteraction(buttonInteraction, waitUntil);
      }

      if (customId.startsWith('help:')) {
        return handleHelpButton(buttonInteraction);
      }

      if (customId.startsWith('resync_fm_')) {
        return handleFmResync(buttonInteraction);
      }
      if (customId.startsWith('love_fm_')) {
        return handleFmLove(buttonInteraction);
      }
      if (customId.startsWith('cov_')) {
        return handleCoverButtonInteraction(buttonInteraction);
      }

      if (customId.startsWith('profile_')) {
        return handleProfileButtonInteraction(buttonInteraction);
      }

      if (customId.startsWith('mpage:')) {
        return handleMusicPageButton(buttonInteraction, waitUntil);
      }

      if (customId.startsWith('view_artist:')) {
        const albumId = parseInt(customId.split(':')[1], 10);

        waitUntil(
          (async () => {
            try {
              const album = await getAlbumById(albumId);
              if (!album) {
                await editInteractionResponse(interaction.token, {
                  content: '❌ Could not find the original album to retrieve the artist.',
                });
                return;
              }

              const result = await renderArtistEmbed(album.artistName as string);
              await editInteractionResponse(interaction.token, {
                content: '',
                ...result.data,
              });
            } catch (error) {
              console.error('[ARTIST] Button Background Error:', error);
              await editInteractionResponse(interaction.token, {
                content: '❌ Could not load the discography.',
              });
            }
          })()
        );

        return NextResponse.json({
          type: InteractionResponseType.UpdateMessage,
          data: {
            content: '⏳ Loading discography, please wait ...',
            embeds: [],
            components: [],
          },
        });
      }
    }
    //#endregion

    return new NextResponse('Unhandled component interaction', { status: 400 });
  }
  //#endregion

  return new NextResponse('Unhandled interaction type', { status: 404 });
}