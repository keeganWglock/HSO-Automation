import { ActivityType, Events } from 'discord.js';
import { registerGuildCommands } from '../utils/loader.js';
import { checkExpiredLoas } from '../commands/loa.js';

export default {
  name: Events.ClientReady,
  once: true,
  async execute(client) {
    console.log(`[READY] Logged in as ${client.user.tag}!`);

    const getPrimaryGuild = () => client.guilds.cache.first();

    const updatePresence = () => {
      const guild = getPrimaryGuild();
      const memberCount = guild?.memberCount?.toLocaleString('en-US') ?? '0';
      const statuses = [
        {
          name: "Hillsborough County Sheriff's Office",
          type: ActivityType.Streaming,
          url: 'https://www.twitch.tv/discord',
        },
        {
          name: 'Overseeing HCSO shifts',
          type: ActivityType.Playing,
        },
        {
          name: `Watching ${memberCount} members`,
          type: ActivityType.Watching,
        },
      ];

      if (!client._hcsoStatusIndex) client._hcsoStatusIndex = 0;
      const status = statuses[client._hcsoStatusIndex % statuses.length];
      client._hcsoStatusIndex += 1;

      client.user.setPresence({
        status: 'online',
        activities: [status],
      });
    };

    updatePresence();
    setInterval(updatePresence, 30_000);

    for (const guild of client.guilds.cache.values()) {
      await registerGuildCommands(client, guild);
      // Fill the member cache so the server logger can compare old/new member data.
      await guild.members.fetch().catch((error) => {
        console.warn(`[READY] Could not fetch members for ${guild.name}: ${error.message}`);
      });
    }

    const loaExpiryCheck = () => {
      for (const guild of client.guilds.cache.values()) checkExpiredLoas(guild).catch(() => {});
    };
    loaExpiryCheck();
    setInterval(loaExpiryCheck, 60 * 60 * 1000);
  },
};
