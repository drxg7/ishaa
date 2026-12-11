'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SETTINGS_DIR = path.join(process.cwd(), 'data');
const SETTINGS_FILE = path.join(SETTINGS_DIR, 'settings.json');

let store = {
  guilds: {},
  users: {},
};

function loadSettings() {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) {
      return;
    }
    const raw = fs.readFileSync(SETTINGS_FILE, 'utf8');
    if (!raw.trim()) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      store = {
        guilds: parsed.guilds && typeof parsed.guilds === 'object' ? parsed.guilds : {},
        users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
      };
    }
  } catch (error) {
    console.error('[Settings] Failed to load settings.json, starting fresh:', error.message);
  }
}

function saveSettings() {
  try {
    fs.mkdirSync(SETTINGS_DIR, { recursive: true });
    const tempFile = `${SETTINGS_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tempFile, SETTINGS_FILE);
  } catch (error) {
    console.error('[Settings] Failed to persist settings.json:', error.message);
  }
}

loadSettings();

function getGuildSettings(guildId) {
  if (!store.guilds[guildId]) {
    store.guilds[guildId] = {};
  }
  return store.guilds[guildId];
}

function updateGuildSettings(guildId, patch) {
  const current = getGuildSettings(guildId);
  Object.assign(current, patch);
  saveSettings();
  return current;
}

function getUserVoiceKey(guildId, userId) {
  return store.users[`${guildId}:${userId}`]?.voiceKey || null;
}

function setUserVoiceKey(guildId, userId, voiceKey) {
  const key = `${guildId}:${userId}`;
  if (!voiceKey) {
    delete store.users[key];
  } else {
    store.users[key] = { voiceKey };
  }
  saveSettings();
}

module.exports = {
  getGuildSettings,
  updateGuildSettings,
  getUserVoiceKey,
  setUserVoiceKey,
};
