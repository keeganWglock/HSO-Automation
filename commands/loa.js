import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import fs from 'node:fs';
import path from 'node:path';
import { DATABASE_DIR } from '../utils/paths.js';
import { getGuildConfig } from '../utils/config.js';
import { loadTemplate, fetchSendableChannel } from '../utils/components.js';

export const LOA_PANEL_FILE = 'loapanelmessage.json';
export const LOA_RESPONSE_FILE = 'loaresponse.json';
export const LOA_APPROVE_FILE = 'loaapprovemessage.json';
export const LOA_DENY_FILE = 'loadenymessage.json';

export const LOA_ROLE_ID = '1563753564042436626';
export const LOA_TRACK_ROLE_ID = '1563753564067602533';
export const LOA_RESPONSE_CHANNEL_ID = '1563753564512329732';

const dbPath = (guildId) => path.join(DATABASE_DIR, `loa-${guildId}.json`);
function readDb(guildId) { try { return JSON.parse(fs.readFileSync(dbPath(guildId), 'utf8')); } catch { return {}; } }
function writeDb(guildId, db) { fs.mkdirSync(DATABASE_DIR, { recursive: true }); fs.writeFileSync(dbPath(guildId), JSON.stringify(db, null, 2)); }
function hasTrackRole(member) { return member?.permissions?.has(PermissionFlagsBits.ManageGuild) || member?.roles?.cache?.has(LOA_TRACK_ROLE_ID); }

export function isLoaInteraction(customId) {
  return customId.startsWith('loa:');
}

function walk(nodes, visit) {
  for (const node of nodes ?? []) {
    if (!node || typeof node !== 'object') continue;
    visit(node);
    if (Array.isArray(node.components)) walk(node.components, visit);
  }
}

function fillTemplate(components, values) {
  const copy = structuredClone(components);
  walk(copy, (node) => {
    if (node.type === 10 && typeof node.content === 'string') {
      for (const [key, value] of Object.entries(values)) node.content = node.content.replaceAll(`{${key}}`, value);
    }
  });
  return copy;
}

function ensureLoaButtons(components) {
  const json = JSON.stringify(components);
  if (!json.includes('loa:request') || !json.includes('loa:manage') || !json.includes('loa:track')) {
    components.push({ type: 1, components: [
      { type: 2, style: 2, label: 'Request LOA', custom_id: 'loa:request' },
      { type: 2, style: 2, label: 'Manage', custom_id: 'loa:manage' },
      { type: 2, style: 2, label: 'Track', custom_id: 'loa:track' },
    ] });
  }
  return components;
}

function requestModal() {
  return new ModalBuilder().setCustomId('loa:requestmodal').setTitle('Request Leave of Absence').addLabelComponents(
    new LabelBuilder().setLabel('Why are you going on LOA?').setTextInputComponent(new TextInputBuilder().setCustomId('reason').setStyle(TextInputStyle.Paragraph).setMaxLength(500).setRequired(true)),
    new LabelBuilder().setLabel('When will your LOA start?').setTextInputComponent(new TextInputBuilder().setCustomId('start').setStyle(TextInputStyle.Short).setMaxLength(30).setRequired(true)),
    new LabelBuilder().setLabel('When will your LOA end?').setDescription('MM/DD/YYYY').setTextInputComponent(new TextInputBuilder().setCustomId('end').setStyle(TextInputStyle.Short).setMaxLength(10).setRequired(true)),
  );
}

function denyModal(userId) {
  return new ModalBuilder().setCustomId(`loa:denymodal:${userId}`).setTitle('Deny LOA').addLabelComponents(
    new LabelBuilder().setLabel('Reason for denial').setTextInputComponent(new TextInputBuilder().setCustomId('reason').setStyle(TextInputStyle.Paragraph).setMaxLength(500).setRequired(true)),
  );
}

function parseDate(value) {
  const match = /^([0-9]{2})\/([0-9]{2})\/([0-9]{4})$/.exec(value.trim());
  if (!match) return null;
  const [, mm, dd, yyyy] = match;
  const date = new Date(`${yyyy}-${mm}-${dd}T23:59:59`);
  if (date.getFullYear() !== Number(yyyy) || date.getMonth() + 1 !== Number(mm) || date.getDate() !== Number(dd)) return null;
  return date;
}

