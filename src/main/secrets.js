// Secure secret storage via Electron safeStorage (macOS Keychain) + local 0600 bridge token.
// API keys are never persisted in plaintext.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

class SecretStore {
  constructor(userDataDir, safeStorageImpl) {
    this.userDataDir = userDataDir;
    this.file = path.join(userDataDir, "secrets.json");
    this.tokenFile = path.join(userDataDir, "bridge.token");
    this.safeStorage = safeStorageImpl;
    this.cache = new Map();
    this.unreadableRaw = new Map();
    this._load();
  }

  _canEncrypt() {
    return Boolean(this.safeStorage && typeof this.safeStorage.isEncryptionAvailable === "function" && this.safeStorage.isEncryptionAvailable());
  }

  _load() {
    this.cache.clear();
    this.unreadableRaw.clear();
    if (!fs.existsSync(this.file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (!raw || typeof raw !== "object") return;
      for (const [k, enc] of Object.entries(raw)) {
        if (typeof enc !== "string" || !enc) continue;
        if (!this._canEncrypt()) {
          this.unreadableRaw.set(k, enc);
          continue;
        }
        try {
          const val = this.safeStorage.decryptString(Buffer.from(enc, "base64"));
          if (val) this.cache.set(k, val);
        } catch {
          this.unreadableRaw.set(k, enc);
        }
      }
    } catch {}
  }

  _persist() {
    if (!this._canEncrypt()) {
      throw new Error("macOS Keychain encryption (Electron safeStorage) is unavailable.");
    }
    const out = {};
    for (const [k, enc] of this.unreadableRaw.entries()) {
      if (!this.cache.has(k)) out[k] = enc;
    }
    for (const [k, val] of this.cache.entries()) {
      if (!val) continue;
      out[k] = this.safeStorage.encryptString(val).toString("base64");
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.file);
  }

  get(key) {
    return this.cache.get(key) || "";
  }

  has(key) {
    return Boolean(this.cache.get(key));
  }

  set(key, value) {
    const clean = String(value || "").trim();
    this.unreadableRaw.delete(key);
    if (!clean) {
      this.cache.delete(key);
    } else {
      this.cache.set(key, clean);
    }
    this._persist();
  }

  clear(key) {
    this.unreadableRaw.delete(key);
    this.cache.delete(key);
    this._persist();
  }

  // Random 256-bit local auth token (mode 0600) used by the stdio MCP shim to authenticate
  // against the running app's Unix socket bridge without requiring per-spawn Keychain prompts.
  ensureBridgeToken() {
    try {
      if (fs.existsSync(this.tokenFile)) {
        const existing = fs.readFileSync(this.tokenFile, "utf8").trim();
        if (/^[0-9a-f]{64}$/.test(existing)) {
          try {
            fs.chmodSync(this.tokenFile, 0o600);
          } catch {}
          return existing;
        }
      }
    } catch {}
    const token = crypto.randomBytes(32).toString("hex");
    fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
    const tmp = this.tokenFile + ".tmp";
    fs.writeFileSync(tmp, token + "\n", { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.tokenFile);
    return token;
  }

  rotateBridgeToken() {
    try {
      fs.unlinkSync(this.tokenFile);
    } catch {}
    return this.ensureBridgeToken();
  }
}

module.exports = { SecretStore };
