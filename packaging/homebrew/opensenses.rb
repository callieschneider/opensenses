cask "opensenses" do
  arch arm: "arm64", intel: "x64"

  version "0.1.0"
  sha256 arm:   "REPLACE_WITH_ARM64_DMG_SHA256",
         intel: "REPLACE_WITH_X64_DMG_SHA256"

  url "https://github.com/opensenses/opensenses/releases/download/v#{version}/OpenSenses-#{version}-#{arch}.dmg"
  name "OpenSenses"
  desc "Local macOS dictation, 2-channel meeting recorder, command palette, shared ear, and MCP server"
  homepage "https://github.com/opensenses/opensenses"

  depends_on macos: ">= :sonoma" # 2-channel Core Audio Process Tap requires macOS 14.2+
  depends_on formula: "node"

  app "OpenSenses.app"
  binary "#{appdir}/OpenSenses.app/Contents/Resources/app.asar.unpacked/bin/opensenses-mcp.js",
         target: "opensenses-mcp"

  zap trash: [
    "~/Library/Application Support/OpenSenses",
    "~/Library/Preferences/dev.opensenses.app.plist",
  ]
end
