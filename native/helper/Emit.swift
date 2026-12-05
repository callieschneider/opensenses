// JSON line emitters and parent-disconnect lifecycle guard for opensenses-helper.
import Darwin
import Foundation

func emit(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj),
       let s = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
    }
}

func emitErr(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj),
       let s = String(data: data, encoding: .utf8) {
        FileHandle.standardError.write((s + "\n").data(using: .utf8)!)
    }
}

// Exit cleanly when the parent app closes stdin so helpers are never orphaned.
func exitOnStdinClose(_ onClose: @escaping () -> Void = {}) {
    DispatchQueue.global().async {
        while true {
            let data = FileHandle.standardInput.availableData
            if data.isEmpty { break }
        }
        onClose()
        exit(0)
    }
}
