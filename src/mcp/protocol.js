// Zero-dependency MCP stdio JSON-RPC 2.0 server router.
const { TOOL_DEFINITIONS } = require("./tools");

const SERVER_INFO = { name: "opensenses", version: "0.1.0" };
const SUPPORTED_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);

class McpStdioRouter {
  constructor({ callBridge, writeLine }) {
    this.callBridge = callBridge;
    this.writeLine = writeLine;
  }

  _sendResult(id, result) {
    this.writeLine(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  _sendError(id, code, message) {
    this.writeLine(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
  }

  async handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this._sendError(null, -32700, "Parse error");
      return;
    }
    if (!msg || typeof msg !== "object" || !msg.method) return;
    const isNotification = msg.id === undefined || msg.id === null;

    if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
      return;
    }
    if (msg.method === "initialize") {
      const requested = String(msg.params?.protocolVersion || "");
      const protocolVersion = SUPPORTED_VERSIONS.has(requested) ? requested : "2024-11-05";
      this._sendResult(msg.id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    if (msg.method === "ping") {
      if (!isNotification) this._sendResult(msg.id, {});
      return;
    }
    if (msg.method === "tools/list") {
      this._sendResult(msg.id, { tools: TOOL_DEFINITIONS });
      return;
    }
    if (msg.method === "tools/call") {
      const name = String(msg.params?.name || "");
      const args = msg.params?.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {};
      try {
        const res = await this.callBridge("tools/call", { name, arguments: args });
        this._sendResult(msg.id, res);
      } catch (err) {
        this._sendResult(msg.id, {
          isError: true,
          content: [{ type: "text", text: err.message || String(err) }],
        });
      }
      return;
    }

    if (!isNotification) {
      this._sendError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }
}

module.exports = { McpStdioRouter, SERVER_INFO };
