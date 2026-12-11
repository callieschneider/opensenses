# OpenSenses

Local macOS dictation, 2-channel meeting recording, command palette, shared ambient ear, custom wake word, and an MCP server in one menu bar app.

Every local sense works offline on your Mac with zero accounts, zero telemetry, and zero AI API keys.

## What is included

- **Offline Voice Dictation (Fn push-to-talk + double-tap hands-free):** Runs Silero VAD and NVIDIA Parakeet TDT 0.6B v2 (int8) on-device with progressive 200 ms streaming, semantic incomplete-clause pause holding, and multi-chunk stitching so pauses never drop spurious periods or break sentence capitalization. Supports rapid back-to-back FIFO queueing, clipboard-preserving paste, retryable failed-clip recovery, macOS Accessibility focused-field detection for numeric and code inputs (reading field metadata only, never input values), and deterministic offline formatting (numbers, dollar/cent pricing, compact units, fillers, stutters, spoken punctuation, and custom dictionary aliases).
- **2-Channel Meeting Recorder (macOS 14.2+):** Captures your microphone and macOS system audio simultaneously via a Core Audio Process Tap (no virtual audio driver required), syncs WAV headers every two seconds for crash safety, and transcribes offline into timestamped Markdown (`Me` vs `Others`) with speaker-bleed echo filtering.
- **Command Palette (Cmd+Space):** Multi-display panel with secondary-screen echoes, app launcher, System Settings panes, macOS actions, inline calculator and unit converter, local clipboard history (250 text entries + 30 images, secrets filtered), macOS Spotlight file search, `/sh` inline shell runner, `/meetings` and `/dictations` search, and screen snipping.
- **Built-in Shared Ear & Zero-Training Wake Word:** Keeps one shared local ambient transcription stream open, logs both ambient utterances and dictations to `ear.log`, and broadcasts over a `0600` Unix socket (`ear.sock`) with cooperative mic-focus tracking. Type any custom wake phrase in Settings (for example `hey computer` or `ok senses`); matched phonetically with zero ML training.
- **Background MCP Server:** Exposes 19 zero-AI local Mac tools to Claude Desktop, Cursor, OpenCode, Claude Code, and other MCP clients over one token-gated `0600` Unix socket (`bridge.sock`) so connected agents share one warm speech model instead of duplicating RAM.
- **Multi-Camera Agent Eyes:** Enable and name any attached macOS camera (built-in MacBook cam, USB webcams, Desk View, or Continuity Camera) with a global privacy switch. Agents discover enabled aliases with `list_cameras`, snap on demand with `capture_camera` (flashing the HUD pill + green camera LED, archiving captures per your Logs & Retention policy), and review past shots via `recent_camera_captures`. Bundled agent skill at `skills/opensenses/SKILL.md`.
- **Optional BYOK AI:** Leave AI set to `None` to stay 100% offline. If you want inline Command Palette Q&A, Snip-and-Ask, Look-at-Screens, or context-aware dictionary disambiguation, add your own OpenRouter API key (stored encrypted in macOS Keychain via Electron `safeStorage`) or point at local Ollama / LM Studio.

## Requirements

- macOS 14.2 (Sonoma) or later (Apple Silicon recommended; Intel supported)
- ~700 MB free disk space for the first-run Parakeet speech model download (SHA256 verified)

## Install

### Download Release DMG

Download the signed and notarized `.dmg` from GitHub Releases and drag **OpenSenses.app** into `/Applications`.

### Homebrew Cask

```bash
brew tap callieschneider/tap
brew install --cask opensenses
```

### Build from Source

```bash
git clone https://github.com/callieschneider/opensenses.git
cd opensenses
npm install
npm run install-app
```

For development without packaging:

```bash
npm start
```

## Connecting MCP Clients

Launch **OpenSenses.app**, open **Settings -> MCP Server**, and click **Copy MCP Config JSON** (or run `opensenses-mcp --print-config`). Paste the snippet into Claude Desktop, Cursor, OpenCode, or Claude Code:

```json
{
  "mcpServers": {
    "opensenses": {
      "command": "/Applications/OpenSenses.app/Contents/MacOS/OpenSenses",
      "args": [
        "/Applications/OpenSenses.app/Contents/Resources/app.asar.unpacked/bin/opensenses-mcp.js"
      ],
      "env": {
        "ELECTRON_RUN_AS_NODE": "1"
      }
    }
  }
}
```

### Exposed MCP Tools (Zero AI Required)

