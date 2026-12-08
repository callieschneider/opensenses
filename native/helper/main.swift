// opensenses-helper: native macOS helper binary for OpenSenses.
// Subcommands:
//   mic | mic-status | mic-request
//   camera-status | camera-request | cameras | camera-capture --device <id> --out <path>
//   screen-status | screen-request | input-status | input-request
//   system-audio-status | system-audio-request | trust [--prompt]
//   hotkeys '<json>' | paste | paster | displays | frontapp
import AVFoundation
import AppKit
import ApplicationServices
import Darwin
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

func runDisplays() {
    _ = NSApplication.shared
    let main = CGMainDisplayID()
    var out: [[String: Any]] = []
    let screens = NSScreen.screens
    if !screens.isEmpty {
        for (i, scr) in screens.enumerated() {
            let num = (scr.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
            let b = num != 0 ? CGDisplayBounds(num) : scr.frame
            out.append([
                "id": Int(num),
                "index": i + 1,
                "name": scr.localizedName,
                "main": num != 0 ? (num == main) : (i == 0),
                "x": Int(b.origin.x),
                "y": Int(b.origin.y),
                "w": Int(b.width),
                "h": Int(b.height),
            ])
        }
    } else {
        var count: UInt32 = 0
        CGGetActiveDisplayList(0, nil, &count)
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        CGGetActiveDisplayList(count, &ids, &count)
        for (i, id) in ids.enumerated() {
            let b = CGDisplayBounds(id)
            out.append([
                "id": Int(id),
                "index": i + 1,
                "name": "Display \(i + 1)",
                "main": id == main,
                "x": Int(b.origin.x),
                "y": Int(b.origin.y),
                "w": Int(b.width),
                "h": Int(b.height),
            ])
        }
    }
    if let data = try? JSONSerialization.data(withJSONObject: out),
       let s = String(data: data, encoding: .utf8) {
        print(s)
    } else {
        print("[]")
    }
}

func runFrontApp() {
    let app = NSWorkspace.shared.frontmostApplication
    emit([
        "name": app?.localizedName ?? "",
        "bundleId": app?.bundleIdentifier ?? "",
        "pid": Int(app?.processIdentifier ?? 0),
    ])
}

let args = CommandLine.arguments
switch args.count > 1 ? args[1] : "" {
case "mic":
    runMic()
case "mic-status":
    emit(["mic": micStatusString()])
case "mic-request":
    let sema = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .audio) { _ in sema.signal() }
    _ = sema.wait(timeout: .now() + 60)
    emit(["mic": micStatusString()])
case "camera-status":
    emit(["camera": cameraStatusString()])
case "camera-request":
    let sema = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .video) { _ in sema.signal() }
    _ = sema.wait(timeout: .now() + 60)
    emit(["camera": cameraStatusString()])
case "cameras":
    runCameras()
case "camera-capture":
    runCameraCapture(Array(args.dropFirst(2)))
case "screen-status":
    emit(["granted": CGPreflightScreenCaptureAccess()])
case "screen-request":
    emit(["granted": CGRequestScreenCaptureAccess()])
case "input-status":
    emit(["granted": CGPreflightListenEventAccess()])
case "input-request":
    emit(["granted": CGRequestListenEventAccess()])
case "system-audio-status":
    let st = systemAudioStatusString()
    emit(["status": st, "granted": st == "granted"])
case "system-audio-request":
    let st = requestSystemAudioStatus()
    emit(["status": st, "granted": st == "granted"])
case "hotkeys":
    runHotkeys(args.count > 2 ? args[2] : "[]")
case "paste":
    runPaste()
case "paster":
    runPaster()
case "trust":
    if args.contains("--prompt") {
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        emit(["trusted": AXIsProcessTrustedWithOptions(opts)])
    } else {
        emit(["trusted": AXIsProcessTrusted()])
    }
case "displays":
    runDisplays()
case "frontapp":
    runFrontApp()
default:
    let usage = "usage: opensenses-helper mic|mic-status|mic-request|screen-status|screen-request|input-status|input-request|system-audio-status|system-audio-request|hotkeys <json>|paste|paster|trust [--prompt]|displays|frontapp\n"
    FileHandle.standardError.write(usage.data(using: .utf8)!)
    exit(64)
}
