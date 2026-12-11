'use strict';

require('dotenv/config');

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const sodium = require('libsodium-wrappers');
const {
  ActivityType,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionsBitField,
  SlashCommandBuilder,
} = require('discord.js');
const {
  VOICES,
  prepareSpeechText,
  validateProsodyPitch,
  validateProsodyRate,
} = require('./tts');
const {
  enqueueSpeech,
  getConnectedChannelId,
  getGuildTtsSettings,
  joinVoice,
  leaveGuild,
  resolveSpeakerVoice,
  setGuildVoice,
  setUserVoice,
  shutdownAll,
  skipCurrent,
  stopPlayback,
  updateGuildTtsSettings,
} = require('./queue');

const BOT_NAME = (process.env.BOT_NAME || 'Ishaa').trim() || 'Ishaa';
const PREFIX = (process.env.COMMAND_PREFIX || '!').trim() || '!';
const DEFAULT_AUTO_TTS_USER_ID = '1577041708292513868';

const AUTO_TTS_USER_IDS = (() => {
  const raw = process.env.AUTO_TTS_USER_ID;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || /^(none|off|false)$/i.test(trimmed)) {
      return new Set();
    }
    return new Set(
      trimmed
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    );
  }
  return new Set([DEFAULT_AUTO_TTS_USER_ID]);
})();

const AUTO_TTS_REQUIRE_MUTED =
  String(process.env.AUTO_TTS_REQUIRE_MUTED || 'true').trim().toLowerCase() !== 'false';

const MENTION_REPLY_USER_IDS = (() => {
  const raw = process.env.MENTION_REPLY_USER_ID;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || /^(none|off|false)$/i.test(trimmed)) {
      return new Set();
    }
    return new Set(
      trimmed
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    );
  }
  return new Set([DEFAULT_AUTO_TTS_USER_ID]);
})();

const MENTION_REPLY_TEXT =
  (process.env.MENTION_REPLY_TEXT || 'Padhai Karne Do Yaarw').trim() ||
  'Padhai Karne Do Yaarw';

const MENTION_REPLY_COOLDOWN_MS = 5000;
const mentionCooldowns = new Map();

const ENABLE_MESSAGE_CONTENT = (() => {
  const raw = process.env.ENABLE_MESSAGE_CONTENT;
  if (raw !== undefined && raw.trim() !== '') {
    return raw.trim().toLowerCase() === 'true';
  }
  return AUTO_TTS_USER_IDS.size > 0;
})();

