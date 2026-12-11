# Ishaa TTS Bot

A production-ready Node.js Discord TTS bot for **Ishaa**, powered by Microsoft Edge Neural Indian voices (`node-edge-tts`), `discord.js` v14, and `@discordjs/voice`. No paid TTS API keys required.

## Features

- **Muted User Auto-TTS (`AUTO_TTS_USER_ID`)**: Automatically joins and speaks any message typed by configured user IDs (default: `1577041708292513868`) whenever they are muted in a voice channel (requires **Message Content Intent** enabled in the Discord Developer Portal; automatically falls back to Slash Commands if disabled).
- **Mention Auto-Reply (`MENTION_REPLY_USER_ID`)**: Automatically replies with `"Padhai Karne Do Yaarw"` whenever someone tags `1577041708292513868` in chat.
- **Slash Commands by Default**: `/join`, `/say`, `/setup`, `/voice`, `/settings`, `/skip`, `/stop`, `/leave`, and `/ttshelp` work out of the box with no privileged intents required.
- **Auto-Read TTS Channel (`/setup` + `/join`)**: Designate a dedicated text channel where messages typed by members in the voice channel are automatically read aloud (requires **Message Content Intent** + `ENABLE_MESSAGE_CONTENT=true`). Start ignored chat messages with `//` or `;`.
- **Per-User & Per-Server Voices (`/voice`)**: Each user in voice can choose their own personal Indian neural voice (`scope: personal`) or fall back to the server default (`scope: server`).
- **Speaker Announcements & Live Prosody (`/settings`)**: Toggle `"<DisplayName> says, ..."` announcements and tune speech `rate` (`+5%`, `-10%`, `default`) and `pitch` (`+2Hz`, `-2Hz`, `default`) per server.
- **Persistent Settings**: Server and personal preferences are saved automatically in `data/settings.json`.
- **Natural Indian Neural Voices**:
  - `neerja` → `en-IN-NeerjaNeural` (Default, natural Indian English female)
  - `prabhat` → `en-IN-PrabhatNeural` (Natural Indian English male)
  - `swara` → `hi-IN-SwaraNeural` (Natural Hindi/Hinglish female)
  - `madhur` → `hi-IN-MadhurNeural` (Natural Hindi/Hinglish male)
- **Conversational Text Cleanup**:
  - Expands common chat abbreviations (`btw` → `by the way`, `idk` → `I don't know`, `rn` → `right now`, `tbh` → `to be honest`, etc.) before synthesis.
  - Strips URLs and custom Discord emojis (`<:name:id>` / `<a:name:id>`).
  - Resolves user, role, and channel mentions into readable names instead of raw IDs.
- **Per-Server FIFO Queue & Cleanup**:
  - Independent audio player and FIFO speech queue per guild.
  - Automatic deletion of temporary MP3 files in `os.tmpdir()` after playback, skip, stop, error, or shutdown.
  - Auto-disconnects when the voice channel becomes empty or after idle timeout.

## Commands

| Slash Command | Prefix (Optional) | Description |
| --- | --- | --- |
| `/join` | `!join` | Joins your current voice channel |
| `/say <text>` | `!say <text>` | Joins voice if needed, queues the message, and plays it |
| `/setup [channel] [clear]` | `!setup [#channel\|clear]` | Views, sets, or clears the auto-read TTS text channel |
| `/voice [name] [scope]` | `!voice [name] [personal]` | Views or changes the server or your personal Indian neural voice |
| `/settings [announce] [rate] [pitch]` | `!settings` | Views or tunes speaker announcements, speed, and pitch |
| `/skip` | `!skip` | Skips the currently playing TTS message |
| `/stop` | `!stop` | Stops playback and clears the queue without disconnecting |
| `/leave` | `!leave` | Clears the queue and disconnects from the voice channel |
| `/ttshelp` | `!ttshelp` | Sends a dark-themed embed listing commands, voices, and server config |

## Setup

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Configure environment**:
   ```bash
   cp .env.example .env
   ```
   Edit `.env` and set `DISCORD_TOKEN` to your bot token.

3. **Invite the Bot**:
   - In the Discord Developer Portal → **OAuth2 → URL Generator**, select `bot` and `applications.commands`.
   - Grant permissions: `View Channels`, `Send Messages`, `Embed Links`, `Add Reactions`, `Connect`, and `Speak`.
   - *(Optional)* Enable **Message Content Intent** under **Bot → Privileged Gateway Intents** and set `ENABLE_MESSAGE_CONTENT=true` in `.env` if you want `/setup` auto-read channels or `!` prefix commands.

4. **Run the bot**:
   ```bash
   npm start
   ```
   Or via root entrypoint (used by Wispbyte / Pterodactyl):
   ```bash
   node index.js
   ```

## Project Structure

- `index.js` — Root entrypoint shim for hosting panels (delegates to `src/index.js`)
- `src/index.js` — Discord client, Slash Command registration & router, optional prefix/auto-read router, and clean shutdown handlers
- `src/tts.js` — Edge Neural TTS synthesis, prosody validation, text cleanup, and temp MP3 removal
- `src/queue.js` — Per-guild voice connection, `AudioPlayer`, FIFO speech queue, and voice/settings integration
- `src/settings.js` — Persistent JSON store (`data/settings.json`) for guild and personal user preferences
- `.env.example` — Sample environment configuration
