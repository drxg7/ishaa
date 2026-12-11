'use strict';

const fs = require('node:fs');
const {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} = require('@discordjs/voice');
const {
  cleanupTempFile,
  getDefaultVoiceKey,
  getProsodyConfig,
  getVoiceConfig,
  synthesizeSpeech,
} = require('./tts');
const {
  getGuildSettings,
  getUserVoiceKey,
  setUserVoiceKey,
  updateGuildSettings,
} = require('./settings');

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const VOICE_READY_TIMEOUT_MS = 15_000;

/** @type {Map<string, object>} */
const guildStates = new Map();

function getIdleTimeoutMs() {
  const raw = process.env.TTS_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_IDLE_TIMEOUT_MS;
}

function getOrCreateGuildState(guildId) {
  let state = guildStates.get(guildId);
  if (state) return state;

  const player = createAudioPlayer({
    behaviors: {
      noSubscriber: NoSubscriberBehavior.Pause,
    },
  });

  const persisted = getGuildSettings(guildId);
  const initialVoiceKey = getVoiceConfig(persisted.voiceKey)?.key || getDefaultVoiceKey();

  state = {
    guildId,
    voiceKey: initialVoiceKey,
    connection: null,
    channelId: null,
    player,
    queue: [],
    isProcessing: false,
    isSynthesizing: false,
    skipPending: false,
    generation: 0,
    currentFilePath: null,
    currentStream: null,
    currentItem: null,
    idleTimer: null,
  };

  player.on(AudioPlayerStatus.Idle, async () => {
    await cleanupCurrentAudio(state);
    state.isProcessing = false;
    state.currentItem = null;
    void processQueue(guildId);
  });

  player.on('error', async (error) => {
    console.error(`[Queue:${guildId}] AudioPlayer error:`, error);
    const failedChannel = state.currentItem?.textChannel;
    await cleanupCurrentAudio(state);
    state.isProcessing = false;
    state.currentItem = null;

    if (failedChannel) {
      failedChannel
        .send('Failed to play that TTS message. Skipping to the next item.')
        .catch(() => {});
    }

    void processQueue(guildId);
  });

  guildStates.set(guildId, state);
  return state;
}

async function cleanupCurrentAudio(state) {
  const stream = state.currentStream;
  const filePath = state.currentFilePath;

  state.currentStream = null;
  state.currentFilePath = null;

  if (stream && !stream.destroyed) {
    stream.destroy();
  }

  await cleanupTempFile(filePath);
}

function clearIdleTimer(state) {
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
}

function scheduleIdleDisconnect(state) {
  clearIdleTimer(state);
  const timeoutMs = getIdleTimeoutMs();
  if (timeoutMs <= 0 || !state.connection) return;

  state.idleTimer = setTimeout(() => {
    if (!state.isProcessing && state.queue.length === 0 && state.connection) {
      void leaveGuild(state.guildId);
    }
  }, timeoutMs);

  // Do not keep the Node event loop alive solely for idle voice disconnect
  if (typeof state.idleTimer.unref === 'function') {
    state.idleTimer.unref();
  }
}

/**
 * Ensures the bot has an active VoiceConnection to the requested voice channel.
 *
 * @param {import('discord.js').VoiceBasedChannel} voiceChannel
 * @returns {Promise<{ ok: boolean, reason?: string, channelId?: string }>}
 */
