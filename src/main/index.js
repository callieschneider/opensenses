// OpenSenses Electron entry point.
const { app } = require("electron");
const { Coordinator } = require("./coordinator");

app.setName("OpenSenses");

if (process.env.OPENSENSES_DEV_MOCK_KEYCHAIN === "1") {
  app.commandLine.appendSwitch("use-mock-keychain");
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const coordinator = new Coordinator();

  app.on("second-instance", () => {
    coordinator.settingsWin?.open("general");
  });

  app.whenReady().then(() => {
    coordinator.start();
  });

  app.on("window-all-closed", (e) => {
    // Menu-bar app stays alive when Settings or Palette windows close.
    e.preventDefault();
  });

  let shuttingDown = false;
  app.on("before-quit", (e) => {
    if (shuttingDown) return;
    shuttingDown = true;
    e.preventDefault();
    void coordinator.shutdown().finally(() => app.exit(0));
  });
}
