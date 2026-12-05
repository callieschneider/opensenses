// Lazy per-feature macOS TCC permission probes and System Settings deep links.
const { shell } = require("electron");
const native = require("../daemon/native");

const PRIVACY_URLS = {
  mic: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  input: "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent",
  "system-audio": "x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture",
};

async function readPermissions() {
  const [micRes, trustRes, screenRes, inputRes, sysAudioRes] = await Promise.all([
    native.micStatus().catch(() => ({ mic: "unknown" })),
    native.trust(false).catch(() => ({ trusted: false })),
    native.screenStatus().catch(() => ({ granted: false })),
    native.inputStatus().catch(() => ({ granted: false })),
    native.systemAudioStatus().catch(() => ({ status: "unknown", granted: false })),
  ]);
  return {
    mic: micRes?.mic || "unknown",
    accessibility: Boolean(trustRes?.trusted),
    screen: Boolean(screenRes?.granted),
    input: Boolean(inputRes?.granted),
    systemAudio: sysAudioRes?.status || (sysAudioRes?.granted ? "granted" : "unknown"),
  };
}

async function requestPermission(kind) {
  if (kind === "mic") {
    const cur = await native.micStatus().catch(() => ({ mic: "unknown" }));
    if (cur?.mic === "not-asked") await native.micRequest().catch(() => null);
    else if (cur?.mic !== "granted") await shell.openExternal(PRIVACY_URLS.mic);
  } else if (kind === "accessibility") {
    await native.trust(true).catch(() => null);
    await shell.openExternal(PRIVACY_URLS.accessibility);
  } else if (kind === "screen") {
    const res = await native.screenRequest().catch(() => ({ granted: false }));
    if (!res?.granted) await shell.openExternal(PRIVACY_URLS.screen);
  } else if (kind === "input") {
    const res = await native.inputRequest().catch(() => ({ granted: false }));
    if (!res?.granted) await shell.openExternal(PRIVACY_URLS.input);
  } else if (kind === "system-audio") {
    const cur = await native.systemAudioStatus().catch(() => ({ status: "unknown", granted: false }));
    if (cur?.status === "not-asked") {
      const res = await native.systemAudioRequest().catch(() => ({ status: "unknown", granted: false }));
      if (!res?.granted) await shell.openExternal(PRIVACY_URLS["system-audio"]);
    } else if (!cur?.granted) {
      await shell.openExternal(PRIVACY_URLS["system-audio"]);
    }
  } else {
    throw new Error(`Unknown permission: ${kind}`);
  }
  return readPermissions();
}

module.exports = { readPermissions, requestPermission, PRIVACY_URLS };
