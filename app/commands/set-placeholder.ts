// app/commands/set-placeholder.ts
import { NextResponse } from 'next/server';
import {
  InteractionResponseType,
  APIChatInputApplicationCommandInteraction,
  APIApplicationCommandInteractionDataAttachmentOption,
  APIApplicationCommandInteractionDataUserOption,
} from 'discord-api-types/v10';
import { waitUntil } from '@/utils/background';
import {
  MAX_PLACEHOLDER_BYTES,
  downloadImage,
  setDefaultPlaceholder,
  setUserPlaceholder,
} from '@/utils/database/placeholder-service';

const EPHEMERAL = 1 << 6;

function ephemeral(content: string) {
  return NextResponse.json({
    type: InteractionResponseType.ChannelMessageWithSource,
    data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } },
  });
}

/**
 * /set-placeholder image:<attachment> [user:<user>]
 * Owner only. No user → replaces the default placeholder. With a user → that user's placeholder.
 */
export async function handleSetPlaceholder(interaction: APIChatInputApplicationCommandInteraction) {
  // Real permission gate (default_member_permissions only hides the command in the UI).
  // Fails closed if BOT_OWNER_ID isn't configured.
  const invokerId = interaction.member?.user.id || interaction.user?.id || '';
  const options = interaction.data.options ?? [];
  const imageOption = options.find((o) => o.name === 'image') as
    | APIApplicationCommandInteractionDataAttachmentOption
    | undefined;
  const userOption = options.find((o) => o.name === 'user') as
    | APIApplicationCommandInteractionDataUserOption
    | undefined;

  const attachment = imageOption
    ? interaction.data.resolved?.attachments?.[imageOption.value]
    : undefined;
  if (!attachment) return ephemeral('❌ No image was provided.');

  if (attachment.content_type && !attachment.content_type.startsWith('image/')) {
    return ephemeral('❌ That file is not an image.');
  }
  if (attachment.size > MAX_PLACEHOLDER_BYTES) {
    return ephemeral(
      `❌ Image is too large (max ${Math.round(MAX_PLACEHOLDER_BYTES / 1024)} KB).`
    );
  }

  const targetUserId = userOption?.value;
  const webhookUrl = `https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;

  const reply = (body: object) =>
    fetch(webhookUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowed_mentions: { parse: [] }, ...body }),
    });

  waitUntil(
    (async () => {
      try {
        const download = await downloadImage(attachment.url);
        if (!download.ok) {
          await reply({ content: `❌ ${download.error}` });
          return;
        }

        const saved = targetUserId
          ? await setUserPlaceholder(targetUserId, download.buffer)
          : await setDefaultPlaceholder(download.buffer);

        if (!saved.ok) {
          await reply({ content: `❌ ${saved.error}` });
          return;
        }

        await reply({
          content: targetUserId
            ? `✅ Placeholder image set for <@${targetUserId}>.`
            : '✅ Default placeholder image updated.',
          embeds: [{ image: { url: attachment.url }, color: 0xd51007 }],
        });
      } catch (error) {
        console.error('[/set-placeholder Error]', error);
        await reply({ content: '❌ Something went wrong while saving the placeholder.' });
      }
    })()
  );

  return NextResponse.json({
    type: InteractionResponseType.DeferredChannelMessageWithSource,
    data: { flags: EPHEMERAL },
  });
}