export async function endLoa(guild, userId, reason = 'The LOA has ended.') {
  const db = readDb(guild.id);
  const loa = db[userId];
  if (!loa?.active) return;
  loa.active = false;
  loa.endedAt = Date.now();
  loa.endReason = reason;
  db[userId] = loa;
  writeDb(guild.id, db);
  const member = await guild.members.fetch(userId).catch(() => null);
  if (member && member.roles.cache.has(LOA_ROLE_ID)) await member.roles.remove(LOA_ROLE_ID, reason).catch(() => {});
  try {
    const channel = await fetchSendableChannel(guild.client, LOA_RESPONSE_CHANNEL_ID);
    const container = new ContainerBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## LOA Ended\n<@${userId}> has ended their LOA.\nReason: ${reason}`));
    await channel.send({ components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [], users: [userId] } });
  } catch {}
}

export async function checkExpiredLoas(guild) {
  const db = readDb(guild.id);
  const now = Date.now();
  let changed = false;
  for (const [userId, loa] of Object.entries(db)) {
    if (!loa.active || loa.status !== 'approved' || !loa.endTimestamp) continue;
    if (loa.endTimestamp <= now) {
      await endLoa(guild, userId, 'The scheduled LOA end date has been reached.');
      changed = true;
    }
  }
  if (changed) writeDb(guild.id, readDb(guild.id));
}

