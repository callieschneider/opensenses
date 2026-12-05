// NDJSON stdout emitter for opensenses-recorder.
// Redirects fd 1 to stderr at boot so library diagnostics never corrupt the event stream.
import Foundation

enum Emit {
    private static let q = DispatchQueue(label: "dev.opensenses.recorder.emit")
    private static var out = FileHandle.standardOutput

    static func hijackStdout() {
        let real = dup(1)
        dup2(2, 1)
        out = FileHandle(fileDescriptor: real, closeOnDealloc: false)
    }

    static func event(_ obj: [String: Any]) {
        q.sync {
            guard let data = try? JSONSerialization.data(withJSONObject: obj) else { return }
            out.write(data)
            out.write(Data([0x0A]))
        }
    }

    static func err(_ msg: String) {
        event(["type": "err", "msg": msg])
    }
}
