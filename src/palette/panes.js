// macOS System Settings deep links and quick system actions.
const PANES = [
  ["Wi-Fi", "wifi wireless network internet", "com.apple.wifi-settings-extension"],
  ["Bluetooth", "bluetooth pair airpods device", "com.apple.BluetoothSettings"],
  ["Network", "network ethernet vpn dns firewall", "com.apple.Network-Settings.extension"],
  ["Displays", "display monitor screen resolution brightness night shift", "com.apple.Displays-Settings.extension"],
  ["Sound", "sound audio volume output input speakers microphone", "com.apple.Sound-Settings.extension"],
  ["Notifications", "notifications alerts banners", "com.apple.Notifications-Settings.extension"],
  ["Focus", "focus do not disturb dnd", "com.apple.Focus-Settings.extension"],
  ["Screen Time", "screen time limits downtime", "com.apple.Screen-Time-Settings.extension"],
  ["General", "general about update storage airdrop", "com.apple.systempreferences.GeneralSettings"],
  ["Software Update", "software update upgrade macos version", "com.apple.Software-Update-Settings.extension"],
  ["Storage", "storage disk space", "com.apple.settings.Storage"],
  ["Appearance", "appearance dark mode light accent color", "com.apple.Appearance-Settings.extension"],
  ["Accessibility", "accessibility voiceover zoom contrast", "com.apple.Accessibility-Settings.extension"],
  ["Control Center", "control center menu bar", "com.apple.ControlCenter-Settings.extension"],
  ["Siri", "siri assistant dictation", "com.apple.Siri-Settings.extension"],
  ["Privacy & Security", "privacy security permissions camera microphone tcc accessibility", "com.apple.settings.PrivacySecurity.extension"],
  ["Desktop & Dock", "desktop dock stage manager hot corners mission control", "com.apple.Desktop-Settings.extension"],
  ["Wallpaper", "wallpaper background", "com.apple.Wallpaper-Settings.extension"],
  ["Screen Saver", "screen saver", "com.apple.ScreenSaver-Settings.extension"],
  ["Battery", "battery power energy low power mode", "com.apple.Battery-Settings.extension"],
  ["Lock Screen", "lock screen password require", "com.apple.Lock-Screen-Settings.extension"],
  ["Touch ID & Password", "touch id fingerprint password login", "com.apple.Touch-ID-Settings.extension"],
  ["Users & Groups", "users groups accounts login", "com.apple.Users-Groups-Settings.extension"],
  ["Internet Accounts", "internet accounts mail google icloud", "com.apple.Internet-Accounts-Settings.extension"],
  ["Keyboard", "keyboard shortcuts input text replacement", "com.apple.Keyboard-Settings.extension"],
  ["Trackpad", "trackpad gestures tap click", "com.apple.Trackpad-Settings.extension"],
  ["Mouse", "mouse tracking speed", "com.apple.Mouse-Settings.extension"],
  ["Printers & Scanners", "printer print scan scanner", "com.apple.Print-Scan-Settings.extension"],
  ["Date & Time", "date time timezone clock", "com.apple.Date-Time-Settings.extension"],
  ["Sharing", "sharing file screen remote hostname", "com.apple.Sharing-Settings.extension"],
  ["Time Machine", "time machine backup", "com.apple.Time-Machine-Settings.extension"],
].map(([name, keywords, id]) => ({
  name,
  keywords,
  url: `x-apple.systempreferences:${id}`,
}));

const ACTIONS = [
  { name: "Sleep", keywords: "sleep suspend", cmd: ["pmset", ["sleepnow"]] },
  { name: "Empty Trash", keywords: "empty trash bin delete", cmd: ["osascript", ["-e", 'tell application "Finder" to empty trash']] },
  {
    name: "Toggle Dark Mode",
    keywords: "dark mode light appearance toggle",
    cmd: ["osascript", ["-e", 'tell application "System Events" to tell appearance preferences to set dark mode to not dark mode']],
  },
];

function matchList(list, q, limit) {
  const norm = (s) => s.toLowerCase().replace(/\s*&\s*/g, " and ").trim();
  const lq = norm(q);
  if (lq.length < 2) return [];
  const scored = [];
  for (const it of list) {
    const name = norm(it.name);
    let score = 0;
    if (name.startsWith(lq)) score = 90;
    else if (name.includes(lq)) score = 70;
    else {
      const words = it.keywords.split(" ");
      if (words.some((w) => w.startsWith(lq))) score = 60;
      else if (lq.split(" ").every((t) => (name + " " + it.keywords).includes(t))) score = 40;
    }
    if (score) scored.push({ ...it, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

const matchPanes = (q, limit = 4) => matchList(PANES, q, limit);
const matchActions = (q, limit = 2) => matchList(ACTIONS, q, limit);
const ACTION_CMDS = Object.fromEntries(ACTIONS.map((a) => [a.name, a.cmd]));

module.exports = { matchPanes, matchActions, ACTION_CMDS };