export async function handleLoaInteraction(interaction) {
  if (!interaction.inGuild()) return;
  const db = readDb(interaction.guildId);

  if (interaction.isButton()) {
    if (interaction.customId === 'loa:request') {
      if (db[interaction.user.id]?.active) return interaction.reply({ content: 'You already have an active LOA.', flags: MessageFlags.Ephemeral });
      return interaction.showModal(requestModal());
    }

    if (interaction.customId === 'loa:manage') {
      const loa = db[interaction.user.id];
      if (!loa?.active) return interaction.reply({ content: 'You do not currently have an active LOA.', flags: MessageFlags.Ephemeral });
      const endText = loa.endDate ? loa.endDate : 'Unknown';
      const container = new ContainerBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## LOA Manage\nStarted: ${loa.startDate}\nEnds: ${endText}\nApproved By: <@${loa.approvedBy}>`))
        .addActionRowComponents(new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`loa:end:${interaction.user.id}`).setLabel('End').setStyle(ButtonStyle.Secondary)));
      return interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
    }

    if (interaction.customId === 'loa:track') {
      if (!hasTrackRole(interaction.member)) return interaction.reply({ content: 'You do not have permission to track LOAs.', flags: MessageFlags.Ephemeral });
      const active = Object.entries(db).filter(([, loa]) => loa.active);
      const lines = active.length ? active.map(([userId, loa]) => `<@${userId}> (${loa.startDate} -> ${loa.endDate})`) : ['No active LOAs.'];
      const container = new ContainerBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## Active LOAs\n${lines.join('\n')}`));
      return interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }

    if (interaction.customId.startsWith('loa:end:')) {
      const userId = interaction.customId.split(':')[2];
      if (interaction.user.id !== userId) return interaction.reply({ content: 'You cannot end another member\'s LOA.', flags: MessageFlags.Ephemeral });
      await endLoa(interaction.guild, userId, 'Ended early by the LOA holder.');
      return interaction.reply({ content: 'Your LOA has ended early.', flags: MessageFlags.Ephemeral });
    }

    if (interaction.customId.startsWith('loa:approve:')) {
      if (!hasTrackRole(interaction.member)) return interaction.reply({ content: 'You do not have permission to approve LOAs.', flags: MessageFlags.Ephemeral });
      const userId = interaction.customId.split(':')[2];
      const loa = db[userId];
      if (!loa || loa.status !== 'pending') return interaction.reply({ content: 'This LOA has already been processed.', flags: MessageFlags.Ephemeral });
      loa.status = 'approved'; loa.active = true; loa.approvedBy = interaction.user.id; loa.approvedAt = Date.now();
      db[userId] = loa; writeDb(interaction.guildId, db);
      const member = await interaction.guild.members.fetch(userId).catch(() => null);
      if (member) await member.roles.add(LOA_ROLE_ID, `LOA approved by ${interaction.user.username}`).catch(() => {});
      await dmTemplate(interaction.client, userId, LOA_APPROVE_FILE, { approver: `<@${interaction.user.id}>`, start: loa.startDate, end: loa.endDate });
      await interaction.update({ components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(`## LOA Approved\nApproved by <@${interaction.user.id}>\nMember: <@${userId}>`))], flags: MessageFlags.IsComponentsV2 });
      return;
    }

    if (interaction.customId.startsWith('loa:deny:')) {
      if (!hasTrackRole(interaction.member)) return interaction.reply({ content: 'You do not have permission to deny LOAs.', flags: MessageFlags.Ephemeral });
      const userId = interaction.customId.split(':')[2];
      return interaction.showModal(denyModal(userId));
    }
  }

  if (interaction.isModalSubmit()) {
    if (interaction.customId === 'loa:requestmodal') {
      const reason = interaction.fields.getTextInputValue('reason').trim();
      const start = interaction.fields.getTextInputValue('start').trim();
      const endInput = interaction.fields.getTextInputValue('end').trim();
      const endDate = parseDate(endInput);
      if (!endDate) return interaction.reply({ content: 'Please enter the end date as MM/DD/YYYY.', flags: MessageFlags.Ephemeral });
      db[interaction.user.id] = { status: 'pending', active: false, reason, startDate: start, endDate: endInput, endTimestamp: endDate.getTime(), requestedAt: Date.now() };
      writeDb(interaction.guildId, db);
      const components = fillTemplate(await loadTemplate(LOA_RESPONSE_FILE), { reason, start, end: endInput, user: `<@${interaction.user.id}>` });
      if (!Array.isArray(components)) throw new Error('Invalid LOA response template');
      components.push({ type: 1, components: [
        { type: 2, style: 2, label: 'Approve', custom_id: `loa:approve:${interaction.user.id}` },
        { type: 2, style: 2, label: 'Deny', custom_id: `loa:deny:${interaction.user.id}` },
      ] });
      const channel = await fetchSendableChannel(interaction.client, LOA_RESPONSE_CHANNEL_ID);
      await channel.send({ components, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [], users: [interaction.user.id] } });
      return interaction.reply({ content: 'Your LOA request has been submitted.', flags: MessageFlags.Ephemeral });
    }

    if (interaction.customId.startsWith('loa:denymodal:')) {
      if (!hasTrackRole(interaction.member)) return interaction.reply({ content: 'You do not have permission to deny LOAs.', flags: MessageFlags.Ephemeral });
      const userId = interaction.customId.split(':')[2];
      const loa = db[userId];
      if (!loa || loa.status !== 'pending') return interaction.reply({ content: 'This LOA has already been processed.', flags: MessageFlags.Ephemeral });
      const reason = interaction.fields.getTextInputValue('reason').trim();
      loa.status = 'denied'; loa.active = false; loa.deniedBy = interaction.user.id; loa.denyReason = reason;
      db[userId] = loa; writeDb(interaction.guildId, db);
      await dmTemplate(interaction.client, userId, LOA_DENY_FILE, { reason, deniedby: `<@${interaction.user.id}>` });
      return interaction.update({ components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(`## LOA Denied\nDenied by <@${interaction.user.id}>\nMember: <@${userId}>\nReason: ${reason}`))], flags: MessageFlags.IsComponentsV2 });
    }
  }
}

export default {
  name: 'loapanel',
  description: 'Posts the LOA panel.',
  async execute(message) {
    if (!message.member?.permissions.has(PermissionFlagsBits.ManageGuild)) return;
    try {
      const components = ensureLoaButtons(await loadTemplate(LOA_PANEL_FILE));
      await message.channel.send({ components, flags: MessageFlags.IsComponentsV2 });
    } catch (error) {
      await message.reply(`Couldn't post the LOA panel: ${error.message}`).catch(() => {});
    }
  },
};
