// app/commands/join.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataStringOption,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import { db } from '@/utils/db';

interface JoinProfileInput {
  discordUserId: string;
  displayName: string;
  lastfmUsername: string | null;
  rymUsername: string | null;
}

async function upsertUserProfile({
  discordUserId,
  displayName,
  lastfmUsername,
  rymUsername,
}: JoinProfileInput): Promise<string> {
  try {
    await db.execute({
      sql: `
        INSERT INTO users (userDiscordId, userDisplayName, userLastFMUserName, userRYMUserName, createdAt)
        VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(userDiscordId) DO UPDATE SET
          userDisplayName = excluded.userDisplayName,
          userLastFMUserName = COALESCE(excluded.userLastFMUserName, users.userLastFMUserName),
          userRYMUserName = COALESCE(excluded.userRYMUserName, users.userRYMUserName),
          ModifiedAt = CURRENT_TIMESTAMP;
      `,
      args: [discordUserId, displayName, lastfmUsername, rymUsername],
    });

    return (
      `🍷 Welcome to ZORPHEUS 🩸🦇, **${displayName}**! Your profile has been created/updated.\n` +
      (lastfmUsername ? `-# Last.fm: \`${lastfmUsername}\`\n` : '') +
      (rymUsername ? `-# RYM: \`${rymUsername}\`` : '')
    );
  } catch (error) {
    console.error('Database error in join:', error);
    return '-# ❌ There was an error saving your profile to the database. Please try again later.';
  }
}

function parsePrefixJoinArgs(
  args: string[],
  fallbackDisplayName: string
): Omit<JoinProfileInput, 'discordUserId'> {
  const raw = args.join(' ').trim();
  if (!raw) {
    return {
      displayName: fallbackDisplayName,
      lastfmUsername: null,
      rymUsername: null,
    };
  }

  // Split on spaces while preserving quoted values like name:"My Name"
  const tokens = raw.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];

  let displayName = fallbackDisplayName;
  let lastfmUsername: string | null = null;
  let rymUsername: string | null = null;
  const positional: string[] = [];

  for (const token of tokens) {
    const clean = (val: string) => val.replace(/^"(.*)"$/, '$1').trim();
    const lower = token.toLowerCase();

    if (lower.startsWith('fm:') || lower.startsWith('lastfm:')) {
      lastfmUsername = clean(token.slice(token.indexOf(':') + 1)) || null;
    } else if (lower.startsWith('rym:')) {
      rymUsername = clean(token.slice(token.indexOf(':') + 1)) || null;
    } else if (lower.startsWith('name:') || lower.startsWith('display:')) {
      const parsedName = clean(token.slice(token.indexOf(':') + 1));
      if (parsedName) displayName = parsedName;
    } else {
      positional.push(clean(token));
    }
  }

  if (!lastfmUsername && positional[0]) {
    lastfmUsername = positional[0];
  }
  if (!rymUsername && positional[1]) {
    rymUsername = positional[1];
  }

  return { displayName, lastfmUsername, rymUsername };
}

// Slash command handler (/join)
export async function handleJoin(interaction: APIChatInputApplicationCommandInteraction) {
  const user = interaction.member?.user || interaction.user;
  const discordUserId = user?.id || '';
  const options = interaction.data.options ?? [];

  const displayNameOpt = options.find((opt) => opt.name === 'display_name') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;
  const lastfmOpt = options.find((opt) => opt.name === 'lastfm_username') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;
  const rymOpt = options.find((opt) => opt.name === 'rym_username') as
    | APIApplicationCommandInteractionDataStringOption
    | undefined;

  const fallbackName =
    interaction.member?.nick || user?.global_name || user?.username || discordUserId;

  const content = await upsertUserProfile({
    discordUserId,
    displayName: displayNameOpt?.value?.trim() || fallbackName,
    lastfmUsername: lastfmOpt?.value?.trim() || null,
    rymUsername: rymOpt?.value?.trim() || null,
  });

  return NextResponse.json({
    type: InteractionResponseType.ChannelMessageWithSource,
    data: { content },
  });
}

// Prefix command handler (.join [lastfm_username] [rym_username])
export async function handlePrefixJoin(message: Message, args: string[]) {
  const fallbackName =
    message.member?.displayName || message.author.globalName || message.author.username;

  const parsed = parsePrefixJoinArgs(args, fallbackName);
  const content = await upsertUserProfile({
    discordUserId: message.author.id,
    ...parsed,
  });

  await message.reply({ content });
}