# Contributing to OpenSenses

## Prerequisites

- macOS 14.2+ with Xcode Command Line Tools (`xcode-select --install`)
- Node.js 20+

## Development Setup

```bash
npm install
npm run build:native
npm run verify
```

`npm run verify` compiles both Swift helpers, runs the public hygiene check (`scripts/check-public.mjs`), generates neutral synthetic audio fixtures locally, and executes all unit, MCP, speech, and meeting tests.

Speech and meeting transcription tests automatically run when the Parakeet TDT 0.6B v2 int8 model is present in `~/Library/Application Support/OpenSenses/models/parakeet-tdt-0.6b-v2-int8` (or via `OPENSENSES_PARAKEET_DIR`), and skip cleanly otherwise.

## Repository Layout

- `native/helper/` - Swift helper (`opensenses-helper`): microphone capture, Fn/Carbon hotkeys, clipboard-safe paster, TCC probes, display and frontmost app queries.
- `native/recorder/` - Swift 2-channel Core Audio meeting recorder (`opensenses-recorder`).
- `src/daemon/` - Background Electron `utilityProcess` for speech recognition, dictation state machine, Shared Ear, custom wake word, dictionary, history, and meeting transcription.
- `src/main/` - Main-process modules: coordinator, config, Keychain secrets, Parakeet model downloader, permissions, screen capture, optional BYOK AI client, tray, windows, and Unix-socket bridge server.
- `src/palette/` - Pure-Node Command Palette search engine, calculator, System Settings panes, Spotlight search, and clipboard history.
- `src/mcp/` & `bin/opensenses-mcp.js` - Zero-dependency MCP stdio shim and tool definitions.
- `src/renderer/` - HTML/CSS/JS views for the Command Palette, HUD pill, and Settings window.
- `scripts/` & `packaging/` - Native build, app packaging, notarized DMG release, Homebrew Cask formula, and hygiene scanner.

## Guidelines

- Never commit compiled binaries under `native/bin/`, generated `.wav` fixtures, API keys, or personal paths.
- Keep all local senses working 100% offline without requiring an AI provider.
- Run `npm run verify` before opening a pull request.
