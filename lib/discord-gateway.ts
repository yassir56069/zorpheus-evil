// lib/discord-gateway.ts
import { Client, GatewayIntentBits } from 'discord.js';
import { handlePrefixPing } from '@/app/commands/ping';
import { handlePrefixFm } from '@/app/commands/fm';
import { initLocalDb } from '@/utils/db';
import { handlePrefixCover } from '@/app/commands/cover';
import { handlePrefixChart, handlePrefixServerChart } from '@/app/commands/chart';
import { handlePrefixTopChart, handlePrefixUnratedTopChart } from '@/app/commands/top-chart';

const PREFIX = '.';

const globalForDiscord = globalThis as unknown as {
  discordClient?: Client;
};

export async function startDiscordGateway() {
  if (globalForDiscord.discordClient) return;

  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) {
    console.warn('[Discord Gateway] DISCORD_BOT_TOKEN not set, skipping login.');
    return;
  }

  await initLocalDb();

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    allowedMentions: { repliedUser: false },
  });

  client.once('clientReady', () => {
    console.log(`[Discord Gateway] Logged in as ${client.user?.tag}`);
  });

  client.on('messageCreate', async (message) => {
    if (message.author.bot) return;
    if (!message.content.startsWith(PREFIX)) return;

    const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
    const command = args.shift()?.toLowerCase();

    switch (command) {
      case 'ping':
        try {
          await handlePrefixPing(message);
        } catch (err) {
          console.error('[Prefix .ping Error]', err);
        }
        break;

      case 'fm':
        try {
          await handlePrefixFm(message, args);
        } catch (err) {
          console.error('[Prefix .fm Error]', err);
        }
        break;

      case 'cover':
      case 'co':
        try {
          await handlePrefixCover(message, args);
        } catch (err) {
          console.error('[Prefix .cover Error]', err);
        }
        break;

      case 'chart':
      case 'ch':
        try { await handlePrefixChart(message, args); }
        catch (err) { console.error('[Prefix .chart Error]', err); }
        break;

      case 'serverchart':
      case 'sc':
        try { await handlePrefixServerChart(message, args); }
        catch (err) { console.error('[Prefix .serverchart Error]', err); }
        break;

      case 'topchart':
      case 'tc':
        try { await handlePrefixTopChart(message, args); }
        catch (err) { console.error('[Prefix .topchart Error]', err); }
        break;

      case 'topunrated':
      case 'tu':
        try { await handlePrefixUnratedTopChart(message, args); }
        catch (err) { console.error('[Prefix .topunrated Error]', err); }
        break;

      }
  });

  globalForDiscord.discordClient = client;
  await client.login(token);
}