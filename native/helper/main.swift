// opensenses-helper: native macOS helper binary for OpenSenses.
// Subcommands:
//   mic | mic-status | mic-request
//   camera-status | camera-request | cameras | camera-capture --device <id> --out <path>
//   screen-status | screen-request | input-status | input-request
//   system-audio-status | system-audio-request | trust [--prompt]
//   hotkeys '<json>' | paste | paster | displays | frontapp | focused-field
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

func axStringAttr(_ el: AXUIElement, _ attr: String, maxLen: Int = 160) -> String {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success, let v = value else { return "" }
    if let s = v as? String {
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.count > maxLen ? String(trimmed.prefix(maxLen)) : trimmed
    }
    if let arr = v as? [String] {
        let joined = arr.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        return joined.count > maxLen ? String(joined.prefix(maxLen)) : joined
    }
    return ""
}

func runFocusedField() {
    let app = NSWorkspace.shared.frontmostApplication
    let appName = app?.localizedName ?? ""
    let bundleId = app?.bundleIdentifier ?? ""
    let pid = app?.processIdentifier ?? 0
    var out: [String: Any] = [
        "appName": appName,
        "bundleId": bundleId,
        "pid": Int(pid),
        "trusted": AXIsProcessTrusted(),
    ]
    guard AXIsProcessTrusted(), pid > 0 else {
        emit(out)
        return
    }
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 0.08)

    var winRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
       let winObj = winRef, CFGetTypeID(winObj) == AXUIElementGetTypeID() {
        let winEl = winObj as! AXUIElement
        AXUIElementSetMessagingTimeout(winEl, 0.08)
        let wt = axStringAttr(winEl, kAXTitleAttribute as String, maxLen: 200)
        if !wt.isEmpty { out["windowTitle"] = wt }
    }

    // Read focused input metadata only — never read the input's AXValue.
    var focusRef: CFTypeRef?
    let sysEl = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sysEl, 0.08)
    if AXUIElementCopyAttributeValue(sysEl, kAXFocusedUIElementAttribute as CFString, &focusRef) != .success || focusRef == nil {
        _ = AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focusRef)
    }
    guard let fObj = focusRef, CFGetTypeID(fObj) == AXUIElementGetTypeID() else {
        emit(out)
        return
    }
    let el = fObj as! AXUIElement
    AXUIElementSetMessagingTimeout(el, 0.08)

    let role = axStringAttr(el, kAXRoleAttribute as String, maxLen: 64)
    let subrole = axStringAttr(el, kAXSubroleAttribute as String, maxLen: 64)
    let roleDesc = axStringAttr(el, kAXRoleDescriptionAttribute as String, maxLen: 96)
    let title = axStringAttr(el, kAXTitleAttribute as String, maxLen: 120)
    let desc = axStringAttr(el, kAXDescriptionAttribute as String, maxLen: 120)
    let placeholder = axStringAttr(el, "AXPlaceholderValue", maxLen: 120)
    let help = axStringAttr(el, kAXHelpAttribute as String, maxLen: 120)
    let domId = axStringAttr(el, "AXDOMIdentifier", maxLen: 120)

    if !role.isEmpty { out["role"] = role }
    if !subrole.isEmpty { out["subrole"] = subrole }
    if !roleDesc.isEmpty { out["roleDescription"] = roleDesc }
    if !title.isEmpty { out["title"] = title }
    if !desc.isEmpty { out["description"] = desc }
    if !placeholder.isEmpty { out["placeholder"] = placeholder }
    if !help.isEmpty { out["help"] = help }
    if !domId.isEmpty { out["domId"] = domId }

    var parentRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(el, kAXParentAttribute as CFString, &parentRef) == .success,
       let pObj = parentRef, CFGetTypeID(pObj) == AXUIElementGetTypeID() {
        let pEl = pObj as! AXUIElement
        AXUIElementSetMessagingTimeout(pEl, 0.05)
        let pRole = axStringAttr(pEl, kAXRoleAttribute as String, maxLen: 64)
        if !pRole.isEmpty { out["parentRole"] = pRole }
    }

    var labelRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(el, kAXTitleUIElementAttribute as CFString, &labelRef) == .success,
       let lObj = labelRef, CFGetTypeID(lObj) == AXUIElementGetTypeID() {
        let lEl = lObj as! AXUIElement
        AXUIElementSetMessagingTimeout(lEl, 0.05)
        let lRole = axStringAttr(lEl, kAXRoleAttribute as String, maxLen: 64)
        var lbl = lRole == "AXStaticText" ? axStringAttr(lEl, kAXValueAttribute as String, maxLen: 120) : ""
        if lbl.isEmpty { lbl = axStringAttr(lEl, kAXTitleAttribute as String, maxLen: 120) }
        if !lbl.isEmpty { out["label"] = lbl }
    }

    emit(out)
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
case "focused-field":
    runFocusedField()
default:
    let usage = "usage: opensenses-helper mic|mic-status|mic-request|screen-status|screen-request|input-status|input-request|system-audio-status|system-audio-request|hotkeys <json>|paste|paster|trust [--prompt]|displays|frontapp|focused-field\n"
    FileHandle.standardError.write(usage.data(using: .utf8)!)
    exit(64)
}
