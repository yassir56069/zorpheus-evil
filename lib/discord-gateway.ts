// lib/discord-gateway.ts
import { Client, GatewayIntentBits, Events, Status, Options } from 'discord.js';
import { handlePrefixPing } from '@/app/commands/ping';
import { handlePrefixFm } from '@/app/commands/fm';
import { initLocalDb } from '@/utils/db';
import { handlePrefixCover } from '@/app/commands/cover';
import { handlePrefixChart, handlePrefixServerChart } from '@/app/commands/chart';
import { handlePrefixTopChart, handlePrefixUnratedTopChart } from '@/app/commands/top-chart';
import { handlePrefixAlbum, handlePrefixAlbumSearch } from '@/app/commands/album';
import { handlePrefixArtistSearch } from '@/app/commands/artists';
import { handlePrefixRate } from '@/app/commands/rate';
import { handlePrefixImport } from '@/app/commands/import';
import { handlePrefixRegister } from '@/app/commands/register';
import { handlePrefixJoin } from '@/app/commands/join';
import {
  handlePrefixFeaturedAlbum,
  handlePrefixFeatureQueue,
  handlePrefixFeaturePoints,
  handlePrefixFeatureTick,
} from '@/app/commands/featured';
import {
  handlePrefixListUnrated,
  handlePrefixTopAlbums,
  handlePrefixDonorAlbums,
} from '@/app/commands/top-albums';
import { handlePrefixProfile } from '@/app/commands/profile';
import { handlePrefixUserRatingsSearch } from '@/app/commands/user-ratings';
import { handlePrefixFeaturedChart } from '@/app/commands/featured-chart';
import { handlePrefixRc } from '@/app/commands/rc';
import { handlePrefixHelp } from '@/app/commands/help';
import { handlePrefixCountdown } from '@/app/commands/countdown';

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
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 0,
      ReactionManager: 0,
      ThreadManager: 0,
      GuildEmojiManager: 0,
      GuildStickerManager: 0,
      StageInstanceManager: 0,
      VoiceStateManager: 0,
      GuildBanManager: 0,
      GuildScheduledEventManager: 0,
      AutoModerationRuleManager: 0,
      PresenceManager: 0,
      GuildMemberManager: {
        maxSize: 100,
        keepOverLimit: (member) => member.id === member.client.user?.id,
      },
      UserManager: {
        maxSize: 100,
        keepOverLimit: (user) => user.id === user.client.user?.id,
      },
    }),
    sweepers: {
      ...Options.DefaultSweeperSettings,
      users: {
        interval: 900, // every 15m
        filter: () => (user) => user.id !== user.client.user?.id,
      },
      guildMembers: {
        interval: 900,
        filter: () => (member) => member.id !== member.client.user?.id,
      },
    },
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
      case 'help':
      case 'h':
        try {
          await handlePrefixHelp(message, args);
        } catch (err) {
          console.error('[Prefix .help Error]', err);
        }
        break;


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

      case 'rc':
        try {
          await handlePrefixRc(message, args);
        } catch (err) {
          console.error('[Prefix .rc Error]', err);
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

      case 'album':
      case 'al':
        try {
          await handlePrefixAlbum(message, args);
        } catch (err) {
          console.error('[Prefix .album Error]', err);
        }
        break;

      case 'albumsearch':
      case 'as':
        try {
          await handlePrefixAlbumSearch(message, args);
        } catch (err) {
          console.error('[Prefix .albumsearch Error]', err);
        }
        break;

      case 'artist':
      case 'artistsearch':
      case 'ar':
        try {
          await handlePrefixArtistSearch(message, args);
        } catch (err) {
          console.error('[Prefix .artist Error]', err);
        }
        break;

      case 'rate':
      case 'r':
        try {
          await handlePrefixRate(message, args);
        } catch (err) {
          console.error('[Prefix .rate Error]', err);
        }
        break;

      case 'import':
      case 'imp':
        try {
          await handlePrefixImport(message, args);
        } catch (err) {
          console.error('[Prefix .import Error]', err);
        }
        break;

      case 'join':
      case 'j':
        try {
          await handlePrefixJoin(message, args);
        } catch (err) {
          console.error('[Prefix .join Error]', err);
        }
        break;

      case 'register':
      case 'reg':
        try {
          await handlePrefixRegister(message, args);
        } catch (err) {
          console.error('[Prefix .register Error]', err);
        }
        break;

      //#region Featured

      case 'featured':
      case 'featuredalbum':
      case 'fa':
        try {
          await handlePrefixFeaturedAlbum(message);
        } catch (err) {
          console.error('[Prefix .featured Error]', err);
        }
        break;

      case 'featurequeue':
      case 'fq':
        try {
          await handlePrefixFeatureQueue(message, args);
        } catch (err) {
          console.error('[Prefix .featurequeue Error]', err);
        }
        break;

      case 'featurepoints':
      case 'fp':
        try {
          await handlePrefixFeaturePoints(message);
        } catch (err) {
          console.error('[Prefix .featurepoints Error]', err);
        }
        break;

      case 'featuretick':
      case 'ft':
        try {
          await handlePrefixFeatureTick(message);
        } catch (err) {
          console.error('[Prefix .featuretick Error]', err);
        }
        break;

      case 'featuredchart':
      case 'fchart':
      case 'fch':
        try {
          await handlePrefixFeaturedChart(message, args);
        } catch (err) {
          console.error('[Prefix .featuredchart Error]', err);
        }
        break;

      //#endregion

      //#region Profile
      case 'profile':
      case 'prof':
      case 'p':
        try {
          await handlePrefixProfile(message, args);
        } catch (err) {
          console.error('[Prefix .profile Error]', err);
        }
        break;
      //#endregion

      //#region Lists
      case 'listunrated':
      case 'unrated':
      case 'lu':
        try {
          await handlePrefixListUnrated(message, args);
        } catch (err) {
          console.error('[Prefix .unrated Error]', err);
        }
        break;

      case 'topalbums':
      case 'top':
      case 'ta':
        try {
          await handlePrefixTopAlbums(message, args);
        } catch (err) {
          console.error('[Prefix .topalbums Error]', err);
        }
        break;

      case 'donoralbums':
      case 'donors':
      case 'da':
        try {
          await handlePrefixDonorAlbums(message, args);
        } catch (err) {
          console.error('[Prefix .donors Error]', err);
        }
        break;

      case 'userratings':
      case 'ur':
        try {
          await handlePrefixUserRatingsSearch(message, args);
        } catch (err) {
          console.error('[Prefix .ur Error]', err);
        }
        break;

      //#endregion

      case 'countdown':
      case 'cd':
        try {
          await handlePrefixCountdown(message);
        } catch (err) {
          console.error('[Prefix .countdown Error]', err);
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