const MAX_TTS_LENGTH = (() => {
  const parsed = Number.parseInt(process.env.MAX_TTS_LENGTH || '500', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 500;
})();

const PLACEHOLDER_TOKEN_PATTERNS = [
  /^your[_-]?discord[_-]?(bot[_-]?)?token([_-]?here)?$/i,
  /^your[_-]?token([_-]?here)?$/i,
  /^replace[_-]?with[_-]?.*token$/i,
  /^<.*token.*>$/i,
  /^changeme$/i,
  /^placeholder$/i,
];

function isPlaceholderOrMissingToken(token) {
  if (!token || typeof token !== 'string') return true;
  const trimmed = token.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_TOKEN_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function getSlashCommandDefinitions() {
  const voiceChoices = Object.values(VOICES).map((voice) => ({
    name: voice.label,
    value: voice.key,
  }));

  return [
    new SlashCommandBuilder()
      .setName('join')
      .setDescription(`Have ${BOT_NAME} join your current voice channel`),
    new SlashCommandBuilder()
      .setName('say')
      .setDescription(`Have ${BOT_NAME} speak your message in your voice channel`)
      .addStringOption((option) =>
        option
          .setName('text')
          .setDescription('Text to speak aloud')
          .setRequired(true)
          .setMaxLength(Math.min(MAX_TTS_LENGTH * 2, 1500))
      ),
    new SlashCommandBuilder()
      .setName('setup')
      .setDescription(`Set or clear the auto-read TTS text channel for ${BOT_NAME}`)
      .addChannelOption((option) =>
        option
          .setName('channel')
          .setDescription('Text channel whose messages are read aloud automatically')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
          .setRequired(false)
      )
      .addBooleanOption((option) =>
        option
          .setName('clear')
          .setDescription('Clear the current auto-read TTS channel')
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('voice')
      .setDescription(`View or switch ${BOT_NAME}'s Indian neural voice (server or personal)`)
      .addStringOption((option) =>
        option
          .setName('name')
          .setDescription('Indian neural voice to select')
          .setRequired(false)
          .addChoices(...voiceChoices)
      )
      .addStringOption((option) =>
        option
          .setName('scope')
          .setDescription('Apply to just your messages or the whole server')
          .setRequired(false)
          .addChoices(
            { name: 'Server default', value: 'server' },
            { name: 'Personal (only my messages)', value: 'personal' },
            { name: 'Reset my personal voice', value: 'reset' }
          )
      ),
    new SlashCommandBuilder()
      .setName('settings')
      .setDescription(`View or tune ${BOT_NAME}'s server TTS settings (announce, speed, pitch)`)
      .addBooleanOption((option) =>
        option
          .setName('announce')
          .setDescription('Speak "<User> says ..." before each message')
          .setRequired(false)
      )
      .addStringOption((option) =>
        option
          .setName('rate')
          .setDescription('Speech speed (e.g. default, +5%, -10%, fast)')
          .setRequired(false)
      )
      .addStringOption((option) =>
        option
          .setName('pitch')
          .setDescription('Voice pitch (e.g. default, +2Hz, -2Hz, +5%)')
          .setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName('skip')
      .setDescription('Skip the currently playing TTS message'),
    new SlashCommandBuilder()
      .setName('stop')
      .setDescription('Stop current speech and clear the queue without leaving voice'),
    new SlashCommandBuilder()
      .setName('leave')
      .setDescription(`Clear the queue and disconnect ${BOT_NAME} from voice`),
    new SlashCommandBuilder()
      .setName('ttshelp')
      .setDescription(`Show ${BOT_NAME} TTS commands and available Indian voices`),
  ].map((builder) => builder.toJSON());
}

function buildHelpEmbed(guildId, userId = null) {
  const settings = getGuildTtsSettings(guildId);
  const activeVoice = resolveSpeakerVoice(guildId, userId);

  const voiceLines = Object.values(VOICES).map((voice) => {
    const marker = voice.key === activeVoice.key ? ' (Active)' : '';
    return `• \`${voice.key}\` → \`${voice.name}\`${marker}\n  ${voice.description}`;
  });

  const setupStatus = settings.setupChannelId
    ? `<#${settings.setupChannelId}>${ENABLE_MESSAGE_CONTENT ? '' : ' *(needs Message Content Intent enabled)*'}`
    : 'Not set (use `/setup #channel`)';

  const modeNote = ENABLE_MESSAGE_CONTENT
    ? `Slash Commands & \`${PREFIX}\` prefix commands active. Start ignored messages with \`//\` in the setup channel.`
    : 'Slash Commands active (no privileged Message Content Intent required).';

  return new EmbedBuilder()
    .setColor(0x1e1f22)
    .setTitle(`${BOT_NAME} — Natural Indian Neural Voice Bot`)
    .setDescription(
      `Conversational text-to-speech powered by Microsoft Edge Neural Indian voices with abbreviation normalization.\n${modeNote}`
    )
    .addFields(
      {
        name: 'Voice & Playback Commands',
        value: [
          `\`/join\` — Join your current voice channel`,
          `\`/say <text>\` — Speak a message in your voice channel`,
          `\`/skip\` — Skip the currently playing TTS message`,
          `\`/stop\` — Stop audio & clear queue without leaving voice`,
          `\`/leave\` — Clear the queue and disconnect from voice`,
        ].join('\n'),
      },
      {
        name: 'Setup & Customization',
        value: [
          `\`/setup [channel] [clear]\` — Designate an auto-read TTS text channel`,
          `\`/voice [name] [scope]\` — Switch server or personal Indian neural voice`,
          `\`/settings [announce] [rate] [pitch]\` — View/tune announcements, speed & pitch`,
          `\`/ttshelp\` — Show this help menu`,
        ].join('\n'),
      },
      {
        name: 'Available Indian Voices',
        value: voiceLines.join('\n'),
      },
      {
        name: 'Server Configuration',
        value: [
          `Setup Channel: ${setupStatus}`,
          `Announce Speaker: \`${settings.announceAuthor ? 'On' : 'Off'}\` • Rate: \`${settings.rate}\` • Pitch: \`${settings.pitch}\` • Max: \`${MAX_TTS_LENGTH}\` chars`,
        ].join('\n'),
      }
    )
    .setFooter({ text: `${BOT_NAME} • Active voice: ${activeVoice.label}` })
    .setTimestamp();
}

function createDiscordClient(includeMessageContent = ENABLE_MESSAGE_CONTENT) {
  const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
  ];

  if (includeMessageContent) {
    intents.push(GatewayIntentBits.MessageContent);
  }

  return new Client({ intents });
}

function checkVoicePermissions(voiceChannel, botMember) {
  const permissions = voiceChannel.permissionsFor(botMember);
  return (
    permissions?.has(PermissionsBitField.Flags.ViewChannel) &&
    permissions?.has(PermissionsBitField.Flags.Connect) &&
    permissions?.has(PermissionsBitField.Flags.Speak)
  );
}

async function resolveSpeechText(rawText, guild, mentions = null) {
  const userIds = new Set();
  for (const match of rawText.matchAll(/<@!?(\d+)>/g)) {
    userIds.add(match[1]);
  }

  if (userIds.size > 0) {
    await Promise.all(
      Array.from(userIds).map(async (id) => {
        if (!guild.members.cache.has(id)) {
          await guild.members.fetch(id).catch(() => null);
        }
      })
    );
  }

  return prepareSpeechText(rawText, {
    resolveUser: (id) =>
      guild.members.cache.get(id)?.displayName ||
      mentions?.users?.get(id)?.displayName ||
      mentions?.users?.get(id)?.username ||
      guild.client.users.cache.get(id)?.username,
    resolveRole: (id) =>
      guild.roles.cache.get(id)?.name || mentions?.roles?.get(id)?.name,
    resolveChannel: (id) =>
      guild.channels.cache.get(id)?.name || mentions?.channels?.get(id)?.name,
  });
}

async function executeJoin({ guild, member }) {
  const voiceChannel = member?.voice?.channel;
  if (!voiceChannel) {
    return {
      ok: false,
      reply: `Join a voice channel first so ${BOT_NAME} knows where to join.`,
    };
  }

  if (!checkVoicePermissions(voiceChannel, guild.members.me)) {
    return {
      ok: false,
      reply: `I need **View Channel**, **Connect**, and **Speak** permissions in <#${voiceChannel.id}>.`,
    };
  }

  const result = await joinVoice(voiceChannel);
  if (!result.ok) {
    if (result.reason === 'busy_other_channel') {
      return {
        ok: false,
        reply: `${BOT_NAME} is currently active in <#${result.channelId}>. Join that channel or use \`/leave\` first.`,
      };
    }

    return {
      ok: false,
      reply: `Couldn't connect to <#${voiceChannel.id}>. Please check my voice permissions and try again.`,
    };
  }

  const { setupChannelId } = getGuildTtsSettings(guild.id);
  const setupHint = setupChannelId
    ? ` Messages in <#${setupChannelId}> or \`/say\` will be read aloud.`
    : ' Use `/say <text>` or `/setup #channel` to start speaking.';

  return {
    ok: true,
    reply: `Joined <#${voiceChannel.id}>.${setupHint}`,
  };
}

async function executeSay({ guild, member, channel, author, rawText, mentions }) {
  const voiceChannel = member?.voice?.channel;
  if (!voiceChannel) {
    return {
      ok: false,
      reply: `Join a voice channel first so ${BOT_NAME} knows where to speak.`,
    };
  }

  if (!checkVoicePermissions(voiceChannel, guild.members.me)) {
    return {
      ok: false,
      reply: `I need **View Channel**, **Connect**, and **Speak** permissions in <#${voiceChannel.id}>.`,
    };
  }

  if (!rawText) {
    return {
      ok: false,
      reply: `Provide some text for ${BOT_NAME} to speak.`,
    };
  }

  let cleanedText = await resolveSpeechText(rawText, guild, mentions);
  if (!cleanedText) {
    return {
      ok: false,
      reply: 'There was nothing left to speak after removing URLs and custom emojis.',
    };
  }

  const settings = getGuildTtsSettings(guild.id);
  if (settings.announceAuthor) {
    const speakerName = member.displayName || author?.username || 'Someone';
    cleanedText = `${speakerName} says, ${cleanedText}`;
  }

  if (cleanedText.length > MAX_TTS_LENGTH) {
    return {
      ok: false,
      reply: `That message is too long (${cleanedText.length}/${MAX_TTS_LENGTH} characters). Please shorten it a bit.`,
    };
  }

  const result = await enqueueSpeech({
    voiceChannel,
    textChannel: channel,
    text: cleanedText,
    authorTag: author?.tag || 'unknown',
    authorId: author?.id,
  });

  if (!result.ok) {
    if (result.reason === 'busy_other_channel') {
      return {
        ok: false,
        reply: `${BOT_NAME} is currently speaking in <#${result.channelId}>. Join that channel or use \`/leave\` first.`,
      };
    }

    return {
      ok: false,
      reply: `Couldn't connect to <#${voiceChannel.id}>. Please check my voice permissions and try again.`,
    };
  }

  const queueNote = result.position > 1 ? ` (queued #${result.position})` : '';
  return {
    ok: true,
    reply: `Speaking in <#${voiceChannel.id}> as **${result.voice.label}**${queueNote}.`,
  };
}

function executeSetup({ guildId, member, targetChannel, clear }) {
  const canManage =
    member?.permissions?.has(PermissionsBitField.Flags.ManageGuild) ||
    member?.permissions?.has(PermissionsBitField.Flags.ManageChannels);

  if (clear || targetChannel) {
    if (!canManage) {
      return 'You need **Manage Server** or **Manage Channels** permission to change the auto-read TTS channel.';
    }

    if (clear) {
      updateGuildTtsSettings(guildId, { setupChannelId: null });
      return 'Cleared the auto-read TTS text channel.';
    }

    updateGuildTtsSettings(guildId, { setupChannelId: targetChannel.id });
    const intentNote = ENABLE_MESSAGE_CONTENT
      ? 'Anyone in the voice channel can now type there without a prefix (prefix with `//` to skip TTS).'
      : 'Note: To auto-read regular messages without `/say`, enable **Message Content Intent** in the Discord Developer Portal and set `ENABLE_MESSAGE_CONTENT=true` in `.env`.';

    return `Designated <#${targetChannel.id}> as ${BOT_NAME}'s auto-read TTS channel.\n${intentNote}`;
  }

  const { setupChannelId } = getGuildTtsSettings(guildId);
  return setupChannelId
    ? `Current auto-read TTS channel: <#${setupChannelId}>.`
    : 'No auto-read TTS channel is configured. Run `/setup #channel` to set one.';
}

function executeVoice({ guildId, userId, requestedVoice, scope = 'server' }) {
  const requested = (requestedVoice || '').trim().toLowerCase();
  const validKeys = Object.keys(VOICES).join(', ');

  if (scope === 'reset') {
    setUserVoice(guildId, userId, null);
    const serverVoice = getGuildTtsSettings(guildId).voice;
    return `Cleared your personal voice override. You will now use the server voice (**${serverVoice.label}**).`;
  }

  if (!requested) {
    const serverVoice = getGuildTtsSettings(guildId).voice;
    const personalVoice = resolveSpeakerVoice(guildId, userId);
    const personalLine =
      personalVoice.key !== serverVoice.key
        ? `\nYour personal voice: **${personalVoice.label}** (\`${personalVoice.name}\`)`
        : '';
    return `Server voice: **${serverVoice.label}** (\`${serverVoice.name}\`).${personalLine}\nAvailable voices: \`${validKeys}\``;
  }

  if (scope === 'personal') {
    const updated = setUserVoice(guildId, userId, requested);
    if (!updated) {
      return `Unknown voice \`${requested}\`. Choose one of: \`${validKeys}\`.`;
    }
    return `Your personal voice is now **${updated.label}** (\`${updated.name}\`).`;
  }

  const updated = setGuildVoice(guildId, requested);
  if (!updated) {
    return `Unknown voice \`${requested}\`. Choose one of: \`${validKeys}\`.`;
  }

  return `${BOT_NAME}'s server voice is now **${updated.label}** (\`${updated.name}\`).`;
}

function executeSettings({ guildId, member, announce, rate, pitch }) {
  const hasUpdates = announce !== null && announce !== undefined || Boolean(rate) || Boolean(pitch);

  if (!hasUpdates) {
    const s = getGuildTtsSettings(guildId);
    return [
      `**${BOT_NAME} Server TTS Settings**`,
      `• Active voice: **${s.voice.label}** (\`${s.voice.key}\`)`,
      `• Setup channel: ${s.setupChannelId ? `<#${s.setupChannelId}>` : 'None'}`,
      `• Announce speaker: \`${s.announceAuthor ? 'On' : 'Off'}\``,
      `• Speech rate: \`${s.rate}\``,
      `• Voice pitch: \`${s.pitch}\``,
    ].join('\n');
  }

  const canManage = member?.permissions?.has(PermissionsBitField.Flags.ManageGuild);
  if (!canManage) {
    return 'You need **Manage Server** permission to update server TTS settings.';
  }

  const patch = {};

  if (typeof announce === 'boolean') {
    patch.announceAuthor = announce;
  }

  if (rate) {
    const validRate = validateProsodyRate(rate);
    if (!validRate) {
      return 'Invalid `rate`. Examples: `default`, `+5%`, `-10%`, `fast`, `slow`.';
    }
    patch.rate = validRate;
  }

  if (pitch) {
    const validPitch = validateProsodyPitch(pitch);
    if (!validPitch) {
      return 'Invalid `pitch`. Examples: `default`, `+2Hz`, `-2Hz`, `+5%`.';
    }
    patch.pitch = validPitch;
  }

  const updated = updateGuildTtsSettings(guildId, patch);
  return `Updated ${BOT_NAME}'s settings → Announce: \`${updated.announceAuthor ? 'On' : 'Off'}\`, Rate: \`${updated.rate}\`, Pitch: \`${updated.pitch}\`.`;
}

function executeSkip(guildId, memberChannelId) {
  const connectedChannelId = getConnectedChannelId(guildId);
  if (connectedChannelId && memberChannelId !== connectedChannelId) {
    return `Join <#${connectedChannelId}> to skip the current TTS message.`;
  }

  const { skipped, remaining } = skipCurrent(guildId);
  if (!skipped) {
    return 'Nothing is playing right now.';
  }

  const suffix = remaining > 0 ? ` (${remaining} queued remaining)` : '';
  return `Skipped the current TTS message.${suffix}`;
}

async function executeStop(guildId, memberChannelId) {
  const connectedChannelId = getConnectedChannelId(guildId);
  if (connectedChannelId && memberChannelId !== connectedChannelId) {
    return `Join <#${connectedChannelId}> to stop TTS playback.`;
  }

  const { stopped, clearedCount } = await stopPlayback(guildId);
  if (!stopped) {
    return 'Nothing is playing or queued right now.';
  }

  const clearedNote = clearedCount > 0 ? ` Cleared ${clearedCount} queued message(s).` : '';
  return `Stopped playback.${clearedNote}`;
}

async function executeLeave(guildId, memberChannelId) {
  const connectedChannelId = getConnectedChannelId(guildId);
  if (connectedChannelId && memberChannelId && memberChannelId !== connectedChannelId) {
    return `Join <#${connectedChannelId}> before asking ${BOT_NAME} to leave.`;
  }

  const { wasConnected, clearedCount } = await leaveGuild(guildId);
  if (!wasConnected) {
    return `${BOT_NAME} is not connected to a voice channel right now.`;
  }

  const queueNote =
    clearedCount > 0 ? ` Cleared ${clearedCount} queued message(s).` : '';
  return `Disconnected from the voice channel.${queueNote}`;
}

async function registerSlashCommands(readyClient) {
  const commands = getSlashCommandDefinitions();
  const devGuildId = process.env.DISCORD_GUILD_ID?.trim();

  try {
    if (devGuildId) {
      const guild = await readyClient.guilds.fetch(devGuildId);
      await guild.commands.set(commands);
      console.log(`[Bot] Registered ${commands.length} slash commands for guild ${guild.name} (${devGuildId}).`);
      return;
    }

    await readyClient.application.commands.set(commands);
    console.log(`[Bot] Registered ${commands.length} global slash commands.`);
  } catch (error) {
    console.error('[Bot] Failed to register slash commands:', error);
  }
}

async function handleSlashCommand(interaction) {
  if (!interaction.guild) {
    await interaction.reply({
      content: 'Commands can only be used inside a server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  switch (interaction.commandName) {
    case 'join': {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await executeJoin({
        guild: interaction.guild,
        member: interaction.member,
      });
      await interaction.editReply(result.reply);
      break;
    }
    case 'say': {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const rawText = interaction.options.getString('text', true);
      const result = await executeSay({
        guild: interaction.guild,
        member: interaction.member,
        channel: interaction.channel,
        author: interaction.user,
        rawText,
      });
      await interaction.editReply(result.reply);
      break;
    }
    case 'setup': {
      const targetChannel = interaction.options.getChannel('channel');
      const clear = interaction.options.getBoolean('clear');
      const reply = executeSetup({
        guildId: interaction.guild.id,
        member: interaction.member,
        targetChannel,
        clear,
      });
      await interaction.reply({ content: reply });
      break;
    }
    case 'voice': {
      const requestedVoice = interaction.options.getString('name');
      const scope = interaction.options.getString('scope') || 'server';
      const reply = executeVoice({
        guildId: interaction.guild.id,
        userId: interaction.user.id,
        requestedVoice,
        scope,
      });
      await interaction.reply({ content: reply });
      break;
    }
    case 'settings': {
      const announce = interaction.options.getBoolean('announce');
      const rate = interaction.options.getString('rate');
      const pitch = interaction.options.getString('pitch');
      const reply = executeSettings({
        guildId: interaction.guild.id,
        member: interaction.member,
        announce,
        rate,
        pitch,
      });
      await interaction.reply({ content: reply });
      break;
    }
    case 'skip': {
      const reply = executeSkip(
        interaction.guild.id,
        interaction.member?.voice?.channelId
      );
      await interaction.reply({ content: reply });
      break;
    }
    case 'stop': {
      const reply = await executeStop(
        interaction.guild.id,
        interaction.member?.voice?.channelId
      );
      await interaction.reply({ content: reply });
      break;
    }
    case 'leave': {
      const reply = await executeLeave(
        interaction.guild.id,
        interaction.member?.voice?.channelId
      );
      await interaction.reply({ content: reply });
      break;
    }
    case 'ttshelp': {
      const embed = buildHelpEmbed(interaction.guild.id, interaction.user.id);
      await interaction.reply({ embeds: [embed] });
      break;
    }
    default:
      break;
  }
}

function shouldAutoReplyMention(message) {
  if (!message?.guild || message.author?.bot) return false;
  if (MENTION_REPLY_USER_IDS.size === 0) return false;
  if (MENTION_REPLY_USER_IDS.has(message.author.id)) return false;

  const mentionedUsers = message.mentions?.users;
  if (!mentionedUsers) return false;

  for (const targetId of MENTION_REPLY_USER_IDS) {
    if (mentionedUsers.has(targetId)) {
      return true;
    }
  }
  return false;
}

async function handleMentionAutoReply(message) {
  if (!shouldAutoReplyMention(message)) return;

  const now = Date.now();
  const lastReplyAt = mentionCooldowns.get(message.channel.id) || 0;
  if (now - lastReplyAt < MENTION_REPLY_COOLDOWN_MS) return;

  mentionCooldowns.set(message.channel.id, now);
  await message.reply({ content: MENTION_REPLY_TEXT }).catch(() => {});
}

function shouldAutoTtsUserMessage(message) {
  if (!message?.guild || message.author?.bot) return false;
  if (!AUTO_TTS_USER_IDS.has(message.author.id)) return false;

  const voiceState = message.member?.voice;
  if (!voiceState?.channel) return false;
  if (AUTO_TTS_REQUIRE_MUTED && !voiceState.mute) return false;

  return true;
}

async function handleAutoReadMessage(message) {
  const content = message.content.trim();
  if (!content || content.startsWith('//') || content.startsWith(';')) return;

  const isAutoTtsUser = shouldAutoTtsUserMessage(message);
  if (isAutoTtsUser) {
    const result = await executeSay({
      guild: message.guild,
      member: message.member,
      channel: message.channel,
      author: message.author,
      rawText: content,
      mentions: message.mentions,
    });

    if (result.ok) {
      await message.react('🔊').catch(() => {});
    }
    return;
  }

  const { setupChannelId } = getGuildTtsSettings(message.guild.id);
  if (!setupChannelId || message.channel.id !== setupChannelId) return;

  const connectedChannelId = getConnectedChannelId(message.guild.id);
  const memberChannelId = message.member?.voice?.channelId;
  if (!memberChannelId) return;
  if (connectedChannelId && memberChannelId !== connectedChannelId) return;

  const result = await executeSay({
    guild: message.guild,
    member: message.member,
    channel: message.channel,
    author: message.author,
    rawText: content,
    mentions: message.mentions,
  });

  if (result.ok) {
    await message.react('🔊').catch(() => {});
  }
}

async function handlePrefixOrAutoMessage(message) {
  if (message.author.bot || !message.guild) return;

  if (!message.content.startsWith(PREFIX)) {
    await handleAutoReadMessage(message);
    return;
  }

  const withoutPrefix = message.content.slice(PREFIX.length);
  const match = withoutPrefix.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  if (!match) return;

  const command = match[1].toLowerCase();
  const rawArgs = (match[2] || '').trim();

  switch (command) {
    case 'join': {
      const result = await executeJoin({
        guild: message.guild,
        member: message.member,
      });
      await message.reply(result.reply);
      break;
    }
    case 'say': {
      if (!rawArgs) {
        await message.reply(`Usage: \`${PREFIX}say <text to speak>\``);
        return;
      }

      const result = await executeSay({
        guild: message.guild,
        member: message.member,
        channel: message.channel,
        author: message.author,
        rawText: rawArgs,
        mentions: message.mentions,
      });

      if (!result.ok) {
        await message.reply(result.reply);
        return;
      }

      await message.react('🔊').catch(() => {});
      break;
    }
    case 'setup': {
      const clear = rawArgs.toLowerCase() === 'clear' || rawArgs.toLowerCase() === 'off';
      const targetChannel = message.mentions.channels.first() || null;
      const reply = executeSetup({
        guildId: message.guild.id,
        member: message.member,
        targetChannel,
        clear,
      });
      await message.reply(reply);
      break;
    }
    case 'voice': {
      const parts = rawArgs.split(/\s+/).filter(Boolean);
      const requestedVoice = parts[0] || '';
      const scope = parts[1]?.toLowerCase() === 'personal' ? 'personal' : 'server';
      const reply = executeVoice({
        guildId: message.guild.id,
        userId: message.author.id,
        requestedVoice: requestedVoice === 'reset' ? '' : requestedVoice,
        scope: requestedVoice === 'reset' ? 'reset' : scope,
      });
      await message.reply(reply);
      break;
    }
    case 'settings': {
      const reply = executeSettings({
        guildId: message.guild.id,
        member: message.member,
      });
      await message.reply(reply);
      break;
    }
    case 'skip': {
      const reply = executeSkip(
        message.guild.id,
        message.member?.voice?.channelId
      );
      await message.reply(reply);
      break;
    }
    case 'stop': {
      const reply = await executeStop(
        message.guild.id,
        message.member?.voice?.channelId
      );
      await message.reply(reply);
      break;
    }
    case 'leave': {
      const reply = await executeLeave(
        message.guild.id,
        message.member?.voice?.channelId
      );
      await message.reply(reply);
      break;
    }
    case 'ttshelp': {
      const embed = buildHelpEmbed(message.guild.id, message.author.id);
      await message.reply({ embeds: [embed] });
      break;
    }
    default:
      break;
  }
}

function registerEventHandlers(client, messageContentEnabled = ENABLE_MESSAGE_CONTENT) {
  client.once(Events.ClientReady, async (readyClient) => {
    const autoIds = Array.from(AUTO_TTS_USER_IDS);
    const autoNote =
      messageContentEnabled && autoIds.length > 0
        ? `, auto-TTS for muted user(s): ${autoIds.join(', ')}`
        : '';
    console.log(
      `[Bot] ${BOT_NAME} logged in as ${readyClient.user.tag} (slash commands active${messageContentEnabled ? `, prefix: "${PREFIX}"${autoNote}` : ''})`
    );
    readyClient.user.setActivity(`/say | ${BOT_NAME} TTS`, {
      type: ActivityType.Listening,
    });
    await registerSlashCommands(readyClient);
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    try {
      await handleSlashCommand(interaction);
    } catch (error) {
      console.error(`[Slash:${interaction.commandName}] Error handling command:`, error);
      const errorReply = {
        content: 'Something went wrong while processing that command.',
        flags: MessageFlags.Ephemeral,
      };
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(errorReply.content).catch(() => {});
      } else {
        await interaction.reply(errorReply).catch(() => {});
      }
    }
  });

  client.on(Events.MessageCreate, async (message) => {
    try {
      await handleMentionAutoReply(message);
      if (messageContentEnabled) {
        await handlePrefixOrAutoMessage(message);
      }
    } catch (error) {
      console.error('[MessageCommand] Error handling message:', error);
      if (messageContentEnabled) {
        await message
          .reply('Something went wrong while processing that command.')
          .catch(() => {});
      }
    }
  });

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    const guild = oldState.guild || newState.guild;
    if (!guild) return;

    const connectedChannelId = getConnectedChannelId(guild.id);
    if (!connectedChannelId) return;

    const channel = guild.channels.cache.get(connectedChannelId);
    if (!channel) return;

    const nonBotMembers = channel.members.filter((member) => !member.user.bot).size;
    if (nonBotMembers === 0) {
      void leaveGuild(guild.id);
    }
  });

  client.on(Events.Error, (error) => {
    console.error('[Discord] Client error:', error);
  });
}

function ensureFfmpegBinary() {
  let ffmpegPath = null;
  try {
    ffmpegPath = require('ffmpeg-static');
  } catch {
    ffmpegPath = null;
  }

  if (ffmpegPath && fs.existsSync(ffmpegPath)) {
    return;
  }

  const systemFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  if (systemFfmpeg.status === 0) {
    return;
  }

  const installScript = path.join(process.cwd(), 'node_modules', 'ffmpeg-static', 'install.js');
  if (!fs.existsSync(installScript)) {
    console.warn('[Startup] ffmpeg binary not found; voice playback may fail until ffmpeg is installed.');
    return;
  }

  console.log('[Startup] ffmpeg-static binary missing (blocked by npm install-scripts). Downloading binary...');
  try {
    execFileSync(process.execPath, [installScript], { stdio: 'inherit' });
  } catch (error) {
    console.error('[Startup] Failed to download ffmpeg-static binary:', error.message);
  }
}

async function start() {
  await sodium.ready;

  const isCheckMode = process.argv.includes('--check');
  const token = process.env.DISCORD_TOKEN || process.env.BOT_TOKEN || process.env.TOKEN;

  let activeClient = createDiscordClient(ENABLE_MESSAGE_CONTENT);
  registerEventHandlers(activeClient, ENABLE_MESSAGE_CONTENT);

  let isShuttingDown = false;
  const shutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log(`[Shutdown] Received ${signal}. Cleaning up voice connections and temp files...`);
    try {
      await shutdownAll();
      activeClient.destroy();
    } catch (error) {
      console.error('[Shutdown] Cleanup error:', error);
    } finally {
      process.exit(0);
    }
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  if (isCheckMode || isPlaceholderOrMissingToken(token)) {
    if (isCheckMode) {
      console.log(
        '[Startup] All modules and voice dependencies loaded cleanly. Skipping Discord login (--check mode).'
      );
    } else {
      console.log(
        '[Startup] All modules and voice dependencies loaded cleanly. Skipping Discord login (DISCORD_TOKEN is missing or still a placeholder — set it in .env or your host environment variables).'
      );
    }
    activeClient.destroy();
    return;
  }

  ensureFfmpegBinary();

  try {
    await activeClient.login(token.trim());
  } catch (error) {
    if (/disallowed intents/i.test(error.message) && ENABLE_MESSAGE_CONTENT) {
      console.warn(
        '[Startup] Message Content Intent is disabled in Discord Developer Portal! Enable it under Bot -> Privileged Gateway Intents for muted auto-TTS. Falling back to Slash Commands only...'
      );
      activeClient.destroy();
      activeClient = createDiscordClient(false);
      registerEventHandlers(activeClient, false);

      try {
        await activeClient.login(token.trim());
        return;
      } catch (fallbackError) {
        console.error(
          '[Startup] Failed to log in to Discord:',
          fallbackError.message
        );
      }
    } else {
      console.error(
        '[Startup] Failed to log in to Discord. Verify DISCORD_TOKEN in your .env file:',
        error.message
      );
    }
    await shutdownAll();
    activeClient.destroy();
    process.exitCode = 1;
  }
}

if (require.main === module) {
  start().catch((error) => {
    console.error('[Startup] Fatal initialization error:', error);
    process.exitCode = 1;
  });
}

module.exports = {
  AUTO_TTS_USER_IDS,
  MENTION_REPLY_TEXT,
  MENTION_REPLY_USER_IDS,
  buildHelpEmbed,
  createDiscordClient,
  executeSettings,
  executeSetup,
  executeVoice,
  getSlashCommandDefinitions,
  isPlaceholderOrMissingToken,
  shouldAutoReplyMention,
  shouldAutoTtsUserMessage,
  start,
};
