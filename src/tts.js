'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EdgeTTS } = require('node-edge-tts');

const VOICES = Object.freeze({
  neerja: {
    key: 'neerja',
    name: 'en-IN-NeerjaNeural',
    lang: 'en-IN',
    label: 'Neerja (Indian English • Female)',
    description: 'Default, natural Indian English female',
  },
  prabhat: {
    key: 'prabhat',
    name: 'en-IN-PrabhatNeural',
    lang: 'en-IN',
    label: 'Prabhat (Indian English • Male)',
    description: 'Natural Indian English male',
  },
  swara: {
    key: 'swara',
    name: 'hi-IN-SwaraNeural',
    lang: 'hi-IN',
    label: 'Swara (Hindi / Hinglish • Female)',
    description: 'Natural Hindi/Hinglish female',
  },
  madhur: {
    key: 'madhur',
    name: 'hi-IN-MadhurNeural',
    lang: 'hi-IN',
    label: 'Madhur (Hindi / Hinglish • Male)',
    description: 'Natural Hindi/Hinglish male',
  },
});

const DEFAULT_VOICE_KEY = 'neerja';

const ABBREVIATIONS = Object.freeze({
  btw: 'by the way',
  idk: "I don't know",
  rn: 'right now',
  tbh: 'to be honest',
  imo: 'in my opinion',
  imho: 'in my humble opinion',
  ngl: 'not gonna lie',
  brb: 'be right back',
  gtg: 'got to go',
  g2g: 'got to go',
  omw: 'on my way',
  afaik: 'as far as I know',
  fyi: 'for your information',
  irl: 'in real life',
  smh: 'shaking my head',
  ikr: 'I know right',
  nvm: 'never mind',
  np: 'no problem',
  ty: 'thank you',
  tysm: 'thank you so much',
  yw: "you're welcome",
  pls: 'please',
  plz: 'please',
  thx: 'thanks',
  omg: 'oh my god',
  wth: 'what the heck',
  jk: 'just kidding',
  atm: 'at the moment',
  afk: 'away from keyboard',
  gg: 'good game',
  glhf: 'good luck have fun',
  dm: 'direct message',
  vc: 'voice channel',
  asap: 'as soon as possible',
  lol: 'haha',
  lmao: 'haha',
  rofl: 'haha',
  cuz: 'because',
  bcz: 'because',
  bc: 'because',
  u: 'you',
  ur: 'your',
  r: 'are',
  msg: 'message',
  prob: 'probably',
  fr: 'for real',
  wdym: 'what do you mean',
  wyd: 'what are you doing',
  hru: 'how are you',
  gm: 'good morning',
  gn: 'good night',
  tc: 'take care',
  sry: 'sorry',
  dw: "don't worry",
  mb: 'my bad',
  ofc: 'of course',
  eta: 'estimated time of arrival',
  tmi: 'too much information',
});

const ABBREVIATION_PATTERN = new RegExp(
  `(?<=^|[\\s,!?("'])(${Object.keys(ABBREVIATIONS).join('|')})(?=$|[\\s.,!?;:)"'])`,
  'gi'
);

/**
 * Resolves a voice key (case-insensitive) to its voice metadata.
 * Returns null if the key is not recognized.
 *
 * @param {string} voiceKey
 * @returns {object | null}
 */
function getVoiceConfig(voiceKey) {
  if (!voiceKey || typeof voiceKey !== 'string') {
    return null;
  }
  return VOICES[voiceKey.trim().toLowerCase()] || null;
}

/**
 * Returns the configured default voice key from env or falls back to 'neerja'.
 *
 * @returns {string}
 */
function getDefaultVoiceKey() {
  const configured = process.env.DEFAULT_VOICE?.trim().toLowerCase();
  return configured && VOICES[configured] ? configured : DEFAULT_VOICE_KEY;
}

/**
 * Expands common chat abbreviations into natural spoken words.
 *
 * @param {string} text
 * @returns {string}
 */
