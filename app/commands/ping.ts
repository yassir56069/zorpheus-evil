// app/commands/ping.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import { pingUsersTable } from '@/utils/database/user-service';

function getSnowflakeLatencyMs(snowflakeId: string): number {
  const id = BigInt(snowflakeId);
  const creationTimestamp = Number((id >> BigInt(22)) + BigInt('1420070400000'));
  return Date.now() - creationTimestamp;
}

async function buildPingContent(snowflakeId: string, discordUserId: string): Promise<string> {
  const discordLatency = getSnowflakeLatencyMs(snowflakeId);
  const dbResult = await pingUsersTable(discordUserId);

  if (!dbResult.ok) {
    return `BOING!! ZOOM!! \n-# ${discordLatency}ms | DB Error (${dbResult.dbLatencyMs}ms): ${dbResult.error}`;
  }

  const userStatus = dbResult.user
    ? `User: ${dbResult.user.userDisplayName || dbResult.user.userDiscordId}`
    : `User: not registered`;

  return `BOING!! ZOOM!! \n-# ${discordLatency}ms | SQLite: ${dbResult.dbLatencyMs}ms (${dbResult.totalUsers} users, ${userStatus})`;
}

// Slash command handler (/ping)
export async function handlePing(interaction: APIChatInputApplicationCommandInteraction) {
  const discordUserId = interaction.member?.user.id || interaction.user?.id || '';
  const content = await buildPingContent(interaction.id, discordUserId);

  return NextResponse.json({
    type: InteractionResponseType.ChannelMessageWithSource,
    data: { content },
  });
}

// Prefix command handler (.ping)
export async function handlePrefixPing(message: Message) {
  const content = await buildPingContent(message.id, message.author.id);
  await message.reply({ content });
}