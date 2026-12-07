// End-to-end test of the token-gated Unix socket bridge + thin stdio MCP shim (bin/opensenses-mcp.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const { BridgeServer } = require("../src/main/bridge-server");
const { LocalDictionary } = require("../src/daemon/dictionary");
const { TOOL_DEFINITIONS } = require("../src/mcp/tools");

function spawnMcpClient(env) {
  const shim = path.resolve(__dirname, "../bin/opensenses-mcp.js");
  const child = spawn(process.execPath, [shim], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let seq = 1;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      p.resolve(msg);
    }
  });
  return {
    child,
    call(method, params = {}) {
      const id = seq++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`MCP timeout for ${method}`)), 8000);
        pending.set(id, { resolve: (v) => (clearTimeout(timer), resolve(v)) });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
    close() {
      child.stdin.end();
      child.kill("SIGTERM");
    },
  };
}

test("mcp: full stdio handshake, tool listing, tool calls, image content, and token auth", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-mcp-"));
  const socketPath = path.join(dir, "bridge.sock");
  const tokenPath = path.join(dir, "bridge.token");
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tokenPath, token + "\n", { mode: 0o600 });

  const dict = new LocalDictionary(path.join(dir, "dictionary.json"));

  const bridge = new BridgeServer({
    socketPath,
    getToken: () => token,
    handlers: {
      status: async () => ({ ok: true, model: { installed: true } }),
      recentDictations: () => [{ text: "hello from dictation", at: "2026-12-05T10:00:00Z", sec: 1.4 }],
      searchDictations: (q) => [{ text: `matched ${q}`, at: "2026-12-05T10:00:00Z", sec: 1.4 }],
      startMeeting: async () => ({ ok: true, id: "2026-12-05T10-00-00" }),
      stopMeeting: async () => ({ ok: true }),
      listMeetings: () => [{ id: "2026-12-05T10-00-00", hasTranscript: true, seconds: 120 }],
      readMeeting: (id) => ({ id, markdown: `# Meeting ${id}\n\n**Me** (0:01): Hello` }),
      searchMeetings: (q) => [{ meetingId: "2026-12-05T10-00-00", who: "Me", time: "0:01", text: `found ${q}` }],
      listDisplays: async () => [{ id: 1, index: 1, name: "Built-in", main: true, w: 1512, h: 982 }],
      captureScreen: async () => [{ display: 1, name: "Built-in", main: true, width: 100, height: 100, base64: "AQID", mimeType: "image/jpeg" }],
      frontmostApp: async () => ({ name: "Terminal", bundleId: "com.apple.Terminal", pid: 1234 }),
      clipboardHistory: () => [{ kind: "text", text: "copied snippet", at: Date.now() }],
      searchFiles: async (q) => [{ path: `/tmp/${q}.txt`, title: `${q}.txt`, kind: "file", lanes: ["name"] }],
      manageDictionary: (args) => {
        if (args.action === "list") return { terms: dict.list() };
        if (args.action === "upsert") return { term: dict.upsert(args) };
        if (args.action === "remove") return { removed: dict.remove(args.id || args.canonical) };
        throw new Error("bad action");
      },
      ambientEarRecent: async () => ({ enabled: false, items: [] }),
      cameraStatus: async () => ({ enabled: true, privacyBlocked: false, permission: "granted", defaultSource: "desk", configuredCount: 1, enabledCount: 1, onlineCount: 1, capturesDir: path.join(dir, "captures/camera"), cameras: [{ alias: "desk", deviceName: "USB Cam", online: true, isDefault: true }] }),
      listCameras: async () => ({ enabled: true, privacyBlocked: false, permission: "granted", defaultSource: "desk", cameras: [{ alias: "desk", deviceName: "USB Cam", notes: "Workbench", online: true, isDefault: true }] }),
      captureCamera: async ({ source, reason }) => ({ alias: source || "desk", deviceName: "USB Cam", notes: "Workbench", width: 1280, height: 720, bytes: 3, at: "2026-12-07T13:30:00Z", reason: reason || "", path: path.join(dir, "captures/camera/2026-12-07/snap-desk.jpg"), base64: "AQID", mimeType: "image/jpeg" }),
      recentCameraCaptures: () => [{ at: "2026-12-07T13:30:00Z", alias: "desk", reason: "Inspect board", width: 1280, height: 720, bytes: 3, path: path.join(dir, "captures/camera/2026-12-07/snap-desk.jpg"), exists: true }],
    },
  });
  await bridge.start();

  // 1. Direct socket call with invalid token must be rejected.
  const badRes = await new Promise((resolve) => {
    const s = net.connect(socketPath);
    let buf = "";
    s.on("connect", () => s.write(JSON.stringify({ id: 1, token: "wrong-token", method: "ping" }) + "\n"));
    s.on("data", (c) => {
      buf += c.toString("utf8");
      if (buf.includes("\n")) {
        s.destroy();
        resolve(JSON.parse(buf.trim()));
      }
    });
  });
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /Unauthorized/);

  // 2. Full MCP stdio shim interaction.
  const mcp = spawnMcpClient({
    OPENSENSES_BRIDGE_SOCK: socketPath,
    OPENSENSES_BRIDGE_TOKEN_FILE: tokenPath,
  });

  try {
    const init = await mcp.call("initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1.0" }, capabilities: {} });
    assert.equal(init.result.serverInfo.name, "opensenses");
    assert.equal(init.result.protocolVersion, "2025-03-26");
    mcp.notify("notifications/initialized");

    const listed = await mcp.call("tools/list");
    assert.equal(listed.result.tools.length, TOOL_DEFINITIONS.length);

    const status = await mcp.call("tools/call", { name: "opensenses_status", arguments: {} });
    assert.equal(JSON.parse(status.result.content[0].text).ok, true);

    const dictAdd = await mcp.call("tools/call", {
      name: "manage_dictionary",
      arguments: { action: "upsert", canonical: "PostgreSQL", aliases: ["post gres"], mode: "always" },
    });
    assert.equal(JSON.parse(dictAdd.result.content[0].text).term.canonical, "PostgreSQL");

    const dictList = await mcp.call("tools/call", { name: "manage_dictionary", arguments: { action: "list" } });
    assert.equal(JSON.parse(dictList.result.content[0].text).terms.length, 1);

    const shot = await mcp.call("tools/call", { name: "capture_screen", arguments: { display: 1 } });
    assert.equal(shot.result.content[1].type, "image");
    assert.equal(shot.result.content[1].mimeType, "image/jpeg");
    assert.equal(shot.result.content[1].data, "AQID");

    const appInfo = await mcp.call("tools/call", { name: "get_frontmost_app", arguments: {} });
    assert.equal(JSON.parse(appInfo.result.content[0].text).name, "Terminal");

    const camStatus = await mcp.call("tools/call", { name: "camera_status", arguments: {} });
    assert.equal(JSON.parse(camStatus.result.content[0].text).onlineCount, 1);

    const camList = await mcp.call("tools/call", { name: "list_cameras", arguments: {} });
    assert.equal(JSON.parse(camList.result.content[0].text).cameras[0].alias, "desk");

    const camShot = await mcp.call("tools/call", { name: "capture_camera", arguments: { source: "desk", reason: "Inspect board" } });
    const camMeta = JSON.parse(camShot.result.content[0].text);
    assert.equal(camMeta.alias, "desk");
    assert.match(camMeta.path, /snap-desk\.jpg$/);
    assert.equal(camShot.result.content[1].type, "image");
    assert.equal(camShot.result.content[1].mimeType, "image/jpeg");
    assert.equal(camShot.result.content[1].data, "AQID");

    const camRecent = await mcp.call("tools/call", { name: "recent_camera_captures", arguments: { source: "desk", limit: 5 } });
    assert.equal(JSON.parse(camRecent.result.content[0].text).items.length, 1);

    // Verify large multi-byte UTF-8 payloads (>64 KiB) survive socket chunk boundaries without U+FFFD corruption.
    const bigEmoji = "héllo — 日本語 🎯 ".repeat(5000);
    const prevRead = bridge.handlers.readMeeting;
    bridge.handlers.readMeeting = (id) => ({ id, markdown: bigEmoji });
    const utf8Res = await mcp.call("tools/call", { name: "read_meeting", arguments: { id: "2026-12-05T10-00-00" } });
    bridge.handlers.readMeeting = prevRead;
    const parsedUtf8 = JSON.parse(utf8Res.result.content[0].text);
    assert.equal(parsedUtf8.markdown, bigEmoji);
    assert.ok(!parsedUtf8.markdown.includes("\uFFFD"));
  } finally {
    mcp.close();
    await bridge.stop();
  }
});
