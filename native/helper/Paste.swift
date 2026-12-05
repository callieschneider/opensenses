// Clipboard-preserving paste helpers (one-shot and persistent queued burst paster).
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Foundation

private func snapshotPasteboard(_ pb: NSPasteboard) -> [[NSPasteboard.PasteboardType: Data]] {
    var saved: [[NSPasteboard.PasteboardType: Data]] = []
    for item in pb.pasteboardItems ?? [] {
        var entry: [NSPasteboard.PasteboardType: Data] = [:]
        for t in item.types {
            if let v = item.data(forType: t) { entry[t] = v }
        }
        saved.append(entry)
    }
    return saved
}

private func restorePasteboard(_ pb: NSPasteboard, _ saved: [[NSPasteboard.PasteboardType: Data]]) {
    pb.clearContents()
    let items: [NSPasteboardItem] = saved.map { dict in
        let item = NSPasteboardItem()
        for (t, v) in dict { item.setData(v, forType: t) }
        return item
    }
    if !items.isEmpty { pb.writeObjects(items) }
}

private func postCmdV() {
    // Use .privateState + .cgSessionEventTap so a physically held Fn key never bleeds
    // maskSecondaryFn into synthetic Cmd+V, and tag it so Hotkeys.swift ignores it.
    let src = CGEventSource(stateID: .privateState)
    src?.userData = pasteEventUserData
    let down = CGEvent(keyboardEventSource: src, virtualKey: CGKeyCode(kVK_ANSI_V), keyDown: true)
    let up = CGEvent(keyboardEventSource: src, virtualKey: CGKeyCode(kVK_ANSI_V), keyDown: false)
    down?.flags = .maskCommand
    up?.flags = .maskCommand
    down?.setIntegerValueField(.eventSourceUserData, value: pasteEventUserData)
    up?.setIntegerValueField(.eventSourceUserData, value: pasteEventUserData)
    usleep(30_000)
    down?.post(tap: .cgSessionEventTap)
    up?.post(tap: .cgSessionEventTap)
}

func runPaste() {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let text = String(data: input, encoding: .utf8), !text.isEmpty else {
        emit(["ok": false, "reason": "empty"])
        exit(0)
    }
    let pb = NSPasteboard.general
    let saved = snapshotPasteboard(pb)
    pb.clearContents()
    pb.setString(text, forType: .string)
    let ourCount = pb.changeCount
    if !AXIsProcessTrusted() {
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
        emit(["ok": false, "reason": "accessibility", "onClipboard": true])
        exit(0)
    }
    postCmdV()
    let delay = min(10.0, 0.8 + Double(text.utf8.count) / 1024.0 * 0.05)
    Thread.sleep(forTimeInterval: delay)
    var restored = false
    if pb.changeCount == ourCount {
        restorePasteboard(pb, saved)
        restored = true
    }
    emit(["ok": true, "restored": restored])
}

func runPaster() {
    var savedClipboard: [[NSPasteboard.PasteboardType: Data]]?
    var lastOurCount: Int?
    var restoreWork: DispatchWorkItem?
    var promptedAX = false

    let restoreIfOwned = {
        restoreWork?.cancel()
        restoreWork = nil
        let pb = NSPasteboard.general
        if let saved = savedClipboard, let count = lastOurCount, pb.changeCount == count {
            restorePasteboard(pb, saved)
        }
        savedClipboard = nil
        lastOurCount = nil
    }

    DispatchQueue.global(qos: .userInteractive).async {
        while let line = readLine() {
            guard !line.isEmpty,
                  let data = line.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let id = obj["id"] as? Int else { continue }
            let text = obj["text"] as? String ?? ""
            DispatchQueue.main.sync {
                guard !text.isEmpty else {
                    emit(["id": id, "ok": false, "reason": "empty"])
                    return
                }
                restoreWork?.cancel()
                restoreWork = nil
                let pb = NSPasteboard.general
                if savedClipboard == nil || lastOurCount != pb.changeCount {
                    savedClipboard = snapshotPasteboard(pb)
                }
                pb.clearContents()
                pb.setString(text, forType: .string)
                let ourCount = pb.changeCount
                lastOurCount = ourCount

                if !AXIsProcessTrusted() {
                    savedClipboard = nil
                    lastOurCount = nil
                    if !promptedAX {
                        promptedAX = true
                        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                        _ = AXIsProcessTrustedWithOptions(opts)
                    }
                    emit(["id": id, "ok": false, "reason": "accessibility", "onClipboard": true])
                    return
                }

                postCmdV()
                let settle = min(1.5, 0.40 + Double(text.utf8.count) / 1024.0 * 0.03)
                Thread.sleep(forTimeInterval: settle)

                let restoreDelay = min(10.0, 0.8 + Double(text.utf8.count) / 1024.0 * 0.05)
                let work = DispatchWorkItem {
                    if let saved = savedClipboard, let count = lastOurCount, pb.changeCount == count {
                        restorePasteboard(pb, saved)
                    }
                    savedClipboard = nil
                    lastOurCount = nil
                    restoreWork = nil
                }
                restoreWork = work
                DispatchQueue.main.asyncAfter(deadline: .now() + restoreDelay, execute: work)
                emit(["id": id, "ok": true])
            }
        }
        DispatchQueue.main.sync {
            restoreIfOwned()
            exit(0)
        }
    }
    RunLoop.main.run()
}