| Tool | Description |
| --- | --- |
| `opensenses_status` | Model state, macOS permissions, hotkeys, recording and Shared Ear status |
| `recent_dictations` | Recent local voice dictations |
| `search_dictations` | Keyword search over local dictation history |
| `start_meeting_recording` | Start 2-channel mic + system audio capture |
| `stop_meeting_recording` | Stop capture and start offline transcription |
| `list_meetings` | List recorded meetings with duration and transcript status |
| `read_meeting` | Read a meeting's Markdown transcript by ID |
| `search_meetings` | Search across all local meeting transcripts |
| `list_displays` | List connected macOS displays and bounds |
| `capture_screen` | Capture one or all displays as JPEG image content blocks |
| `get_frontmost_app` | Frontmost application name, bundle ID, and PID |
| `clipboard_history` | Read or filter local clipboard history (secrets excluded) |
| `search_files` | macOS Spotlight (`mdfind`) file search (sensitive paths filtered) |
| `manage_dictionary` | List, add/update, or remove custom dictation terms |
| `ambient_ear_recent` | Recent utterances from the opt-in Shared Ear (empty when off) |
| `camera_status` | Camera privacy switch, permission, and enabled source counts |
| `list_cameras` | List user-enabled named webcams, notes, and live online state |
| `capture_camera` | Capture a still JPEG from an enabled named camera (archived locally) |
| `recent_camera_captures` | Browse the permanent local archive of camera snapshots |

## Shared Ear Socket Protocol

When **Shared Ear** is enabled in Settings, OpenSenses listens on `~/Library/Application Support/OpenSenses/ear.sock` (mode `0600`) using newline-delimited JSON:

- **Daemon to subscriber:**
  - `{"type":"utterance","text":"...","focus":["app"],"durationSec":1.8,"at":"..."}`
  - `{"type":"focus","app":"other-app","state":"held","apps":["other-app"]}`
- **Subscriber to daemon:**
  - `{"type":"focus","app":"your-app","state":"held"|"released"}`

Quick test from Terminal while Shared Ear is enabled:

```bash
nc -U "$HOME/Library/Application Support/OpenSenses/ear.sock"
```

## Privacy & Permissions

- Permissions are requested lazily only when you enable or trigger a sense: Microphone, Accessibility (Fn push-to-talk + auto-paste), Camera (Agent Eyes), Screen Recording (Snip / `capture_screen`), and System Audio Recording (2-channel meetings).
- Every sense can be toggled on or off individually from the menu bar or Settings, and local logs and camera captures follow your chosen **Logs & Retention** policy (`infinite`, custom number of days, or `ephemeral` handoff-only).
- Agents can only see and capture webcams you explicitly enable and name in Settings; unplugged cameras fail cleanly and never silently fall back to another camera. Every snapshot flashes the HUD pill and is archived locally.
- No audio, screenshots, clipboard entries, or transcripts leave your Mac unless you configure an optional cloud AI provider in Settings and invoke an AI action.
- API keys are encrypted with macOS Keychain via Electron `safeStorage` and never written in plaintext.

## Signing & Notarized Release Builds

Maintainers with an Apple Developer ID certificate can produce a signed, notarized `.dmg` and SHA256 for Homebrew Cask. Notarization accepts an App Store Connect API key (App Store Connect, Users and Access, Integrations), which works without a keychain prompt:

```bash
APPLE_SIGN_IDENTITY="Developer ID Application: Your Name (YOURTEAMID)" \
APPLE_NOTARY_KEY="/secure/path/AuthKey_KEYID.p8" \
APPLE_NOTARY_KEY_ID="KEYID" \
APPLE_NOTARY_ISSUER="issuer-uuid" \
npm run release:dmg
```

The script signs the app with the Hardened Runtime, notarizes and staples the app bundle, then packages, notarizes, and staples the disk image. To keep signing unattended when the identity lives in a dedicated keychain, also set `OPENSENSES_SIGNING_KEYCHAIN` and `OPENSENSES_SIGNING_KEYCHAIN_PASS_FILE`.

Update `packaging/homebrew/opensenses.rb` with the printed version and SHA256.

## License & Third-Party Notices

OpenSenses is source-available under the **PolyForm Noncommercial License 1.0.0** (`LICENSE`). You may use, study, modify, and redistribute it for personal, educational, research, and other noncommercial purposes. Commercial use and reselling are not permitted under this license.

Third-party software and speech model attributions (sherpa-onnx Apache-2.0, Silero VAD MIT, NVIDIA Parakeet TDT CC-BY-4.0, Electron MIT) are listed in `NOTICE`.
