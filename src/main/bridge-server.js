// Token-gated local Unix domain socket bridge inside the running OpenSenses app.
// Shares one warm speech model, mic, meeting recorder, clipboard history, and dictionary
// across every connected MCP client without duplicating RAM.
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { TOOL_DEFINITIONS, jsonResult, errorResult } = require("../mcp/tools");

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

class BridgeServer {
  constructor({ socketPath, getToken, handlers }) {
    this.socketPath = socketPath;
    this.getToken = getToken;
    this.handlers = handlers;
    this.server = null;
    this._starting = null;
    this._stopped = false;
  }

  start() {
    if (this.server) return Promise.resolve(this.socketPath);
    if (this._starting) return this._starting;
    this._stopped = false;
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    try {
      fs.unlinkSync(this.socketPath);
    } catch {}
    this._starting = new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        socket.setEncoding("utf8");
        let buffer = "";
        socket.on("data", (chunk) => {
          buffer += chunk;
          if (buffer.length > 4 * 1024 * 1024) {
            socket.destroy();
            return;
          }
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line.trim()) void this._handleLine(socket, line);
          }
        });
        socket.on("error", () => socket.destroy());
      });
      server.on("error", (err) => {
        this._starting = null;
        reject(err);
      });
      server.listen(this.socketPath, () => {
        this._starting = null;
        if (this._stopped) {
          server.close(() => {
            try {
              fs.unlinkSync(this.socketPath);
            } catch {}
            resolve(null);
          });
          return;
        }
        try {
          fs.chmodSync(this.socketPath, 0o600);
        } catch {}
        this.server = server;
        resolve(this.socketPath);
      });
    });
    return this._starting;
  }

  async _handleLine(socket, raw) {
    let req;
    try {
      req = JSON.parse(raw);
    } catch {
      this._reply(socket, { id: null, ok: false, error: "Invalid JSON request." });
      return;
    }
    const id = req.id ?? null;
    if (!safeEqual(req.token, this.getToken())) {
      this._reply(socket, { id, ok: false, error: "Unauthorized: invalid bridge token." });
      return;
    }
    try {
      if (req.method === "ping") {
        this._reply(socket, { id, ok: true, result: { pong: true } });
        return;
      }
      if (req.method === "tools/list") {
        this._reply(socket, { id, ok: true, result: { tools: TOOL_DEFINITIONS } });
        return;
      }
      if (req.method === "tools/call") {
        const name = String(req.params?.name || "");
        const args = req.params?.arguments && typeof req.params.arguments === "object" ? req.params.arguments : {};
        const result = await this._dispatchTool(name, args);
        this._reply(socket, { id, ok: true, result });
        return;
      }
      this._reply(socket, { id, ok: false, error: `Unknown bridge method: ${req.method}` });
    } catch (err) {
      this._reply(socket, { id, ok: true, result: errorResult(err.message || String(err)) });
    }
  }

  async _dispatchTool(name, args) {
    const h = this.handlers;
    const clampInt = (val, def, min, max) => {
      const n = Number(val);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : def;
    };
    switch (name) {
      case "opensenses_status":
        return jsonResult(await h.status());
      case "recent_dictations":
        return jsonResult({ items: h.recentDictations(clampInt(args.limit, 10, 1, 50)) });
      case "search_dictations":
        return jsonResult({ query: String(args.query || ""), items: h.searchDictations(String(args.query || ""), clampInt(args.limit, 15, 1, 50)) });
      case "start_meeting_recording":
        return jsonResult(await h.startMeeting({ micOnly: Boolean(args.micOnly) }));
      case "stop_meeting_recording":
        return jsonResult(await h.stopMeeting());
      case "list_meetings":
        return jsonResult({ items: h.listMeetings(clampInt(args.limit, 25, 1, 100)) });
      case "read_meeting":
        return jsonResult(h.readMeeting(String(args.id || "")));
      case "search_meetings":
        return jsonResult({ query: String(args.query || ""), hits: h.searchMeetings(String(args.query || ""), clampInt(args.limit, 20, 1, 50)) });
      case "list_displays":
        return jsonResult({ displays: await h.listDisplays() });
      case "capture_screen": {
        const display = args.display != null ? clampInt(args.display, 0, 1, 16) : undefined;
        const maxWidth = clampInt(args.maxWidth, 1440, 400, 2400);
        const screens = await h.captureScreen({ display, maxWidth });
        if (!screens.length) {
          return errorResult(
            display
              ? `Display ${display} was not found or Screen Recording permission is not granted for OpenSenses.`
              : "No screen capture returned. Grant Screen Recording permission to OpenSenses in System Settings.",
          );
        }
        const content = [
          {
            type: "text",
            text: JSON.stringify({
              displays: screens.map((s) => ({ display: s.display, name: s.name, main: s.main, width: s.width, height: s.height })),
            }),
          },
        ];
        for (const s of screens) {
          content.push({ type: "image", data: s.base64, mimeType: s.mimeType || "image/jpeg" });
        }
        return { content };
      }
      case "get_frontmost_app":
        return jsonResult(await h.frontmostApp());
      case "clipboard_history":
        return jsonResult({ items: h.clipboardHistory(String(args.query || ""), clampInt(args.limit, 15, 1, 50)) });
      case "search_files":
        return jsonResult({
          query: String(args.query || ""),
          items: await h.searchFiles(String(args.query || ""), {
            limit: clampInt(args.limit, 10, 1, 25),
            kind: args.kind === "image" ? "image" : "all",
          }),
        });
      case "manage_dictionary":
        return jsonResult(h.manageDictionary(args));
      case "ambient_ear_recent":
        return jsonResult(await h.ambientEarRecent(clampInt(args.limit, 20, 1, 50)));
      case "camera_status":
        return jsonResult(await h.cameraStatus());
      case "list_cameras":
        return jsonResult(await h.listCameras());
      case "capture_camera": {
        const shot = await h.captureCamera({
          source: typeof args.source === "string" ? args.source : "",
          reason: typeof args.reason === "string" ? args.reason : "",
          maxWidth: args.maxWidth != null ? clampInt(args.maxWidth, 1600, 400, 2400) : undefined,
          warmupMs: args.warmupMs != null ? clampInt(args.warmupMs, 650, 0, 4000) : undefined,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  alias: shot.alias,
                  deviceName: shot.deviceName,
                  notes: shot.notes,
                  width: shot.width,
                  height: shot.height,
                  bytes: shot.bytes,
                  capturedAt: shot.at,
                  reason: shot.reason,
                  path: shot.path,
                },
                null,
                2,
              ),
            },
            { type: "image", data: shot.base64, mimeType: shot.mimeType || "image/jpeg" },
          ],
        };
      }
      case "recent_camera_captures":
        return jsonResult({
          items: h.recentCameraCaptures({
            source: typeof args.source === "string" ? args.source : "",
            limit: clampInt(args.limit, 20, 1, 100),
          }),
        });
      default:
        return errorResult(`Unknown tool: ${name}`);
    }
  }

  _reply(socket, payload) {
    if (!socket.destroyed && socket.writable) {
      socket.write(JSON.stringify(payload) + "\n");
    }
  }

  stop() {
    this._stopped = true;
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      const srv = this.server;
      this.server = null;
      srv.close(() => {
        try {
          fs.unlinkSync(this.socketPath);
        } catch {}
        resolve();
      });
    });
  }
}

module.exports = { BridgeServer };
