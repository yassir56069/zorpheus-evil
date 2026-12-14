// app/commands/profile.ts
import { NextResponse } from 'next/server';
import {
  APIChatInputApplicationCommandInteraction,
  APIMessageComponentButtonInteraction,
  APIApplicationCommandInteractionDataUserOption,
  APIEmbed,
  APIActionRowComponent,
  APIButtonComponent,
  InteractionResponseType,
  ComponentType,
  ButtonStyle,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';
import {
  getUserRatingDistribution,
  getUserRecentRatings,
} from '@/utils/database/ratings-service';
import { getUserDisplayName } from '@/utils/database/user-service';

type ProfileTab = 'overview' | 'recent';

interface ProfilePayload {
  embeds: APIEmbed[];
  components: APIActionRowComponent<APIButtonComponent>[];
}

// --- Helper UI Functions ---

function generateRatingChart(distribution: Array<{ score: number; count: number }>) {
  const counts = new Map(distribution.map((d) => [d.score, d.count]));
  const maxCount = Math.max(...distribution.map((d) => d.count), 1);
  const MAX_BAR_LENGTH = 15;

  let chartText = '```text\n';
  for (let score = 10; score >= 1; score--) {
    const count = counts.get(score) || 0;

    const barLength = Math.round((count / maxCount) * MAX_BAR_LENGTH);
    const bar = count > 0 ? '█'.repeat(barLength) || '▏' : '';

    const fullStars = Math.floor(score / 2);
    const halfStar = score % 2 !== 0;
    const stars =
      '★'.repeat(fullStars) +
      (halfStar ? '½' : '') +
      '☆'.repeat(5 - fullStars - (halfStar ? 1 : 0));

    const paddedCount = count.toString().padStart(4, ' ');
    const paddedBar = bar.padEnd(MAX_BAR_LENGTH, ' ');

    chartText += `${paddedCount} ${paddedBar} ${stars}\n`;
  }
  chartText += '```';
  return chartText;
}

async function buildProfilePayload(
  userId: string,
  activeTab: ProfileTab
): Promise<ProfilePayload> {
  const dbDisplayName = await getUserDisplayName(userId);

  const embed: APIEmbed = {
    title: '',
    description: '',
    color: 0x2b2d31,
    ...(dbDisplayName ? { author: { name: `${dbDisplayName}'s Profile` } } : {}),
  };

  if (activeTab === 'overview') {
    const dist = await getUserRatingDistribution(userId);
    const totalRatings = dist.reduce((acc, curr) => acc + curr.count, 0);

    const avgCalculation =
      totalRatings > 0
        ? (
            dist.reduce((acc, curr) => acc + curr.score * curr.count, 0) /
            totalRatings /
            2
          ).toFixed(2)
        : '0.00';

    embed.title = '📊 Rating Overview';
    embed.description =
      `**Total Ratings:** ${totalRatings}\n**Average Rating:** ${avgCalculation} ★\n\n` +
      (totalRatings > 0 ? generateRatingChart(dist) : '*User has no ratings yet.*');
  } else {
    const recent = await getUserRecentRatings(userId, 10);

    embed.title = '🕒 Recent Ratings';
    embed.description =
      recent.length > 0
        ? recent
            .map((r) => `**${r.score / 2}** ★ \`${r.artistName} - ${r.albumName}\``)
            .join('\n')
        : '*User has no recent ratings.*';
  }

  const components: APIActionRowComponent<APIButtonComponent>[] = [
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: activeTab === 'overview' ? ButtonStyle.Primary : ButtonStyle.Secondary,
          label: 'Overview',
          custom_id: `profile_overview_${userId}`,
          disabled: activeTab === 'overview',
        },
        {
          type: ComponentType.Button,
          style: activeTab === 'recent' ? ButtonStyle.Primary : ButtonStyle.Secondary,
          label: 'Recent Ratings',
          custom_id: `profile_recent_${userId}`,
          disabled: activeTab === 'recent',
        },
      ],
    },
  ];

  return { embeds: [embed], components };
}

function parsePrefixProfileArgs(
  message: Message,
  args: string[]
): { targetUserId?: string; tab: ProfileTab; error?: string } {
  let targetUserId: string | undefined;
  let tab: ProfileTab = 'overview';

  for (const token of args) {
    const lower = token.toLowerCase();
    if (lower === 'recent' || lower === 'r') {
      tab = 'recent';
      continue;
    }
    if (lower === 'overview' || lower === 'o') {
      tab = 'overview';
      continue;
    }

    const mentionMatch = token.match(/^<@!?(\d{17,20})>$/);
    const rawIdMatch = !mentionMatch ? token.match(/^(\d{17,20})$/) : null;
    const matchedId = mentionMatch?.[1] || rawIdMatch?.[1];

    if (matchedId) {
      targetUserId = matchedId;
    } else {
      return {
        tab,
        error: '❌ Please mention a user or provide a user ID. Usage: `.profile [@user] [overview|recent]`',
      };
    }
  }

  return {
    targetUserId: targetUserId ?? message.author.id,
    tab,
  };
}

// --- Slash & Component Handlers ---

export async function handleProfile(interaction: APIChatInputApplicationCommandInteraction) {
  const options = interaction.data.options ?? [];
  const userOption = options.find((opt) => opt.name === 'user') as
    | APIApplicationCommandInteractionDataUserOption
    | undefined;

  const targetUserId =
    userOption?.value || interaction.member?.user.id || interaction.user?.id;

  if (!targetUserId) {
    return NextResponse.json({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: 'Error: Could not determine the user.', flags: 64 },
    });
  }

  const payload = await buildProfilePayload(targetUserId, 'overview');

  return NextResponse.json({
    type: InteractionResponseType.ChannelMessageWithSource,
    data: {
      content: `Profile for <@${targetUserId}>`,
      embeds: payload.embeds,
      components: payload.components,
      allowed_mentions: { parse: [] },
    },
  });
}

export async function handleProfileButtonInteraction(
  interaction: APIMessageComponentButtonInteraction
) {
  const customId = interaction.data.custom_id;

  // customId format: "profile_{tab}_{userId}"
  const parts = customId.split('_');
  const tab: ProfileTab = parts[1] === 'recent' ? 'recent' : 'overview';
  const targetUserId = parts[2];

  if (!targetUserId) {
    return new NextResponse('Invalid profile button payload', { status: 400 });
  }

  const payload = await buildProfilePayload(targetUserId, tab);

  return NextResponse.json({
    type: InteractionResponseType.UpdateMessage,
    data: {
      embeds: payload.embeds,
      components: payload.components,
    },
  });
}

// --- Prefix Handler ---

export async function handlePrefixProfile(message: Message, args: string[]) {
  try {
    const { targetUserId, tab, error } = parsePrefixProfileArgs(message, args);

    if (error || !targetUserId) {
      await message.reply({ content: error || '❌ Could not determine the user.' });
      return;
    }

    const payload = await buildProfilePayload(targetUserId, tab);

    await message.reply({
      content: `Profile for <@${targetUserId}>`,
      embeds: payload.embeds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      components: payload.components as any,
      allowedMentions: { parse: [], repliedUser: false },
    });
  } catch (err) {
    console.error('[Prefix .profile Error]', err);
    await message.reply({ content: '❌ Error loading profile.' });
  }
}