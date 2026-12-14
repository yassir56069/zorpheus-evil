// app/commands/countdown.ts
import { NextResponse } from 'next/server';
import {
  APIChatInputApplicationCommandInteraction,
  APIMessageComponentButtonInteraction,
  InteractionResponseType,
  ComponentType,
  ButtonStyle,
  APIEmbed,
  APIActionRowComponent,
  APIComponentInMessageActionRow,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import { editInteractionResponse } from './album';
import {
  COMMAND_PERMISSIONS,
  hasInteractionPermission,
  hasPrefixPermission,
} from '@/utils/permissions';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function buildCountdownPrompt(): {
  embeds: APIEmbed[];
  components: APIActionRowComponent<APIComponentInMessageActionRow>[];
} {
  return {
    embeds: [
      {
        title: 'Countdown',
        description: 'Ready to start the countdown?',
        color: 0x5865f2, // Discord Blurple
      },
    ],
    components: [
      {
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.Button,
            style: ButtonStyle.Success,
            label: 'Start',
            custom_id: 'countdown_start',
          },
          {
            type: ComponentType.Button,
            style: ButtonStyle.Danger,
            label: 'Cancel',
            custom_id: 'countdown_cancel',
          },
        ],
      },
    ],
  };
}

/**
 * Slash command handler (/countdown)
 */
export function handleCountdown(interaction: APIChatInputApplicationCommandInteraction) {
  if (!hasInteractionPermission(interaction, COMMAND_PERMISSIONS.countdown)) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: '❌ You do not have permission to use this command.', flags: 64 },
    });
  }

  return NextResponse.json({
    type: InteractionResponseType.ChannelMessageWithSource,
    data: buildCountdownPrompt(),
  });
}

/**
 * Prefix command handler (.countdown / .cd)
 */
export async function handlePrefixCountdown(message: Message) {
  if (!hasPrefixPermission(message, COMMAND_PERMISSIONS.countdown)) {
    await message.reply({ content: '❌ You do not have permission to use this command.' });
    return;
  }

  await message.reply(buildCountdownPrompt());
}

/**
 * Button interaction handler (countdown_start, countdown_cancel)
 */
export async function handleCountdownInteraction(
  interaction: APIMessageComponentButtonInteraction,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  waitUntil: (promise: Promise<any>) => void
): Promise<NextResponse> {
  if (!hasInteractionPermission(interaction, COMMAND_PERMISSIONS.countdown)) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: '❌ You do not have permission to interact with this countdown.', flags: 64 },
    });
  }

  const { custom_id } = interaction.data;

  if (custom_id === 'countdown_cancel') {
    return NextResponse.json({
      type: InteractionResponseType.UpdateMessage,
      data: {
        embeds: [
          {
            title: 'Countdown Cancelled',
            description: 'The countdown was cancelled by the user.',
            color: 0xed4245, // Red
          },
        ],
        components: [],
      },
    });
  }

  if (custom_id === 'countdown_start') {
    const runCountdown = async () => {
      try {
        for (let i = 5; i > 0; i--) {
          await editInteractionResponse(interaction.token, {
            embeds: [
              {
                title: 'Countdown in Progress...',
                description: `**${i}**`,
                color: 0xfee75c, // Yellow
              },
            ],
            components: [],
          });
          await wait(1000);
        }

        await editInteractionResponse(interaction.token, {
          embeds: [
            {
              title: 'Countdown Complete!',
              description: '**Go!**',
              color: 0x57f287, // Green
            },
          ],
          components: [],
        });
      } catch (error) {
        console.error('[COUNTDOWN] Failed during updates:', error);
        await editInteractionResponse(interaction.token, {
          content: '❌ An error occurred during the countdown.',
          embeds: [],
          components: [],
        });
      }
    };

    waitUntil(runCountdown());
    return NextResponse.json({ type: InteractionResponseType.DeferredMessageUpdate });
  }

  return new NextResponse('Unknown button interaction', { status: 400 });
}