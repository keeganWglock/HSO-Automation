import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
} from 'discord.js';
import fs from 'node:fs';
import path from 'node:path';
import { DATABASE_DIR } from '../utils/paths.js';
import { getGuildConfig } from '../utils/config.js';
import { refreshShiftPanel } from './shiftpanel.js';

// Every start / break / end event is logged here as an embed that @-mentions the user.
const SHIFT_LOG_CHANNEL_ID = '1558763887862747196';
// Timezone used for the "Recent Shifts" / "Online Since" times.
const TIMEZONE = 'America/New_York';

const SHIFT_BUTTON_ACTIONS = new Set([
  'startshift',
  'endshift',
  'startbreak',
  'endbreak',
  'confirmwipe',
  'cancelwipe',
]);

const handledShiftInteractions = new Set();

export function isShiftButton(customId) {
  return SHIFT_BUTTON_ACTIONS.has(customId.split('_')[0]);
}

async function refreshMemberRoleCache(guild, userId) {
  if (!guild || !userId) return null;
  try {
    return await guild.members.fetch(userId);
  } catch (error) {
    return null;
  }
}

function hasRequiredRoleOrPermission(member, requiredRoleId) {
  if (!member) return false;
  if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  if (member.permissions?.has(PermissionFlagsBits.ManageGuild)) return true;
  if (!requiredRoleId) return false;
  return member.roles?.cache?.has(requiredRoleId) ?? false;
}

// ---------------------------------------------------------------------------
// Database (one JSON file per guild in /database)
// ---------------------------------------------------------------------------
function dbPath(guildId) {
  return path.join(DATABASE_DIR, `${guildId}.json`);
}

function readDatabase(guildId) {
  fs.mkdirSync(DATABASE_DIR, { recursive: true });
  const filePath = dbPath(guildId);
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, '{}');
    return {};
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch (error) {
    // Keep a copy of the unreadable file so no data is silently lost.
    const backup = `${filePath}.corrupt-${Date.now()}`;
    console.error(`[DB ERROR] Database for guild ${guildId} is unreadable, backed up to ${backup}:`, error);
    try {
      fs.renameSync(filePath, backup);
    } catch (renameError) {
      console.error('[DB ERROR] Backup failed:', renameError);
    }
    return {};
  }
}

function writeDatabase(guildId, data) {
  fs.mkdirSync(DATABASE_DIR, { recursive: true });
  const filePath = dbPath(guildId);
  const tempPath = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2));
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    console.error(`[DB ERROR] Error writing database for guild ${guildId}:`, error);
  }
}

function defaultProfile() {
  return {
    totalShiftTime: 0,
    totalBreakTime: 0,
    currentStatus: 'OFFLINE',
    lastShiftEnded: null,
    currentShiftStart: null,
    currentBreakStart: null,
    sessionStart: null,
    sessionSeconds: 0,
    recentShifts: [],
  };
}

