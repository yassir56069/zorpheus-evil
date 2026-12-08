// lib/discord-gateway.ts
import { Client, GatewayIntentBits, Events, Status } from 'discord.js';
import { handlePrefixPing } from '@/app/commands/ping';
import { handlePrefixFm } from '@/app/commands/fm';
import { initLocalDb } from '@/utils/db';
import { handlePrefixCover } from '@/app/commands/cover';
import { handlePrefixChart, handlePrefixServerChart } from '@/app/commands/chart';
import { handlePrefixTopChart, handlePrefixUnratedTopChart } from '@/app/commands/top-chart';

const PREFIX = '.';

const globalForDiscord = globalThis as unknown as {
  discordClient?: Client;
  gatewayWatchdogStarted?: boolean;
};

function ensureGatewayWatchdog() {
  if (globalForDiscord.gatewayWatchdogStarted) return;
  globalForDiscord.gatewayWatchdogStarted = true;

  setInterval(async () => {
    const client = globalForDiscord.discordClient;
    if (!client || client.ws.status === Status.Disconnected) {
      console.warn('[Discord Gateway] Client missing or disconnected, attempting re-login...');
      globalForDiscord.discordClient = undefined;
      if (client) {
        await client.destroy().catch(() => {});
      }
      startDiscordGateway().catch((err) =>
        console.error('[Discord Gateway] Re-login failed:', err)
      );
    }
  }, 60_000).unref();
}

export async function startDiscordGateway() {
  if (globalForDiscord.discordClient) return;

  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) {
    console.warn('[Discord Gateway] DISCORD_BOT_TOKEN not set, skipping login.');
    return;
  }

  await initLocalDb();
  ensureGatewayWatchdog();

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    allowedMentions: { repliedUser: false },
  });

  client.on(Events.Error, (err) => {
    console.error('[Discord Gateway Error]', err);
  });

  client.on(Events.ShardError, (err, shardId) => {
    console.error(`[Discord Shard ${shardId} Error]`, err);
  });

  client.on(Events.ShardDisconnect, (event, shardId) => {
    console.warn(
      `[Discord Shard ${shardId} Disconnected] code=${event.code} reason=${event.reason}`
    );
  });

  client.on(Events.ShardReconnecting, (shardId) => {
    console.log(`[Discord Shard ${shardId} Reconnecting...]`);
  });

  client.on(Events.ShardResume, (shardId, replayed) => {
    console.log(`[Discord Shard ${shardId} Resumed] replayed=${replayed}`);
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
        try {
          await handlePrefixChart(message, args);
        } catch (err) {
          console.error('[Prefix .chart Error]', err);
        }
        break;

      case 'serverchart':
      case 'sc':
      case 'sh':
        try {
          await handlePrefixServerChart(message, args);
        } catch (err) {
          console.error('[Prefix .serverchart Error]', err);
        }
        break;

      case 'topchart':
      case 'tc':
        try {
          await handlePrefixTopChart(message, args);
        } catch (err) {
          console.error('[Prefix .topchart Error]', err);
        }
        break;

      case 'topunrated':
      case 'tu':
        try {
          await handlePrefixUnratedTopChart(message, args);
        } catch (err) {
          console.error('[Prefix .topunrated Error]', err);
        }
        break;
    }
  });

  globalForDiscord.discordClient = client;

  try {
    await client.login(token);
  } catch (err) {
    globalForDiscord.discordClient = undefined;
    throw err;
  }
}