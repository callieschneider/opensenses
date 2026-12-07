// Global hotkey listener: CGEventTap for Fn/Globe push-to-talk (with chord cancellation),
// Carbon RegisterEventHotKey for accelerator shortcuts (such as Cmd+Space),
// and preloaded zero-latency NSSound audio cues.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Foundation

// Synthetic Cmd+V events posted by Paste.swift carry this tag so the Fn tap ignores them.
let pasteEventUserData: Int64 = 0x4F53454E50415354 // "OSENPAST"

private let keyCodes: [String: Int] = [
    "a": kVK_ANSI_A, "b": kVK_ANSI_B, "c": kVK_ANSI_C, "d": kVK_ANSI_D, "e": kVK_ANSI_E, "f": kVK_ANSI_F,
    "g": kVK_ANSI_G, "h": kVK_ANSI_H, "i": kVK_ANSI_I, "j": kVK_ANSI_J, "k": kVK_ANSI_K, "l": kVK_ANSI_L,
    "m": kVK_ANSI_M, "n": kVK_ANSI_N, "o": kVK_ANSI_O, "p": kVK_ANSI_P, "q": kVK_ANSI_Q, "r": kVK_ANSI_R,
    "s": kVK_ANSI_S, "t": kVK_ANSI_T, "u": kVK_ANSI_U, "v": kVK_ANSI_V, "w": kVK_ANSI_W, "x": kVK_ANSI_X,
    "y": kVK_ANSI_Y, "z": kVK_ANSI_Z, "0": kVK_ANSI_0, "1": kVK_ANSI_1, "2": kVK_ANSI_2, "3": kVK_ANSI_3,
    "4": kVK_ANSI_4, "5": kVK_ANSI_5, "6": kVK_ANSI_6, "7": kVK_ANSI_7, "8": kVK_ANSI_8, "9": kVK_ANSI_9,
    "space": kVK_Space, "return": kVK_Return, "enter": kVK_Return, "tab": kVK_Tab, "escape": kVK_Escape,
    "/": kVK_ANSI_Slash, ".": kVK_ANSI_Period, ",": kVK_ANSI_Comma, ";": kVK_ANSI_Semicolon,
    "f1": kVK_F1, "f2": kVK_F2, "f3": kVK_F3, "f4": kVK_F4, "f5": kVK_F5, "f6": kVK_F6, "f7": kVK_F7,
    "f8": kVK_F8, "f9": kVK_F9, "f10": kVK_F10, "f11": kVK_F11, "f12": kVK_F12, "f13": kVK_F13,
    "f14": kVK_F14, "f15": kVK_F15, "f16": kVK_F16, "f17": kVK_F17, "f18": kVK_F18, "f19": kVK_F19,
]

private func parseAccelerator(_ s: String) -> (UInt32, UInt32)? {
    var mods: UInt32 = 0
    var key: Int?
    for part in s.split(separator: "+").map({ $0.trimmingCharacters(in: .whitespaces).lowercased() }) {
        switch part {
        case "cmd", "command", "commandorcontrol", "cmdorctrl", "super", "meta": mods |= UInt32(cmdKey)
        case "ctrl", "control": mods |= UInt32(controlKey)
        case "alt", "option", "opt": mods |= UInt32(optionKey)
        case "shift": mods |= UInt32(shiftKey)
        default: key = keyCodes[part]
        }
    }
    guard let k = key else { return nil }
    return (UInt32(k), mods)
}

private var hotkeyIds: [UInt32: String] = [:]
private var fnTap: CFMachPort?
private var fnHotkeyId: String?
private var fnPressed = false
private var fnDownAt: CFAbsoluteTime = 0
private var fnChordCancelled = false

private let cueStartSound: NSSound? = NSSound(contentsOfFile: "/System/Library/Sounds/Pop.aiff", byReference: false)
private let cueStopSound: NSSound? = NSSound(contentsOfFile: "/System/Library/Sounds/Purr.aiff", byReference: false)
private let cueLatchSound: NSSound? = NSSound(contentsOfFile: "/System/Library/Sounds/Tink.aiff", byReference: false)
private let cueCancelSound: NSSound? = NSSound(contentsOfFile: "/System/Library/Sounds/Basso.aiff", byReference: false)

private func listenHotkeyCommands() {
    DispatchQueue.global(qos: .userInteractive).async {
        while let line = readLine() {
            guard !line.isEmpty,
                  let data = line.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let cmd = obj["cmd"] as? String else { continue }
            if cmd == "play" {
                let name = obj["sound"] as? String ?? ""
                DispatchQueue.main.async {
                    if name == "start" { cueStartSound?.stop(); cueStartSound?.play() }
                    else if name == "stop" { cueStopSound?.stop(); cueStopSound?.play() }
                    else if name == "latch" { cueLatchSound?.stop(); cueLatchSound?.play() }
                    else if name == "cancel" { cueCancelSound?.stop(); cueCancelSound?.play() }
                }
            }
        }
        exit(0)
    }
}