// Returns the user's profile (creating / upgrading it inside `db` if needed).
function getProfile(db, userId) {
  const profile = { ...defaultProfile(), ...(db[userId] ?? {}) };
  if (!Array.isArray(profile.recentShifts)) profile.recentShifts = [];
  // Upgrade profiles saved by the old version of the bot.
  if (profile.currentStatus !== 'OFFLINE' && !profile.sessionStart) {
    profile.sessionStart = profile.currentShiftStart ?? profile.currentBreakStart ?? Date.now();
  }
  db[userId] = profile;
  return profile;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------
function formatDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0 seconds';
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);

  const parts = [];
  if (hours > 0) parts.push(`${hours} hour${hours > 1 ? 's' : ''}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes > 1 ? 's' : ''}`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} second${seconds > 1 ? 's' : ''}`);
  return parts.join(' ');
}

function formatTime(timestamp) {
  if (!timestamp) return 'N/A';
  return new Date(timestamp).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: TIMEZONE,
  });
}

const secondsBetween = (from, to) => Math.max(0, Math.floor((to - from) / 1000));

// ---------------------------------------------------------------------------
// Shift state machine
// ---------------------------------------------------------------------------
// Applies a button action to a profile. Returns null if the action doesn't fit the
// current status (e.g. a stale dashboard), otherwise what the caller should do next.
function applyAction(profile, action, now) {
  const status = profile.currentStatus;

  if (action === 'startshift' && status === 'OFFLINE') {
    profile.currentStatus = 'ONLINE';
    profile.currentShiftStart = now;
    profile.currentBreakStart = null;
    profile.sessionStart = now;
    profile.sessionSeconds = 0;
    return { role: 'add', log: { title: 'Shift Started', color: 0x2ecc71, details: [] } };
  }

  if (action === 'startbreak' && status === 'ONLINE') {
    const worked = secondsBetween(profile.currentShiftStart ?? now, now);
    profile.totalShiftTime += worked;
    profile.sessionSeconds += worked;
    profile.currentStatus = 'BREAK';
    profile.currentBreakStart = now;
    profile.currentShiftStart = null;
    return {
      role: 'remove',
      log: {
        title: 'Break Started',
        color: 0xe67e22,
        details: [{ name: 'Shift Time So Far', value: `\`${formatDuration(profile.sessionSeconds)}\`` }],
      },
    };
  }

  if (action === 'endbreak' && status === 'BREAK') {
    const onBreak = secondsBetween(profile.currentBreakStart ?? now, now);
    profile.totalBreakTime += onBreak;
    profile.currentStatus = 'ONLINE';
    profile.currentShiftStart = now;
    profile.currentBreakStart = null;
    return {
      role: 'add',
      log: {
        title: 'Break Ended',
        color: 0x3498db,
        details: [{ name: 'Break Length', value: `\`${formatDuration(onBreak)}\`` }],
      },
    };
  }

  if (action === 'endshift' && (status === 'ONLINE' || status === 'BREAK')) {
    if (status === 'ONLINE') {
      const worked = secondsBetween(profile.currentShiftStart ?? now, now);
      profile.totalShiftTime += worked;
      profile.sessionSeconds += worked;
    } else {
      profile.totalBreakTime += secondsBetween(profile.currentBreakStart ?? now, now);
    }

    const sessionSeconds = profile.sessionSeconds;
    profile.recentShifts.unshift(`${formatTime(profile.sessionStart)} - ${formatDuration(sessionSeconds)}`);
    profile.recentShifts = profile.recentShifts.slice(0, 5);

    profile.currentStatus = 'OFFLINE';
    profile.lastShiftEnded = now;
    profile.currentShiftStart = null;
    profile.currentBreakStart = null;
    profile.sessionStart = null;
    profile.sessionSeconds = 0;
    return {
      role: 'remove',
      log: {
        title: 'Shift Ended',
        color: 0xe74c3c,
        details: [{ name: 'Total Shift Length', value: `\`${formatDuration(sessionSeconds)}\`` }],
      },
    };
  }

  return null;
}

