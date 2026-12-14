/* eslint-disable @typescript-eslint/no-unused-vars */
// app/commands/featured.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIEmbed,
} from 'discord-api-types/v10';
import { PermissionFlagsBits, type Message, type MessageEditOptions } from 'discord.js';

import { getAlbumWithStats } from '@/utils/database/album-service';
import {
  getCurrentFeaturedAlbum,
  enqueueAlbumForFeature,
  getFeatureQueue,
  isAlbumFeatureEligible,
  getUserFeaturePoints,
  getFeatureLeaderboard,
  tickFeaturedAlbum,
  FEATURE_DURATION_DAYS,
} from '@/utils/database/feature-service';
import { editInteractionResponse, renderAlbumEmbed } from './album';
import { fetchImageBuffer, isValidImageUrl, findCoverArt } from './rc';

const APP_ID = process.env.DISCORD_APPLICATION_ID;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type WaitUntilFn = (promise: Promise<any>) => void;

interface FeaturedAlbumPayload {
  content: string;
  embeds?: APIEmbed[];
  components?: MessageEditOptions['components'];
  imageBuffer?: Buffer;
}

// ---------------------------------------------------------------------------
// Shared Core Logic
// ---------------------------------------------------------------------------

async function buildFeaturedAlbumPayload(): Promise<FeaturedAlbumPayload> {
  const featured = await getCurrentFeaturedAlbum();

  if (!featured) {
    return {
      content:
        '📭 There is no featured album this week. Use `/feature-queue add` or `.fq add <slug>` to nominate one!',
    };
  }

  const result = await renderAlbumEmbed(featured.albumSlug);
  const embedData = result.data;

  if (!embedData.embeds || embedData.embeds.length === 0) {
    return {
      content: embedData.content || '❌ Failed to load the featured album.',
    };
  }

  const embed: APIEmbed = { ...embedData.embeds[0] };

  const endDate = new Date(featured.endDate + 'T00:00:00.000Z');
  const daysLeft = Math.max(
    0,
    Math.ceil((endDate.getTime() - Date.now()) / (1000 * 60 * 60 * 24))
  );

  embed.description = [
    embed.description,
    '',
    `🏆 **Feature Score:** ${featured.featureScore} pts  ·  **Ratings this week:** ${featured.ratingCount}`,
    `⏳ **${daysLeft} day${daysLeft !== 1 ? 's' : ''} left** (ends <t:${Math.floor(endDate.getTime() / 1000)}:D>)`,
    '',
    `_Rate this album this week to earn **+1 feature point**!_`,
  ]
    .filter(Boolean)
    .join('\n');

  embed.color = 0xf5a623;

  const album = await getAlbumWithStats(featured.albumSlug);
  if (!album) throw new Error(`getAlbumWithStats failed for ${featured.albumSlug}`);

  let finalCoverUrl = album.coverArtUrl;
  if (!(await isValidImageUrl(finalCoverUrl))) {
    finalCoverUrl = await findCoverArt(album.artistName, album.name);
  }

  if (finalCoverUrl) {
    finalCoverUrl = finalCoverUrl.replace(/\/\d+x\d+\//, '/1000x1000/');
    const imageBuffer = await fetchImageBuffer(finalCoverUrl);

    delete embed.thumbnail;
    embed.image = { url: 'attachment://cover.png' };

    return {
      content: '⭐ **Featured Album of the Week!** ⭐',
      embeds: [embed],
      components: embedData.components as MessageEditOptions['components'],
      imageBuffer,
    };
  }

  return {
    content: '⭐ **Featured Album of the Week!** ⭐\n*(Cover art unavailable.)*',
    embeds: [embed],
    components: embedData.components as MessageEditOptions['components'],
  };
}

async function enqueueFeaturedAlbum(userId: string, albumSlug?: string): Promise<string> {
  const slug = albumSlug?.trim();
  if (!slug) {
    return '❌ Please provide an album slug (e.g. `.fq add <album-slug>`).';
  }

  const eligibility = await isAlbumFeatureEligible(slug);
  if (!eligibility.eligible) {
    return `❌ **${slug}** cannot be featured: ${eligibility.reason}`;
  }

  const result = await enqueueAlbumForFeature(userId, slug);
  if (!result.success) {
    return `❌ Could not add album to the feature queue: ${result.reason}`;
  }

  const album = await getAlbumWithStats(slug);
  const albumLabel = album ? `**${album.name}** by ${album.artistName}` : `\`${slug}\``;
  const startTs = Math.floor(new Date(result.startDate! + 'T00:00:00.000Z').getTime() / 1000);

  return [
    `✅ ${albumLabel} has been added to the **feature queue**!`,
    `📅 It will be featured starting <t:${startTs}:D> for ${FEATURE_DURATION_DAYS} days.`,
    `_(Current ratings: ${eligibility.ratingCount}/${4} — one away from ranking!)_`,
  ].join('\n');
}

async function buildFeatureQueueListContent(): Promise<string> {
  const [featured, queue] = await Promise.all([
    getCurrentFeaturedAlbum(),
    getFeatureQueue(),
  ]);

  const lines: string[] = [];

  if (featured) {
    const endTs = Math.floor(new Date(featured.endDate + 'T00:00:00.000Z').getTime() / 1000);
    lines.push(`⭐ **Currently Featured** — \`${featured.albumSlug}\` (ends <t:${endTs}:D>)`);
    lines.push('');
  }

  if (queue.length === 0) {
    lines.push(
      '📭 The feature queue is empty. Use `/feature-queue add` or `.fq add <slug>` to nominate an album!'
    );
  } else {
    lines.push('**📋 Feature Queue:**');
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      const startTs = Math.floor(new Date(entry.startDate + 'T00:00:00.000Z').getTime() / 1000);
      lines.push(
        `**${i + 1}.** \`${entry.albumSlug}\` — <t:${startTs}:D> (nominated by <@${entry.userId}>)`
      );
    }
  }

  return lines.join('\n');
}

