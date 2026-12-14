// utils/permissions.ts
import {
  PermissionFlagsBits,
  APIInteraction,
} from 'discord-api-types/v10';
import type { Message } from 'discord.js';

export interface CommandPermissionRule {
  guildOnly?: boolean;
  /** Discord permission bit(s) required (matches slash default_member_permissions) */
  requiredPermissions?: bigint[];
  /** Optional role IDs allowed to bypass/use the command */
  allowedRoleIds?: string[];
  /** Optional specific user IDs allowed */
  allowedUserIds?: string[];
}

// Configure these to match your slash command permissions
export const COMMAND_PERMISSIONS = {
  countdown: {
    guildOnly: true,
    requiredPermissions: [], // e.g. [PermissionFlagsBits.ManageMessages] if restricted
  } satisfies CommandPermissionRule,

  removeGenre: {
    guildOnly: true,
    // Adjust to match your /remove-genre slash permission (e.g., ManageGuild / Administrator / role IDs)
    requiredPermissions: [PermissionFlagsBits.ManageGuild],
    allowedRoleIds: [],
    allowedUserIds: [],
  } satisfies CommandPermissionRule,

  assignGenre: {
    guildOnly: true,
    // Adjust to match your /assign-genre slash permission
    requiredPermissions: [], // e.g. [PermissionFlagsBits.ManageGuild] if restricted
    allowedRoleIds: [],
    allowedUserIds: [],
  } satisfies CommandPermissionRule,
};

export function hasPrefixPermission(message: Message, rule: CommandPermissionRule): boolean {
  if (rule.guildOnly && !message.guild) return false;

  if (rule.allowedUserIds?.includes(message.author.id)) return true;

  if (
    rule.allowedRoleIds?.length &&
    message.member?.roles.cache.some((role) => rule.allowedRoleIds!.includes(role.id))
  ) {
    return true;
  }

  if (rule.requiredPermissions?.length) {
    if (!message.member) return false;
    return rule.requiredPermissions.every((perm) => message.member!.permissions.has(perm));
  }

  return true;
}

export function hasInteractionPermission(
  interaction: APIInteraction,
  rule: CommandPermissionRule
): boolean {
  const userId = interaction.member?.user.id || interaction.user?.id;
  if (rule.guildOnly && !interaction.guild_id) return false;

  if (userId && rule.allowedUserIds?.includes(userId)) return true;

  if (
    rule.allowedRoleIds?.length &&
    interaction.member?.roles.some((roleId) => rule.allowedRoleIds!.includes(roleId))
  ) {
    return true;
  }

  if (rule.requiredPermissions?.length) {
    if (!interaction.member?.permissions) return false;
    const memberPerms = BigInt(interaction.member.permissions);
    return rule.requiredPermissions.every((perm) => (memberPerms & perm) === perm);
  }

  return true;
}