async function sendShiftLog(interaction, log) {
  try {
    const channel = await interaction.client.channels.fetch(SHIFT_LOG_CHANNEL_ID);
    if (!channel || !channel.isTextBased() || typeof channel.send !== 'function') return;
    // Don't write one server's shifts into another server's log channel.
    if (channel.guildId && channel.guildId !== interaction.guildId) return;

    const userId = interaction.user.id;
    const detailLines = log.details.map((detail) => `**${detail.name}:** ${detail.value}`).join('\n');
    const container = new ContainerBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${log.title}`))
      .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `**User:** <@${userId}>\n**Username:** ${interaction.user.username}\n**Time:** <t:${Math.floor(Date.now() / 1000)}:F>${detailLines ? `\n${detailLines}` : ''}\n**User ID:** ${userId}`,
      ));

    await channel.send({ components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
  } catch (error) {
    console.error('[SHIFT LOG] Failed to send shift log:', error);
  }
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
function compileDashboard(profile, userId) {
  const isOnline = profile.currentStatus === 'ONLINE';
  const isBreak = profile.currentStatus === 'BREAK';
  const titleText = isBreak ? 'Shift Manage - On Break' : isOnline ? 'Shift Manage - Online' : 'Shift Manage - Offline';

  let liveShiftSeconds = profile.totalShiftTime;
  let liveBreakSeconds = profile.totalBreakTime;
  if (isOnline && profile.currentShiftStart) {
    liveShiftSeconds += secondsBetween(profile.currentShiftStart, Date.now());
  } else if (isBreak && profile.currentBreakStart) {
    liveBreakSeconds += secondsBetween(profile.currentBreakStart, Date.now());
  }

  const lines = [
    `**Status:** ${profile.currentStatus}`,
    `**Total Shift Time:** \`${formatDuration(liveShiftSeconds)}\``,
    `**Total Break Time:** \`${formatDuration(liveBreakSeconds)}\``,
  ];

  if (profile.currentStatus === 'OFFLINE' && profile.lastShiftEnded) {
    const ago = Math.floor((Date.now() - profile.lastShiftEnded) / 1000);
    lines.push(`**Last Shift:** Ended ${formatDuration(ago)} ago`);
  } else if (isOnline && profile.currentShiftStart) {
    lines.push(`**Online Since:** ${formatTime(profile.currentShiftStart)}`);
  } else if (isBreak && profile.currentBreakStart) {
    lines.push(`**On Break Since:** ${formatTime(profile.currentBreakStart)}`);
  }

  if (profile.recentShifts.length > 0) {
    lines.push(`**Recent Shifts:**\n${profile.recentShifts.map((entry) => `\`${entry}\``).join('\n')}`);
  } else {
    lines.push('**Recent Shifts:** None');
  }

  const row = new ActionRowBuilder();
  if (profile.currentStatus === 'OFFLINE') {
    row.addComponents(new ButtonBuilder().setCustomId(`startshift_${userId}`).setLabel('Start Shift').setStyle(ButtonStyle.Secondary));
  } else if (isOnline) {
    row.addComponents(
      new ButtonBuilder().setCustomId(`endshift_${userId}`).setLabel('End Shift').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`startbreak_${userId}`).setLabel('Start Break').setStyle(ButtonStyle.Secondary),
    );
  } else {
    row.addComponents(
      new ButtonBuilder().setCustomId(`endshift_${userId}`).setLabel('End Shift').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`endbreak_${userId}`).setLabel('End Break').setStyle(ButtonStyle.Secondary),
    );
  }

  const container = new ContainerBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${titleText}`))
    .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
    .addActionRowComponents(row);

  return { components: [container], flags: MessageFlags.IsComponentsV2 };
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------
export async function handleButton(interaction) {
  const [action, userId] = interaction.customId.split('_');
  const ephemeral = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

  if (!interaction.inGuild()) return;
  const config = getGuildConfig(interaction.guildId);
  if (!config) return ephemeral('This server is not set up in the configuration file.');

  await refreshMemberRoleCache(interaction.guild, interaction.user.id);

  if (interaction.user.id !== userId) {
    return ephemeral("You cannot control somebody else's shift.");
  }

  // --- Roster wipe confirmation ---
  if (action === 'confirmwipe' || action === 'cancelwipe') {
    if (!hasRequiredRoleOrPermission(interaction.member, config.requiredAdminRoleID)) {
      return ephemeral('You lack permissions to confirm this administrative wipe operation.');
    }
    if (action === 'cancelwipe') {
      return interaction.update({ content: '**Administrative roster wipe aborted safely.**', embeds: [], components: [] });
    }
    writeDatabase(interaction.guildId, {});
    return interaction.update({
      content: '**Roster wipe completely executed. All database entries cleared.**',
      embeds: [],
      components: [],
    });
  }

  // --- Shift buttons ---
  if (!hasRequiredRoleOrPermission(interaction.member, config.requiredManageRoleID)) {
    return ephemeral('You no longer retain the required role to manipulate shifts.');
  }

  try {
    const db = readDatabase(interaction.guildId);
    const profile = getProfile(db, userId);
    const result = applyAction(profile, action, Date.now());

    if (result) writeDatabase(interaction.guildId, db);

    const dashboard = compileDashboard(profile, userId);
    await interaction.update(dashboard);

    if (!result) return;

    if (config.onDutyRoleID) {
      try {
        if (result.role === 'add') await interaction.member.roles.add(config.onDutyRoleID);
        else await interaction.member.roles.remove(config.onDutyRoleID);
      } catch (error) {
        console.warn(`[SHIFT] Could not update the on-duty role for ${userId}: ${error.message}`);
      }
    }

    await refreshShiftPanel(interaction.client, interaction.guildId);
    await sendShiftLog(interaction, result.log);
  } catch (error) {
    if (error?.code === 40060) return;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Slash command
// ---------------------------------------------------------------------------
// Legacy slash command implementation intentionally has no default export.
export default {
  data: new SlashCommandBuilder()
    .setName('shift')
    .setDescription('Shift tracking system')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) => sub.setName('manage').setDescription('Open your shift dashboard'))
    .addSubcommand((sub) => sub.setName('active').setDescription('View active personnel'))
    .addSubcommand((sub) => sub.setName('leaderboard').setDescription('View the shift leaderboard'))
    .addSubcommand((sub) => sub
      .setName('admin')
      .setDescription('Manage shift records')
      .addStringOption((opt) => opt.setName('action').setDescription('Administrative action').setRequired(true).addChoices(
        { name: 'wipe', value: 'wipe' },
        { name: 'manage', value: 'manage' },
      ))
      .addStringOption((opt) => opt.setName('type').setDescription('Time modification type').setRequired(false).addChoices(
        { name: 'add time', value: 'add' },
        { name: 'remove time', value: 'remove' },
      ))
      .addUserOption((opt) => opt.setName('target').setDescription('Member to modify').setRequired(false))
      .addIntegerOption((opt) => opt.setName('hours').setDescription('Hours').setRequired(false).setMinValue(0))
      .addIntegerOption((opt) => opt.setName('minutes').setDescription('Minutes').setRequired(false).setMinValue(0))),

  async execute(interaction) {
    const ephemeral = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!interaction.inGuild()) return ephemeral('This command can only be used in a server.');

    await refreshMemberRoleCache(interaction.guild, interaction.user.id);
    const config = getGuildConfig(interaction.guildId);
    if (!config) return ephemeral('This server is not configured.');

    const subcommand = interaction.options.getSubcommand();

    if (subcommand === 'manage') {
      if (!hasRequiredRoleOrPermission(interaction.member, config.requiredManageRoleID)) {
        return ephemeral('You do not have permission to manage shifts.');
      }
      const db = readDatabase(interaction.guildId);
      const profile = getProfile(db, interaction.user.id);
      writeDatabase(interaction.guildId, db);
      return interaction.reply(compileDashboard(profile, interaction.user.id));
    }

    if (subcommand === 'active') {
      const db = readDatabase(interaction.guildId);
      const now = Date.now();
      const lines = [];
      for (const userId of Object.keys(db)) {
        const profile = getProfile(db, userId);
        if (profile.currentStatus !== 'ONLINE' && profile.currentStatus !== 'BREAK') continue;
        let sessionSeconds = profile.sessionSeconds;
        if (profile.currentStatus === 'ONLINE' && profile.currentShiftStart) {
          sessionSeconds += secondsBetween(profile.currentShiftStart, now);
        }
        lines.push(`${profile.currentStatus === 'BREAK' ? '❌' : '✅'} <@${userId}> - ${formatDuration(sessionSeconds)}`);
      }
      const container = new ContainerBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('## Active Personnel'))
        .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small))
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.length ? lines.join('\n') : 'No personnel are currently active.'));
      return interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
    }

    if (subcommand === 'leaderboard') {
      await interaction.guild.members.fetch().catch(() => null);
      const role = await interaction.guild.roles.fetch(config.leaderboardRoleID).catch(() => null);
      const members = role ? [...role.members.values()] : [];
      const db = readDatabase(interaction.guildId);
      const rows = members.map((member) => {
        let requiredSeconds = 0;
        for (const [roleId, quotaSeconds] of Object.entries(config.quotas ?? {})) {
          if (member.roles.cache.has(roleId)) {
            requiredSeconds = quotaSeconds;
            break;
          }
        }
        return { id: member.id, totalSeconds: db[member.id]?.totalShiftTime ?? 0, requiredSeconds };
      }).sort((a, b) => b.totalSeconds - a.totalSeconds);

      const lines = rows.map((row, index) => {
        const marker = row.requiredSeconds ? (row.totalSeconds >= row.requiredSeconds ? '✅' : '❌') : '•';
        return `${index + 1}. ${marker} <@${row.id}> - ${formatDuration(row.totalSeconds)}`;
      });
      const container = new ContainerBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('## Shift Leaderboard'))
        .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small))
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.length ? lines.join('\n').slice(0, 4000) : 'No members are configured.'));
      return interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
    }

    if (subcommand === 'admin') {
      if (!hasRequiredRoleOrPermission(interaction.member, config.requiredAdminRoleID)) {
        return ephemeral('You do not have permission to use shift administration.');
      }

      const actionType = interaction.options.getString('action', true);
      if (actionType === 'wipe') {
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`confirmwipe_${interaction.user.id}`).setLabel('Confirm Wipe').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(`cancelwipe_${interaction.user.id}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
        );
        const container = new ContainerBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent('## Confirm Shift Roster Wipe'))
          .addTextDisplayComponents(new TextDisplayBuilder().setContent('This will clear every member shift record.'))
          .addActionRowComponents(row);
        return interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
      }

      const type = interaction.options.getString('type');
      const target = interaction.options.getUser('target');
      const seconds = ((interaction.options.getInteger('hours') ?? 0) * 3600) + ((interaction.options.getInteger('minutes') ?? 0) * 60);
      if (!type || !target) return ephemeral('Choose both a modification type and target member.');
      if (seconds <= 0) return ephemeral('Enter a time greater than zero.');

      const db = readDatabase(interaction.guildId);
      const profile = getProfile(db, target.id);
      profile.totalShiftTime = type === 'add' ? profile.totalShiftTime + seconds : Math.max(0, profile.totalShiftTime - seconds);
      writeDatabase(interaction.guildId, db);
      await refreshShiftPanel(interaction.client, interaction.guildId);
      return ephemeral(`${type === 'add' ? 'Added' : 'Removed'} ${formatDuration(seconds)} ${type === 'add' ? 'to' : 'from'} <@${target.id}>.`);
    }
  },
};