private func installFnTap(id: String) -> (Bool, String) {
    fnHotkeyId = id
    let axTrusted = AXIsProcessTrusted()
    let listenOk = CGPreflightListenEventAccess()
    // CRITICAL macOS quirk: `.listenOnly` can return a non-nil "zombie" tap that
    // silently receives ZERO events when Input Monitoring is not granted, even if
    // Accessibility IS granted. Prefer `.defaultTap` under Accessibility (returning
    // events unmodified via passUnretained), and only use `.listenOnly` when Input
    // Monitoring is granted. Never create a zombie tap when neither is granted.
    guard axTrusted || listenOk else {
        return (false, "accessibility")
    }
    let mask = CGEventMask((1 << CGEventType.flagsChanged.rawValue) | (1 << CGEventType.keyDown.rawValue))
    let callback: CGEventTapCallBack = { _, type, event, _ in
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let t = fnTap { CGEvent.tapEnable(tap: t, enable: true) }
            if let targetId = fnHotkeyId {
                emit(["event": "tap-reenabled", "id": targetId])
                let cur = CGEventSource.flagsState(.combinedSessionState).rawValue
                if (cur & 0x800000) == 0 {
                    if fnPressed { emit(["event": "up", "id": targetId]) }
                    fnPressed = false
                    fnChordCancelled = false
                }
            }
            return Unmanaged.passUnretained(event)
        }
        if type == .keyDown {
            if event.getIntegerValueField(.eventSourceUserData) == pasteEventUserData {
                return Unmanaged.passUnretained(event)
            }
            if fnPressed, let targetId = fnHotkeyId {
                let keyCode = Int(event.getIntegerValueField(.keyboardEventKeycode))
                let heldSec = CFAbsoluteTimeGetCurrent() - fnDownAt
                if keyCode == kVK_Escape || heldSec <= 0.5 {
                    fnPressed = false
                    fnChordCancelled = true
                    emit(["event": "cancel", "id": targetId, "reason": keyCode == kVK_Escape ? "escape" : "key-chord"])
                }
            }
            return Unmanaged.passUnretained(event)
        }
        if type == .flagsChanged, let targetId = fnHotkeyId {
            let f = event.flags.rawValue
            let isFn = (f & 0x800000) != 0
            let otherMods = (f & (0x40000 | 0x20000 | 0x80000 | 0x100000)) != 0
            if !isFn {
                fnChordCancelled = false
                if fnPressed {
                    fnPressed = false
                    emit(["event": "up", "id": targetId])
                }
            } else if otherMods {
                if fnPressed {
                    let heldSec = CFAbsoluteTimeGetCurrent() - fnDownAt
                    if heldSec <= 0.5 {
                        fnPressed = false
                        fnChordCancelled = true
                        emit(["event": "cancel", "id": targetId, "reason": "modifier-chord"])
                    }
                } else {
                    fnChordCancelled = true
                }
            } else if !fnPressed && !fnChordCancelled {
                fnPressed = true
                fnDownAt = CFAbsoluteTimeGetCurrent()
                emit(["event": "down", "id": targetId])
            }
        }
        return Unmanaged.passUnretained(event)
    }

    var created: CFMachPort? = nil
    var mode = "none"
    if axTrusted {
        created = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
            callback: callback,
            userInfo: nil
        )
        if created != nil { mode = "accessibility" }
    }
    if created == nil && listenOk {
        created = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .tailAppendEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: callback,
            userInfo: nil
        )
        if created != nil { mode = "input-monitoring" }
    }
    guard let tap = created else { return (false, "accessibility") }
    fnTap = tap
    let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetCurrent(), src, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    return (true, mode)
}

func runHotkeys(_ json: String) {
    guard let data = json.data(using: .utf8),
          let list = try? JSONSerialization.jsonObject(with: data) as? [[String: String]] else {
        emit(["event": "error", "reason": "bad-json"])
        exit(2)
    }
    _ = NSApplication.shared
    NSApp.setActivationPolicy(.prohibited)
    _ = (cueStartSound, cueStopSound, cueLatchSound, cueCancelSound)
    var spec = [
        EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
        EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
    ]
    InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
        var hk = EventHotKeyID()
        GetEventParameter(
            event,
            EventParamName(kEventParamDirectObject),
            EventParamType(typeEventHotKeyID),
            nil,
            MemoryLayout<EventHotKeyID>.size,
            nil,
            &hk
        )
        let kind = GetEventKind(event)
        if let id = hotkeyIds[hk.id] {
            emit(["event": kind == UInt32(kEventHotKeyPressed) ? "down" : "up", "id": id])
        }
        return noErr
    }, 2, &spec, nil, nil)

    var n: UInt32 = 1
    for item in list {
        guard let id = item["id"], let accel = item["accelerator"] else { continue }
        let trimmed = accel.trimmingCharacters(in: .whitespaces).lowercased()
        if trimmed == "fn" || trimmed == "globe" {
            let (ok, mode) = installFnTap(id: id)
            emit(["event": "registered", "id": id, "accelerator": accel, "ok": ok, "reason": ok ? "ok" : mode, "mode": mode])
            continue
        }
        guard let (code, mods) = parseAccelerator(accel) else {
            emit(["event": "registered", "id": id, "accelerator": accel, "ok": false, "status": "unparsed"])
            continue
        }
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(
            code,
            mods,
            EventHotKeyID(signature: OSType(0x4F53454E), id: n), // "OSEN"
            GetApplicationEventTarget(),
            0,
            &ref
        )
        hotkeyIds[n] = id
        emit(["event": "registered", "id": id, "accelerator": accel, "ok": status == noErr, "status": Int(status)])
        n += 1
    }
    listenHotkeyCommands()
    NSApp.run()
}
