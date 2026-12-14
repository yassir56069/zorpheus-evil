// app/commands/import.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataAttachmentOption,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import { batchImportRatings } from '@/utils/database/ratings-service';

type WaitUntilFn = (promise: Promise<unknown>) => void;

interface ParsedCsvRecord {
  artistName: string;
  albumName: string;
  releaseYear: string;
  score: number;
}

async function importCsvRatings(discordUserId: string, fileUrl: string): Promise<string> {
  const response = await fetch(fileUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch CSV (${response.status})`);
  }

  const text = await response.text();
  const lines = text.trim().split('\n');
  const recordsToInsert: ParsedCsvRecord[] = [];

  for (let i = 1; i < lines.length; i++) {
    let unquotedLine = lines[i].trim();
    if (!unquotedLine) continue;

    if (unquotedLine.startsWith('"')) unquotedLine = unquotedLine.substring(1);
    if (unquotedLine.endsWith('"')) {
      unquotedLine = unquotedLine.substring(0, unquotedLine.length - 1);
    }

    const columns = unquotedLine.split('","');
    if (columns.length < 8) continue;

    const scoreStr = columns[7];
    if (!scoreStr) continue;

    const score = parseInt(scoreStr, 10);
    if (isNaN(score)) continue;

    const firstName = columns[3] || columns[1];
    const lastName = columns[4] || columns[2];
    const artistName = [firstName, lastName].filter(Boolean).join(' ').trim();
    const albumName = columns[5].trim();
    const releaseYear = columns[6].trim();

    if (!artistName || !albumName) continue;

    recordsToInsert.push({
      artistName,
      albumName,
      releaseYear,
      score,
    });
  }

  if (recordsToInsert.length === 0) {
    return '❌ Found no valid ratings to import in the CSV.';
  }

  await batchImportRatings(discordUserId, recordsToInsert);

  return `✅ **Import Complete!** Successfully processed and imported **${recordsToInsert.length}** ratings into your profile.`;
}

async function updateDiscordInteraction(
  interaction: APIChatInputApplicationCommandInteraction,
  content: string
) {
  const url = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;

  await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
}

// Slash command handler (/import)
export async function handleImport(
  interaction: APIChatInputApplicationCommandInteraction,
  waitUntil?: WaitUntilFn
) {
  const discordUserId = interaction.member?.user.id || interaction.user?.id || '';
  const options = interaction.data.options ?? [];

  const fileOption = options.find((opt) => opt.name === 'file') as
    | APIApplicationCommandInteractionDataAttachmentOption
    | undefined;

  if (!fileOption || !interaction.data.resolved?.attachments) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: '❌ You must upload a CSV file.', flags: 64 },
    });
  }

  const attachment = interaction.data.resolved.attachments[fileOption.value];

  if (!attachment?.filename.toLowerCase().endsWith('.csv')) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: '❌ Please upload a valid `.csv` file format.', flags: 64 },
    });
  }

  const processImport = async () => {
    try {
      const resultMessage = await importCsvRatings(discordUserId, attachment.url);
      await updateDiscordInteraction(interaction, resultMessage);
    } catch (e) {
      console.error('[Slash /import] Failed to parse/import CSV:', e);
      await updateDiscordInteraction(
        interaction,
        '❌ Something went wrong while importing your file.'
      );
    }
  };

  if (waitUntil) {
    waitUntil(processImport());
  } else {
    void processImport();
  }

  return NextResponse.json({
    type: InteractionResponseType.DeferredChannelMessageWithSource,
    data: { flags: 64 },
  });
}

// Prefix command handler (.import)
export async function handlePrefixImport(message: Message, _args: string[]) {
  const attachment =
    message.attachments.find((a) => a.name?.toLowerCase().endsWith('.csv')) ??
    message.attachments.first();

  if (!attachment) {
    await message.reply({
      content: '❌ You must attach a `.csv` file (usage: `.import` with a `.csv` attached).',
    });
    return;
  }

  if (!attachment.name?.toLowerCase().endsWith('.csv')) {
    await message.reply({
      content: '❌ Please upload a valid `.csv` file format.',
    });
    return;
  }

  const statusMessage = await message.reply({
    content: '⏳ Importing your CSV ratings, please wait...',
  });

  try {
    const resultMessage = await importCsvRatings(message.author.id, attachment.url);
    await statusMessage.edit({ content: resultMessage });
  } catch (e) {
    console.error('[Prefix .import] Failed to parse/import CSV:', e);
    await statusMessage.edit({
      content: '❌ Something went wrong while importing your file.',
    });
  }
}