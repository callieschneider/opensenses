// Zero-AI local MCP tool definitions exposed by OpenSenses to any MCP client
// (Claude Desktop, Cursor, OpenCode, Claude Code, etc.).

const TOOL_DEFINITIONS = [
  {
    name: "opensenses_status",
    description: "Get OpenSenses daemon status: speech model readiness, macOS TCC permissions, active dictation/meeting state, Shared Ear status, and registered hotkeys.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "recent_dictations",
    description: "Return recent voice dictations captured locally on this Mac.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max dictations to return (default 10)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_dictations",
    description: "Search local dictation history by keyword.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords to search for in dictation history." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max results (default 15)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "start_meeting_recording",
    description: "Start a local 2-channel meeting recording (microphone + macOS system audio). Transcribes offline to Markdown when stopped.",
    inputSchema: {
      type: "object",
      properties: {
        micOnly: { type: "boolean", description: "Record microphone only without system audio tap (default false)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "stop_meeting_recording",
    description: "Stop the active local meeting recording and begin offline Parakeet transcription.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_meetings",
    description: "List locally recorded meetings with timestamps, duration, and transcript status.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max meetings to return (default 25)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_meeting",
    description: "Read the Markdown transcript of a locally recorded meeting by its meeting ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Meeting ID from list_meetings (e.g. 2026-12-05T10-30-00)." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "search_meetings",
    description: "Search across all local recorded meeting transcripts by keyword.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max matching transcript lines (default 20)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "list_displays",
    description: "List active macOS displays, dimensions, and display indices.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "capture_screen",
    description: "Capture one macOS display or all connected displays as JPEG images (requires Screen Recording permission).",
    inputSchema: {
      type: "object",
      properties: {
        display: { type: "integer", minimum: 1, description: "Optional 1-based display index from list_displays. Omit to capture all displays." },
        maxWidth: { type: "integer", minimum: 400, maximum: 2400, description: "Maximum image width in pixels (default 1440)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_frontmost_app",
    description: "Return the currently focused macOS application name, bundle identifier, and PID.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "clipboard_history",
    description: "Read or search local clipboard history captured by OpenSenses (best-effort heuristic secret filter applied).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional substring filter." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max clipboard entries (default 15)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_files",
    description: "Search files on this Mac via macOS Spotlight (mdfind). Common secret paths (.ssh, .gnupg, .aws, .env, keys, keychains) are excluded by heuristic filter.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "File name or content query (at least 2 characters)." },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "Max files to return (default 10)." },
        kind: { type: "string", enum: ["all", "image"], description: "Restrict results to images or search all files." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "manage_dictionary",
    description: "List, add/update, or remove custom dictation dictionary terms used for offline alias replacement and phonetic cleanup.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "upsert", "remove"], description: "Operation to perform." },
        id: { type: "string", description: "Term ID (optional for upsert, or target for remove)." },
        canonical: { type: "string", description: "Exact desired spelling (required for upsert, or target for remove)." },
        aliases: { type: "array", items: { type: "string" }, description: "Heard misspellings or spoken aliases." },
        mode: { type: "string", enum: ["always", "context"], description: "always = offline deterministic replacement; context = AI-assisted when configured." },
        category: { type: "string", description: "Optional category label (e.g. technical, brand, person)." },
        notes: { type: "string", description: "Optional context hint." },
        muted: { type: "boolean", description: "Temporarily disable this entry without deleting it." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "ambient_ear_recent",
    description: "Return recent ambient room utterances captured by OpenSenses's opt-in Shared Ear (returns empty when Shared Ear is disabled).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max utterances to return (default 20)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "camera_status",
    description: "Check OpenSenses camera (Agent Eyes) privacy switch, macOS Camera permission, default camera alias, online count, and capture archive directory.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_cameras",
    description: "List user-enabled named webcams (built-in, USB, Continuity Camera) configured in OpenSenses with their aliases, descriptions, and live online state.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "capture_camera",
    description: "Capture a still JPEG photo from an enabled named webcam on this Mac. Saves every photo permanently to the local capture archive and returns both the saved file path and inline JPEG image. Requires Cameras to be enabled by the user.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Camera alias from list_cameras (e.g. 'desk', 'macbook'). Optional when a default or single camera is enabled." },
        reason: { type: "string", description: "Short reason why you are looking (shown on the user's HUD pill and recorded in the capture log)." },
        maxWidth: { type: "integer", minimum: 400, maximum: 2400, description: "Maximum image width in pixels (default 1600)." },
        warmupMs: { type: "integer", minimum: 0, maximum: 4000, description: "Auto-exposure settle time in milliseconds before snapping (default 650)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "recent_camera_captures",
    description: "List recent webcam snapshots saved to OpenSenses's permanent local capture log with timestamps, camera alias, reason, dimensions, and file paths.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Optional camera alias filter." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max records to return (default 20)." },
      },
      additionalProperties: false,
    },
  },
];

function jsonResult(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function errorResult(message) {
  return { isError: true, content: [{ type: "text", text: String(message || "Tool error") }] };
}

module.exports = { TOOL_DEFINITIONS, jsonResult, errorResult };
