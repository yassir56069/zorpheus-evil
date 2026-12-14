// app/commands/register.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataStringOption,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import { db } from '@/utils/db';

async function registerLastfmUsername(
  discordUserId: string,
  fallbackDisplayName: string,
  lastfmUsername?: string
): Promise<string> {
  const trimmed = lastfmUsername?.trim();
  if (!trimmed) {
    return '❌ Please provide a Last.fm username (usage: `.register <lastfm_username>`).';
  }

  try {
    await db.execute({
      sql: `
        INSERT INTO users (userDiscordId, userDisplayName, userLastFMUserName, createdAt)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(userDiscordId) DO UPDATE SET
          userLastFMUserName = excluded.userLastFMUserName,
          ModifiedAt = CURRENT_TIMESTAMP;
      `,
      args: [discordUserId, fallbackDisplayName, trimmed],
    });

    return `✅ Success! Your Last.fm username has been saved as \`${trimmed}\`.`;
  } catch (error) {
    console.error('Database error in register:', error);
    return '-# ❌ There was an error saving your Last.fm username. Please try again later.';
  }
}

// Slash command handler (/register)
export async function handleRegister(interaction: APIChatInputApplicationCommandInteraction) {
  const user = interaction.member?.user || interaction.user;
  const discordUserId = user?.id || '';
  const fallbackName =
    interaction.member?.nick || user?.global_name || user?.username || discordUserId;

  const usernameOption = (
    interaction.data.options?.find((opt) => opt.name === 'username') ??
    interaction.data.options?.[0]
  ) as APIApplicationCommandInteractionDataStringOption | undefined;

  const content = await registerLastfmUsername(
    discordUserId,
    fallbackName,
    usernameOption?.value
  );

  return NextResponse.json({
    type: InteractionResponseType.ChannelMessageWithSource,
    data: { content },
  });
}

// Prefix command handler (.register <lastfm_username>)
export async function handlePrefixRegister(message: Message, args: string[]) {
  const fallbackName =
    message.member?.displayName || message.author.globalName || message.author.username;

  const content = await registerLastfmUsername(
    message.author.id,
    fallbackName,
    args[0]
  );

  await message.reply({ content });
}