async function buildFeaturePointsContent(
  targetUserId: string,
  isSelf: boolean
): Promise<string> {
  const [userPoints, leaderboard] = await Promise.all([
    getUserFeaturePoints(targetUserId),
    getFeatureLeaderboard(5),
  ]);

  const lbLines = leaderboard.map((entry, i) => {
    const medal = ['🥇', '🥈', '🥉'][i] ?? `**${i + 1}.**`;
    return `${medal} <@${entry.userId}> — **${entry.points} pt${entry.points !== 1 ? 's' : ''}**`;
  });

  const subjectLine = isSelf
    ? `🎯 You have **${userPoints} feature point${userPoints !== 1 ? 's' : ''}**.`
    : `🎯 <@${targetUserId}> has **${userPoints} feature point${userPoints !== 1 ? 's' : ''}**.`;

  return [
    subjectLine,
    '',
    '**🏆 Top 5 Feature Contributors:**',
    ...lbLines,
    '',
    '_Earn points by rating the featured album during its active week._',
  ].join('\n');
}

async function runFeatureTick(): Promise<string> {
  const { activated, expired } = await tickFeaturedAlbum();

  const parts: string[] = [];
  if (expired) parts.push(`📤 Expired: \`${expired}\` (isFeatured set to 2).`);
  if (activated) parts.push(`📥 Activated: \`${activated}\` is now the featured album!`);
  if (!expired && !activated) parts.push('ℹ️ Nothing to rotate right now.');

  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// 1. Featured Album (/featured-album & .featured / .fa)
// ---------------------------------------------------------------------------

export async function handleFeaturedAlbum(
  interaction: APIChatInputApplicationCommandInteraction,
  _waitUntil?: WaitUntilFn
) {
  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
      headers: { 'Content-Type': 'application/json' },
    }
  );

  if (!APP_ID) {
    console.error('[FEATURED] Missing DISCORD_APPLICATION_ID');
    return new NextResponse(null, { status: 204 });
  }

  try {
    const payload = await buildFeaturedAlbumPayload();

    if (payload.imageBuffer) {
      const formData = new FormData();
      formData.append('file', new Blob([Uint8Array.from(payload.imageBuffer)], { type: 'image/png' }), 'cover.png');
      formData.append(
        'payload_json',
        JSON.stringify({
          content: payload.content,
          embeds: payload.embeds,
          components: payload.components,
        })
      );

      await fetch(
        `https://discord.com/api/v10/webhooks/${APP_ID}/${interaction.token}/messages/@original`,
        { method: 'PATCH', body: formData }
      );
    } else {
      await editInteractionResponse(interaction.token, {
        content: payload.content,
        embeds: payload.embeds,
        components: payload.components,
      });
    }
  } catch (error) {
    console.error('[FEATURED] Error:', error);
    await editInteractionResponse(interaction.token, {
      content: '❌ An internal error occurred while fetching the featured album.',
    });
  }

  return new NextResponse(null, { status: 204 });
}