function normalizeAbbreviations(text) {
  return text
    .replace(/(?<=^|[\s,!?("'])w\/o(?=$|[\s.,!?;:)"'])/gi, 'without')
    .replace(/(?<=^|[\s,!?("'])w\/(?=$|[\s.,!?;:)"'])/gi, 'with')
    .replace(ABBREVIATION_PATTERN, (match) => ABBREVIATIONS[match.toLowerCase()] || match);
}

/**
 * Cleans Discord-specific syntax (URLs, custom emojis, mentions, markdown)
 * and normalizes abbreviations for natural neural speech synthesis.
 *
 * @param {string} rawText
 * @param {object} [resolvers]
 * @param {(id: string) => string | undefined} [resolvers.resolveUser]
 * @param {(id: string) => string | undefined} [resolvers.resolveRole]
 * @param {(id: string) => string | undefined} [resolvers.resolveChannel]
 * @returns {string}
 */
function prepareSpeechText(rawText, resolvers = {}) {
  if (!rawText || typeof rawText !== 'string') {
    return '';
  }

  const { resolveUser, resolveRole, resolveChannel } = resolvers;

  let text = rawText
    // Strip URLs so the voice doesn't read raw links aloud
    .replace(/https?:\/\/[^\s<>]+/gi, ' ')
    .replace(/\bwww\.[^\s<>]+/gi, ' ')
    // Strip custom static and animated Discord emojis
    .replace(/<a?:\w+:\d+>/g, ' ')
    // Convert user, role, and channel mentions into readable names
    .replace(/<@!?(\d+)>/g, (_, id) => resolveUser?.(id) || 'someone')
    .replace(/<@&(\d+)>/g, (_, id) => resolveRole?.(id) || 'a role')
    .replace(/<#(\d+)>/g, (_, id) => resolveChannel?.(id) || 'a channel')
    // Clean @everyone and @here
    .replace(/@(everyone|here)/gi, '$1')
    // Remove Discord markdown wrappers while preserving text
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\|\|([^|]*)\|\|/g, '$1')
    .replace(/(\*\*|__|~~|\*|_)/g, '')
    .replace(/^\s*>\s?/gm, '');

  text = normalizeAbbreviations(text);

  return text
    .replace(/([!?.,])\1{2,}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const RATE_PATTERN = /^(default|x-slow|slow|medium|fast|x-fast|[+-]?\d{1,3}(\.\d+)?%)$/i;
const PITCH_PATTERN = /^(default|x-low|low|medium|high|x-high|[+-]?\d{1,3}(\.\d+)?(Hz|st|%))$/i;

/**
 * Validates and normalizes an SSML prosody rate value.
 *
 * @param {string} value
 * @returns {string | null}
 */
function validateProsodyRate(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  return RATE_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Validates and normalizes an SSML prosody pitch value.
 *
 * @param {string} value
 * @returns {string | null}
 */
function validateProsodyPitch(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  return PITCH_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Reads prosody tuning settings from environment variables.
 *
 * @returns {{ rate: string, pitch: string, timeout: number }}
 */
function getProsodyConfig() {
  const rate = validateProsodyRate(process.env.TTS_RATE) || 'default';
  const pitch = validateProsodyPitch(process.env.TTS_PITCH) || 'default';
  const parsedTimeout = Number.parseInt(process.env.TTS_TIMEOUT_MS || '15000', 10);
  const timeout = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 15000;

  return { rate, pitch, timeout };
}

/**
 * Safely deletes a temporary audio file, ignoring missing-file errors.
 *
 * @param {string | null | undefined} filePath
 * @returns {Promise<void>}
 */
async function cleanupTempFile(filePath) {
  if (!filePath) return;

  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.error(`[TTS] Failed to delete temp file ${filePath}:`, error.message);
    }
  }
}

const EDGE_MAX_ATTEMPTS = 2;
const GOOGLE_TTS_CHUNK_LIMIT = 180;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function splitTextForGoogleTts(text, maxLen = GOOGLE_TTS_CHUNK_LIMIT) {
  const chunks = [];
  let remaining = text.trim();

  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf('. ', maxLen);
    if (splitIdx < maxLen * 0.4) {
      splitIdx = remaining.lastIndexOf(' ', maxLen);
    }
    if (splitIdx <= 0) {
      splitIdx = maxLen;
    }

    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

async function synthesizeWithEdgeTts(text, voice, { rate, pitch, timeout }, filePath) {
  let lastError;

  for (let attempt = 1; attempt <= EDGE_MAX_ATTEMPTS; attempt += 1) {
    const tts = new EdgeTTS({
      voice: voice.name,
      lang: voice.lang,
      outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
      rate,
      pitch,
      timeout,
    });

    try {
      await tts.ttsPromise(text, filePath);
      const stats = await fs.promises.stat(filePath);
      if (!stats.size) {
        throw new Error('Edge TTS produced an empty audio file.');
      }
      return;
    } catch (error) {
      lastError = error;
      await cleanupTempFile(filePath);
      if (attempt < EDGE_MAX_ATTEMPTS) {
        const jitterMs = 700 + Math.floor(Math.random() * 500);
        await delay(jitterMs);
      }
    }
  }

  throw lastError;
}

async function synthesizeWithGoogleTts(text, lang, filePath, timeout) {
  const tl = lang && lang.startsWith('hi') ? 'hi' : 'en-IN';
  const chunks = splitTextForGoogleTts(text);
  const buffers = [];

  for (const chunk of chunks) {
    const url =
      'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=' +
      encodeURIComponent(tl) +
      '&q=' +
      encodeURIComponent(chunk);

    const response = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(timeout),
    });

    if (!response.ok) {
      throw new Error(`Google TTS fallback failed with HTTP ${response.status}`);
    }

    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > 0) {
      buffers.push(buf);
    }
  }

  if (buffers.length === 0) {
    throw new Error('Google TTS fallback produced empty audio.');
  }

  await fs.promises.writeFile(filePath, Buffer.concat(buffers));
}

/**
 * Synthesizes spoken audio to a temporary MP3 file in os.tmpdir() using Microsoft Edge Neural voices,
 * with automatic retry and Google Indian TTS fallback if Edge TTS rate-limits (429).
 * Always deletes the temp file if synthesis fails.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {string} [options.voiceKey]
 * @param {string} [options.rate]
 * @param {string} [options.pitch]
 * @returns {Promise<{ filePath: string, voice: object, provider: 'edge' | 'google' }>}
 */
async function synthesizeSpeech(text, options = {}) {
  const cleaned = text?.trim();
  if (!cleaned) {
    throw new Error('Cannot synthesize empty text.');
  }

  const voice = getVoiceConfig(options.voiceKey) || VOICES[getDefaultVoiceKey()];
  const envProsody = getProsodyConfig();
  const rate = validateProsodyRate(options.rate) || envProsody.rate;
  const pitch = validateProsodyPitch(options.pitch) || envProsody.pitch;
  const timeout = envProsody.timeout;

  const fileName = `ishu-tts-${Date.now()}-${crypto.randomUUID()}.mp3`;
  const filePath = path.join(os.tmpdir(), fileName);

  try {
    await synthesizeWithEdgeTts(cleaned, voice, { rate, pitch, timeout }, filePath);
    return { filePath, voice, provider: 'edge' };
  } catch (edgeError) {
    console.warn(
      `[TTS] Edge TTS unavailable (${edgeError.message}); falling back to Google TTS (${voice.lang}).`
    );

    try {
      await synthesizeWithGoogleTts(cleaned, voice.lang, filePath, timeout);
      return { filePath, voice, provider: 'google' };
    } catch (fallbackError) {
      await cleanupTempFile(filePath);
      throw new Error(
        `Edge TTS failed (${edgeError.message}) and fallback failed (${fallbackError.message})`
      );
    }
  }
}

module.exports = {
  VOICES,
  DEFAULT_VOICE_KEY,
  getVoiceConfig,
  getDefaultVoiceKey,
  normalizeAbbreviations,
  prepareSpeechText,
  getProsodyConfig,
  validateProsodyRate,
  validateProsodyPitch,
  cleanupTempFile,
  synthesizeSpeech,
};
