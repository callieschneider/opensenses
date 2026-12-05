cask "opensenses" do
  version "0.1.0"
  sha256 "2aba936023a9f900b27029bbe2988a6c6da368ac8617179c9a7454554821956e"

  url "https://github.com/callieschneider/opensenses/releases/download/v#{version}/OpenSenses-#{version}-arm64.dmg"
  name "OpenSenses"
  desc "Local macOS dictation, 2-channel meeting recorder, command palette, shared ear, and MCP server"
  homepage "https://github.com/callieschneider/opensenses"

  depends_on arch: :arm64
  depends_on macos: ">= :sonoma" # 2-channel Core Audio Process Tap requires macOS 14.2+

  app "OpenSenses.app"

  zap trash: [
    "~/Library/Application Support/OpenSenses",
    "~/Library/Preferences/dev.opensenses.app.plist",
  ]
end