async function ensureVoiceConnection(voiceChannel) {
  const guildId = voiceChannel.guild.id;
  const state = getOrCreateGuildState(guildId);

  if (
    state.connection &&
    state.connection.state.status !== VoiceConnectionStatus.Destroyed
  ) {
    if (state.channelId === voiceChannel.id) {
      return { ok: true };
    }

    // If busy in another channel, avoid abruptly yanking the bot away
    if (state.isProcessing || state.queue.length > 0) {
      return {
        ok: false,
        reason: 'busy_other_channel',
        channelId: state.channelId,
      };
    }

    // Idle in another channel: cleanly destroy the old connection before moving
    try {
      state.connection.destroy();
    } catch {
      // Ignore already-destroyed errors
    }
    state.connection = null;
    state.channelId = null;
  }

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId,
    adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    selfDeaf: true,
  });

  state.connection = connection;
  state.channelId = voiceChannel.id;
  connection.subscribe(state.player);

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    // Ignore events from stale connections replaced by a newer join
    if (state.connection !== connection) return;

    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (state.connection === connection) {
        await leaveGuild(guildId);
      }
    }
  });

  connection.on(VoiceConnectionStatus.Destroyed, () => {
    if (state.connection === connection) {
      state.connection = null;
      state.channelId = null;
    }
  });

  connection.on('error', (error) => {
    console.error(`[Queue:${guildId}] VoiceConnection error:`, error);
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, VOICE_READY_TIMEOUT_MS);
    return { ok: true };
  } catch (error) {
    console.error(`[Queue:${guildId}] Voice connection failed to become ready:`, error);
    await leaveGuild(guildId);
    return { ok: false, reason: 'connection_failed' };
  }
}

/**
 * Processes the next item in a guild's FIFO speech queue.
 *
 * @param {string} guildId
 */
async function processQueue(guildId) {
  const state = guildStates.get(guildId);
  if (!state || state.isProcessing) return;

  if (state.queue.length === 0) {
    scheduleIdleDisconnect(state);
    return;
  }

  if (
    !state.connection ||
    state.connection.state.status === VoiceConnectionStatus.Destroyed
  ) {
    state.queue.length = 0;
    return;
  }

  clearIdleTimer(state);
  state.isProcessing = true;
  state.skipPending = false;

  const item = state.queue.shift();
  state.currentItem = item;
  const generation = state.generation;

  let filePath;
  let provider = 'edge';
  try {
    state.isSynthesizing = true;
    const guildConfig = getGuildSettings(guildId);
    const result = await synthesizeSpeech(item.text, {
      voiceKey: item.voiceKey,
      rate: guildConfig.rate,
      pitch: guildConfig.pitch,
    });
    filePath = result.filePath;
    provider = result.provider || 'edge';
  } catch (error) {
    state.isSynthesizing = false;
    state.isProcessing = false;
    state.currentItem = null;
    console.error(`[Queue:${guildId}] TTS synthesis failed:`, error);

    if (item.textChannel && state.generation === generation) {
      item.textChannel
        .send('Could not synthesize that message right now. Please try again.')
        .catch(() => {});
    }

    void processQueue(guildId);
    return;
  } finally {
    state.isSynthesizing = false;
  }

  // If !leave or !skip ran while Edge TTS was synthesizing, discard the temp file
  if (
    state.generation !== generation ||
    state.skipPending ||
    !state.connection ||
    state.connection.state.status === VoiceConnectionStatus.Destroyed
  ) {
    state.skipPending = false;
    state.isProcessing = false;
    state.currentItem = null;
    await cleanupTempFile(filePath);
    if (state.generation === generation && state.connection) {
      void processQueue(guildId);
    }
    return;
  }

  try {
    const stream = fs.createReadStream(filePath);
    stream.on('error', (streamError) => {
      console.error(`[Queue:${guildId}] Audio stream error:`, streamError);
    });

    state.currentFilePath = filePath;
    state.currentStream = stream;

    const resource = createAudioResource(stream, {
      inputType: StreamType.Arbitrary,
      inlineVolume: false,
    });

    console.log(`[Queue:${guildId}] Playing TTS via ${provider} (${item.voiceKey}) in channel ${state.channelId}.`);
    state.player.play(resource);
  } catch (error) {
    console.error(`[Queue:${guildId}] Failed to start audio playback:`, error);
    state.currentFilePath = filePath;
    await cleanupCurrentAudio(state);
    state.isProcessing = false;
    state.currentItem = null;
    void processQueue(guildId);
  }
}

/**
 * Joins a voice channel and starts the idle timer if the queue is empty.
 *
 * @param {import('discord.js').VoiceBasedChannel} voiceChannel
 * @returns {Promise<{ ok: boolean, reason?: string, channelId?: string }>}
 */
