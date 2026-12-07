// app/api/interactions/route.ts
import { NextResponse } from 'next/server';
import {
  InteractionType,
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIMessageComponentInteraction,
  APIMessageComponentButtonInteraction,
  ComponentType,
} from 'discord-api-types/v10';
import { verifyDiscordRequest } from '@/utils/verify-discord-request';
import { handlePing } from '@/app/commands/ping';
import { handleFm, handleFmResync, handleFmLove } from '@/app/commands/fm';
import { handleCover, handleCoverButtonInteraction } from '@/app/commands/cover';
import { handleChart, handleServerChart } from '@/app/commands/chart';
import { handleTopChart, handleUnratedTopChart } from '@/app/commands/top-chart';
import { waitUntil } from '@/utils/background';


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

  if (interaction.type === InteractionType.ApplicationCommand) {
    const { name } = interaction.data;

    switch (name) {
      case 'ping':
        return handlePing(interaction as APIChatInputApplicationCommandInteraction);
      case 'fm':
        return handleFm(interaction as APIChatInputApplicationCommandInteraction);
      case 'cover':
        return handleCover(interaction as APIChatInputApplicationCommandInteraction);
      case 'chart':
        return handleChart(interaction as APIChatInputApplicationCommandInteraction);
      case 'serverchart':
        return handleServerChart(interaction as APIChatInputApplicationCommandInteraction);
      case 'top-chart':
        return handleTopChart(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      case 'top-unrated':
        return handleUnratedTopChart(interaction as APIChatInputApplicationCommandInteraction, waitUntil);
      default:
        return new NextResponse('Unknown command', { status: 400 });
    }
  }

  if (interaction.type === InteractionType.MessageComponent) {
    const componentInteraction = interaction as APIMessageComponentInteraction;
    const customId = componentInteraction.data.custom_id;

    if (componentInteraction.data.component_type === ComponentType.Button) {
      const buttonInteraction = componentInteraction as APIMessageComponentButtonInteraction;

      //#region FM Button Interactions
      if (customId.startsWith('resync_fm_')) {
        return handleFmResync(buttonInteraction);
      }
      if (customId.startsWith('love_fm_')) {
        return handleFmLove(buttonInteraction);
      }
      //#endregion

      //#region Cover Button Interactions
      if (customId.startsWith('cov_')) {
        return handleCoverButtonInteraction(buttonInteraction);
      }
      //#endregion
    }

    return new NextResponse('Unhandled component interaction', { status: 400 });
  }

  return new NextResponse('Unhandled interaction type', { status: 404 });
}