export async function handlePrefixFeaturedAlbum(message: Message) {
  const statusMsg = await message.reply({ content: '⏳ Loading featured album...' });

  try {
    const payload = await buildFeaturedAlbumPayload();

    await statusMsg.edit({
      content: payload.content,
      embeds: payload.embeds,
      components: payload.components,
      files: payload.imageBuffer
        ? [{ attachment: payload.imageBuffer, name: 'cover.png' }]
        : undefined,
    });
  } catch (error) {
    console.error('[Prefix .featured Error]', error);
    await statusMsg.edit({
      content: '❌ An internal error occurred while fetching the featured album.',
    });
  }
}

// ---------------------------------------------------------------------------
// 2. Feature Queue Add (/feature-queue add & .fq add <slug>)
// ---------------------------------------------------------------------------

export async function handleFeatureQueueAdd(
  interaction: APIChatInputApplicationCommandInteraction,
  _waitUntil?: WaitUntilFn
) {
  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
      headers: { 'Content-Type': 'application/json' },
    }
  );

  if (!APP_ID) return new NextResponse(null, { status: 204 });

  type RawOpt = { name: string; value?: unknown; options?: RawOpt[] };
  const topOptions = (interaction.data as { options?: RawOpt[] }).options ?? [];
  const subOpt = topOptions.find((o) => o.name === 'add');
  const slugOpt =
    subOpt?.options?.find((o) => o.name === 'album') ??
    topOptions.find((o) => o.name === 'album');
  const albumSlug = slugOpt?.value as string | undefined;

  const userId =
    interaction.member?.user?.id ??
    (interaction as unknown as { user?: { id: string } }).user?.id ??
    'unknown';

  try {
    const content = await enqueueFeaturedAlbum(userId, albumSlug);
    await editInteractionResponse(interaction.token, { content });
  } catch (error) {
    console.error('[FEATURED] handleFeatureQueueAdd error:', error);
    await editInteractionResponse(interaction.token, {
      content: '❌ An internal error occurred.',
    });
  }

  return new NextResponse(null, { status: 204 });
}

export async function handlePrefixFeatureQueueAdd(message: Message, args: string[]) {
  const albumSlug = args[0];
  try {
    const content = await enqueueFeaturedAlbum(message.author.id, albumSlug);
    await message.reply({ content });
  } catch (error) {
    console.error('[Prefix .fq add Error]', error);
    await message.reply({ content: '❌ An internal error occurred.' });
  }
}

// ---------------------------------------------------------------------------
// 3. Feature Queue List (/feature-queue list & .fq list)
// ---------------------------------------------------------------------------

export async function handleFeatureQueueList(
  interaction: APIChatInputApplicationCommandInteraction,
  _waitUntil?: WaitUntilFn
) {
  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
      headers: { 'Content-Type': 'application/json' },
    }
  );

  if (!APP_ID) return new NextResponse(null, { status: 204 });

  try {
    const content = await buildFeatureQueueListContent();
    await editInteractionResponse(interaction.token, { content });
  } catch (error) {
    console.error('[FEATURED] handleFeatureQueueList error:', error);
    await editInteractionResponse(interaction.token, {
      content: '❌ An internal error occurred while fetching the queue.',
    });
  }

  return new NextResponse(null, { status: 204 });
}