async function joinVoice(voiceChannel) {
  const result = await ensureVoiceConnection(voiceChannel);
  if (result.ok) {
    const state = getOrCreateGuildState(voiceChannel.guild.id);
    if (!state.isProcessing && state.queue.length === 0) {
      scheduleIdleDisconnect(state);
    }
  }
  return result;
}

/**
 * Resolves the effective voice config for a speaker (user override -> server default).
 *
 * @param {string} guildId
 * @param {string} [userId]
 * @returns {object}
 */
function resolveSpeakerVoice(guildId, userId) {
  if (userId) {
    const userKey = getUserVoiceKey(guildId, userId);
    const userVoice = getVoiceConfig(userKey);
    if (userVoice) return userVoice;
  }
  return getGuildVoice(guildId);
}

/**
 * Joins the voice channel if needed and pushes a TTS item onto the FIFO queue.
 *
 * @param {object} params
 * @param {import('discord.js').VoiceBasedChannel} params.voiceChannel
 * @param {import('discord.js').TextBasedChannel} params.textChannel
 * @param {string} params.text
 * @param {string} params.authorTag
 * @param {string} [params.authorId]
 * @returns {Promise<{ ok: boolean, reason?: string, channelId?: string, position?: number, voice?: object }>}
 */
async function enqueueSpeech({ voiceChannel, textChannel, text, authorTag, authorId }) {
  const joinResult = await ensureVoiceConnection(voiceChannel);
  if (!joinResult.ok) {
    return joinResult;
  }

  const guildId = voiceChannel.guild.id;
  const state = getOrCreateGuildState(guildId);
  clearIdleTimer(state);

  const voice = resolveSpeakerVoice(guildId, authorId);

  state.queue.push({
    text,
    voiceKey: voice.key,
    authorTag,
    channelId: voiceChannel.id,
    textChannel,
  });

  const position = state.queue.length + (state.isProcessing ? 1 : 0);
  void processQueue(guildId);

  return {
    ok: true,
    position,
    voice,
  };
}

/**
 * Sets the active Indian neural voice for a guild (persisted).
 *
 * @param {string} guildId
 * @param {string} voiceKey
 * @returns {object | null} The resolved voice config, or null if invalid
 */
function setGuildVoice(guildId, voiceKey) {
  const voice = getVoiceConfig(voiceKey);
  if (!voice) return null;

  const state = getOrCreateGuildState(guildId);
  state.voiceKey = voice.key;
  updateGuildSettings(guildId, { voiceKey: voice.key });
  return voice;
}

/**
 * Sets (or clears) a personal voice override for a user in a guild.
 *
 * @param {string} guildId
 * @param {string} userId
 * @param {string | null} voiceKey
 * @returns {object | null}
 */
function setUserVoice(guildId, userId, voiceKey) {
  if (!voiceKey) {
    setUserVoiceKey(guildId, userId, null);
    return null;
  }
  const voice = getVoiceConfig(voiceKey);
  if (!voice) return null;

  setUserVoiceKey(guildId, userId, voice.key);
  return voice;
}

/**
 * Gets the active voice configuration for a guild.
 *
 * @param {string} guildId
 * @returns {object}
 */
function getGuildVoice(guildId) {
  const state = guildStates.get(guildId);
  const persistedKey = getGuildSettings(guildId).voiceKey;
  const key = state?.voiceKey || persistedKey || getDefaultVoiceKey();
  return getVoiceConfig(key) || getVoiceConfig(getDefaultVoiceKey());
}

/**
 * Returns effective TTS settings for a guild.
 *
 * @param {string} guildId
 * @returns {{ voice: object, setupChannelId: string | null, announceAuthor: boolean, rate: string, pitch: string }}
 */
function getGuildTtsSettings(guildId) {
  const saved = getGuildSettings(guildId);
  const envProsody = getProsodyConfig();
  return {
    voice: getGuildVoice(guildId),
    setupChannelId: saved.setupChannelId || null,
    announceAuthor: Boolean(saved.announceAuthor),
    rate: saved.rate || envProsody.rate,
    pitch: saved.pitch || envProsody.pitch,
  };
}

