#!/usr/bin/env node
// Standalone thin stdio MCP shim for OpenSenses (zero npm dependencies).
// Connects to the running OpenSenses app over its 0600 local Unix domain socket.
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { McpStdioRouter } = require("../src/mcp/protocol");

const DEFAULT_DATA_DIR = path.join(os.homedir(), "Library/Application Support/OpenSenses");
const DATA_DIR = process.env.OPENSENSES_DATA_DIR || DEFAULT_DATA_DIR;
const SOCKET_PATH = process.env.OPENSENSES_BRIDGE_SOCK || path.join(DATA_DIR, "bridge.sock");
const TOKEN_PATH = process.env.OPENSENSES_BRIDGE_TOKEN_FILE || path.join(DATA_DIR, "bridge.token");

if (process.argv.includes("--print-config")) {
  const scriptPath = fs.realpathSync(__filename);
  const entry = {
    command: process.execPath,
    args: [scriptPath],
    ...(process.env.ELECTRON_RUN_AS_NODE === "1" ? { env: { ELECTRON_RUN_AS_NODE: "1" } } : {}),
  };
  const snippet = { mcpServers: { opensenses: entry } };
  process.stdout.write(JSON.stringify(snippet, null, 2) + "\n");
  process.exit(0);
}

function readToken() {
  if (process.env.OPENSENSES_BRIDGE_TOKEN) return process.env.OPENSENSES_BRIDGE_TOKEN.trim();
  try {
    return fs.readFileSync(TOKEN_PATH, "utf8").trim();
  } catch {
    return "";
  }
}

let reqSeq = 1;
function callBridge(method, params, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const token = readToken();
    if (!token || !fs.existsSync(SOCKET_PATH)) {
      reject(new Error("OpenSenses is not running (or MCP bridge is disabled in Settings). Launch OpenSenses.app first."));
      return;
    }
    const id = reqSeq++;
    const socket = net.connect(SOCKET_PATH);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error("OpenSenses bridge request timed out.")), timeoutMs);

    socket.on("connect", () => {
      socket.write(JSON.stringify({ id, token, method, params }) + "\n");
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const line = buffer.slice(0, nl).trim();
      try {
        const res = JSON.parse(line);
        if (!res.ok) finish(new Error(res.error || "Bridge error"));
        else finish(null, res.result);
      } catch {
        finish(new Error("Malformed response from OpenSenses bridge."));
      }
    });
    socket.on("error", (err) => {
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
        finish(new Error("OpenSenses is not running. Launch OpenSenses.app to use Mac senses tools."));
      } else {
        finish(err);
      }
    });
    socket.on("close", () => {
      if (!settled) finish(new Error("Connection to OpenSenses closed unexpectedly."));
    });
  });
}

const router = new McpStdioRouter({
  callBridge,
  writeLine: (line) => process.stdout.write(line + "\n"),
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim()) void router.handleLine(line);
});
rl.on("close", () => process.exit(0));