export async function handlePrefixFeatureQueueList(message: Message) {
  try {
    const content = await buildFeatureQueueListContent();
    await message.reply({ content });
  } catch (error) {
    console.error('[Prefix .fq list Error]', error);
    await message.reply({
      content: '❌ An internal error occurred while fetching the queue.',
    });
  }
}

// Combined prefix router for `.fq` / `.featurequeue`
export async function handlePrefixFeatureQueue(message: Message, args: string[]) {
  const sub = args[0]?.toLowerCase();

  if (!sub || sub === 'list' || sub === 'ls') {
    return handlePrefixFeatureQueueList(message);
  }

  if (sub === 'add') {
    return handlePrefixFeatureQueueAdd(message, args.slice(1));
  }

  await message.reply({
    content: '❌ Usage: `.fq list` or `.fq add <album-slug>`',
  });
}

// ---------------------------------------------------------------------------
// 4. Feature Points (/feature-points & .fp / .featurepoints)
// ---------------------------------------------------------------------------

export async function handleFeaturePoints(
  interaction: APIChatInputApplicationCommandInteraction,
  _waitUntil?: WaitUntilFn
) {
  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
      headers: { 'Content-Type': 'application/json' },
    }
  );

  if (!APP_ID) return new NextResponse(null, { status: 204 });

  try {
    const userId =
      interaction.member?.user?.id ??
      (interaction as unknown as { user?: { id: string } }).user?.id ??
      'unknown';

    const content = await buildFeaturePointsContent(userId, true);
    await editInteractionResponse(interaction.token, { content });
  } catch (error) {
    console.error('[FEATURED] handleFeaturePoints error:', error);
    await editInteractionResponse(interaction.token, {
      content: '❌ An internal error occurred.',
    });
  }

  return new NextResponse(null, { status: 204 });
}

export async function handlePrefixFeaturePoints(message: Message) {
  try {
    const mentionedUser = message.mentions.users.first();
    const targetUserId = mentionedUser?.id ?? message.author.id;
    const isSelf = targetUserId === message.author.id;

    const content = await buildFeaturePointsContent(targetUserId, isSelf);
    await message.reply({ content });
  } catch (error) {
    console.error('[Prefix .fp Error]', error);
    await message.reply({ content: '❌ An internal error occurred.' });
  }
}

// ---------------------------------------------------------------------------
// 5. Admin: Feature Tick (/feature-tick & .featuretick)
// ---------------------------------------------------------------------------

export async function handleFeatureTick(
  interaction: APIChatInputApplicationCommandInteraction,
  _waitUntil?: WaitUntilFn
) {
  await fetch(
    `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: 'POST',
      body: JSON.stringify({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
      headers: { 'Content-Type': 'application/json' },
    }
  );

  if (!APP_ID) return new NextResponse(null, { status: 204 });

  try {
    const content = await runFeatureTick();
    await editInteractionResponse(interaction.token, { content });
  } catch (error) {
    console.error('[FEATURED] handleFeatureTick error:', error);
    await editInteractionResponse(interaction.token, {
      content: '❌ An internal error occurred during the tick.',
    });
  }

  return new NextResponse(null, { status: 204 });
}

export async function handlePrefixFeatureTick(message: Message) {
  if (!message.member?.permissions.has(PermissionFlagsBits.Administrator)) {
    await message.reply({
      content: '❌ You need Administrator permissions to run this command.',
    });
    return;
  }

  try {
    const content = await runFeatureTick();
    await message.reply({ content });
  } catch (error) {
    console.error('[Prefix .featuretick Error]', error);
    await message.reply({
      content: '❌ An internal error occurred during the tick.',
    });
  }
}