/**
 * Updates persisted guild TTS settings.
 *
 * @param {string} guildId
 * @param {object} patch
 * @returns {object}
 */
function updateGuildTtsSettings(guildId, patch) {
  updateGuildSettings(guildId, patch);
  return getGuildTtsSettings(guildId);
}

/**
 * Skips the currently playing (or synthesizing) TTS message and advances the queue.
 *
 * @param {string} guildId
 * @returns {{ skipped: boolean, remaining: number }}
 */
function skipCurrent(guildId) {
  const state = guildStates.get(guildId);
  if (!state || (!state.isProcessing && state.player.state.status === AudioPlayerStatus.Idle)) {
    return { skipped: false, remaining: 0 };
  }

  const remaining = state.queue.length;

  if (state.isSynthesizing) {
    state.skipPending = true;
    return { skipped: true, remaining };
  }

  state.player.stop(true);
  return { skipped: true, remaining };
}

async function clearPendingQueue(state) {
  const hadActive = Boolean(
    state.isProcessing ||
      state.queue.length > 0 ||
      state.player.state.status !== AudioPlayerStatus.Idle
  );
  const clearedCount = state.queue.length;

  state.generation += 1;
  state.skipPending = false;
  state.queue.length = 0;
  state.isProcessing = false;
  state.currentItem = null;

  try {
    state.player.stop(true);
  } catch {
    // Ignore stop errors during teardown
  }

  await cleanupCurrentAudio(state);
  return { hadActive, clearedCount };
}

/**
 * Stops current speech and clears the queue without disconnecting from voice.
 *
 * @param {string} guildId
 * @returns {Promise<{ stopped: boolean, clearedCount: number }>}
 */
async function stopPlayback(guildId) {
  const state = guildStates.get(guildId);
  if (!state) {
    return { stopped: false, clearedCount: 0 };
  }

  const { hadActive, clearedCount } = await clearPendingQueue(state);
  if (state.connection && state.connection.state.status !== VoiceConnectionStatus.Destroyed) {
    scheduleIdleDisconnect(state);
  }

  return { stopped: hadActive, clearedCount };
}

/**
 * Clears the guild queue, cleans up any active temp audio file, and disconnects from voice.
 *
 * @param {string} guildId
 * @returns {Promise<{ wasConnected: boolean, clearedCount: number }>}
 */
async function leaveGuild(guildId) {
  const state = guildStates.get(guildId);
  if (!state) {
    return { wasConnected: false, clearedCount: 0 };
  }

  clearIdleTimer(state);
  const wasConnected = Boolean(
    state.connection && state.connection.state.status !== VoiceConnectionStatus.Destroyed
  );

  const { clearedCount } = await clearPendingQueue(state);

  if (state.connection) {
    const conn = state.connection;
    state.connection = null;
    state.channelId = null;
    try {
      if (conn.state.status !== VoiceConnectionStatus.Destroyed) {
        conn.destroy();
      }
    } catch {
      // Ignore already-destroyed errors
    }
  }

  return { wasConnected, clearedCount };
}

/**
 * Disconnects from all voice channels and deletes all active temporary audio files.
 *
 * @returns {Promise<void>}
 */
async function shutdownAll() {
  const guildIds = Array.from(guildStates.keys());
  await Promise.all(guildIds.map((guildId) => leaveGuild(guildId)));
}

/**
 * Returns the voice channel ID the bot is currently connected to in a guild, if any.
 *
 * @param {string} guildId
 * @returns {string | null}
 */
function getConnectedChannelId(guildId) {
  const state = guildStates.get(guildId);
  if (!state?.connection || state.connection.state.status === VoiceConnectionStatus.Destroyed) {
    return null;
  }
  return state.channelId;
}

module.exports = {
  joinVoice,
  enqueueSpeech,
  setGuildVoice,
  setUserVoice,
  getGuildVoice,
  resolveSpeakerVoice,
  getGuildTtsSettings,
  updateGuildTtsSettings,
  skipCurrent,
  stopPlayback,
  leaveGuild,
  shutdownAll,
  getConnectedChannelId,
};
