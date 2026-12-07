---
name: opensenses
description: Use Mac Senses (OpenSenses / abstraKt Senses) MCP tools to inspect local cameras (Agent Eyes), screens, dictations, meetings, clipboard, files, and Shared Ear utterances. Load whenever seeing a connected webcam, checking what is on the user's desk or screen, or pulling recent local voice/meeting context would help.
---

# Mac Senses (OpenSenses / Agent Eyes)

Use the local Mac Senses MCP server whenever visual context from a webcam or screen, or local voice/meeting/clipboard context, helps answer the user's request.

## Cameras (Agent Eyes)

Users can enable one or more local webcams (MacBook built-in camera, USB webcam, Desk View, or iPhone Continuity Camera), give each a short alias and description (`notes`), and flip a global privacy switch at any time.

### Workflow

1. **Discover first:** Call `list_cameras` before snapping so you know whether Cameras are enabled, which aliases exist, what each camera points at (`notes`), and which ones are currently `online`.
2. **Snap with intent:** Call `capture_camera` with:
   - `source`: the matching alias (e.g. `"desk"`, `"bench"`, `"macbook"`). Omit only when a single camera or default source is configured.
   - `reason`: a concise human-readable reason (for example `"Checking breadboard wiring"` or `"Reading serial number label"`). This flashes on the user's HUD pill and is recorded in the capture log.
3. **Every snapshot is archived:** `capture_camera` saves the JPEG permanently to the local captures folder and returns both the saved `path` and the inline JPEG image.
4. **Look back anytime:** Call `recent_camera_captures` (optionally filtered by `source`) to review earlier shots from the work log without taking a new picture.

### Privacy rules

- **Never retry in a loop if Cameras are off.** If `list_cameras` or `capture_camera` reports `privacyBlocked: true` or that Cameras are turned off, tell the user once that they can flip Cameras on from the menu bar icon or Settings.
- **Never assume a fallback camera.** If a named camera (for example `"desk"`) is unplugged, report that it is offline rather than snapping a different camera unless the user asks.
- **Keep captures purposeful.** Snap when seeing the physical object, workspace, label, whiteboard, or hardware state actually moves the task forward.

## Other Mac Senses tools

- **Screens:** `list_displays`, `capture_screen`, `get_frontmost_app`
- **Voice & Meetings:** `recent_dictations`, `search_dictations`, `start_meeting_recording`, `stop_meeting_recording`, `list_meetings`, `read_meeting`, `search_meetings`, `ambient_ear_recent`
- **Files, Clipboard & Dictionary:** `search_files`, `clipboard_history`, `manage_dictionary`, `opensenses_status`
