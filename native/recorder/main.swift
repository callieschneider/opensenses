// opensenses-recorder: crash-safe 2-channel meeting recorder (left = mic, right = system audio).
// Protocol (NDJSON):
//   stdin:  {"cmd":"start","dir":"/path","micOnly":false} | {"cmd":"stop"} | {"cmd":"quit"}
//   stdout: {"type":"ready"} | {"type":"rec","state":"started"|"stopped",...} | {"type":"level",...} | {"type":"err",...}
import AVFoundation
import Foundation

Emit.hijackStdout()
setvbuf(stdout, nil, _IOLBF, 0)

final class ChannelBuffer {
    private let lock = NSLock()
    private var chunks: [(samples: [Float], rate: Double)] = []
    func append(_ samples: [Float], rate: Double) {
        lock.lock()
        chunks.append((samples, rate))
        lock.unlock()
    }
    func drain() -> [(samples: [Float], rate: Double)] {
        lock.lock()
        defer { lock.unlock() }
        let out = chunks
        chunks = []
        return out
    }
}

final class Recorder {
    private let micRaw = ChannelBuffer()
    private let sysRaw = ChannelBuffer()
    private let micResampler = Resampler()
    private let sysResampler = Resampler()
    private var micPending: [Float] = []
    private var sysPending: [Float] = []
    private var micTotal = 0
    private var sysTotal = 0
    private var micDelivered = false
    private var sysDelivered = false
    private var micWarned = false
    private var sysWarned = false
    private var micOnly = false
    private var wav: SafeWav?
    private var tap: SystemTap?
    private var mic: MicCapture?
    private var timer: DispatchSourceTimer?
    private var t0 = Date()
    private var dir: URL?
    private var lastLevel = Date()
    private var micPeak: Float = 0
    private var sysPeak: Float = 0
    private let q = DispatchQueue(label: "dev.opensenses.recorder")

    func start(dir path: String, micOnly: Bool) {
        q.sync {
            guard wav == nil else { Emit.err("already recording"); return }
            let d = URL(fileURLWithPath: path)
            do {
                try FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
                wav = try SafeWav(url: d.appendingPathComponent("audio.wav"))
            } catch {
                Emit.err("could not open recording file: \(error.localizedDescription)")
                return
            }
            self.dir = d
            self.micOnly = micOnly
            micTotal = 0; sysTotal = 0
            micDelivered = false; sysDelivered = micOnly
            micWarned = false; sysWarned = false
            micPending = []; sysPending = []
            micResampler.reset(); sysResampler.reset()
            t0 = Date()

            if !micOnly {
                let sb = sysRaw
                let t = SystemTap { s, r in sb.append(s, rate: r) }
                do { try t.start(); tap = t } catch { Emit.err("system audio: \(error.localizedDescription)") }
            }
            let mb = micRaw
            let m = MicCapture(useAEC: false) { s, r in mb.append(s, rate: r) }
            do { try m.start(); mic = m } catch { Emit.err("microphone: \(error.localizedDescription)") }

            writeState("recording")
            let tm = DispatchSource.makeTimerSource(queue: q)
            tm.schedule(deadline: .now() + 0.25, repeating: 0.25)
            tm.setEventHandler { [weak self] in self?.drain(final: false) }
            tm.resume()
            timer = tm
            Emit.event(["type": "rec", "state": "started", "dir": d.path, "system": tap != nil, "mic": mic != nil])
        }
    }

    func stop() {
        q.sync {
            guard let w = wav else { return }
            timer?.cancel(); timer = nil
            mic?.stop(); mic = nil
            tap?.stop(); tap = nil
            drain(final: true)
            w.close()
            wav = nil
            let secs = Double(w.frames) / 16000
            writeState("stopped", seconds: secs)
            Emit.event(["type": "rec", "state": "stopped", "dir": dir?.path ?? "", "seconds": secs, "file": w.url.path])
        }
    }

    private func writeState(_ state: String, seconds: Double? = nil) {
        guard let d = dir else { return }
        var obj: [String: Any] = [
            "state": state,
            "startedAt": ISO8601DateFormatter().string(from: t0),
            "channels": ["left": "mic", "right": micOnly ? "silence (mic-only)" : "system audio"],
        ]
        if let s = seconds {
            obj["seconds"] = s
            obj["stoppedAt"] = ISO8601DateFormatter().string(from: Date())
        }
        if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted]) {
            try? data.write(to: d.appendingPathComponent("recording.json"), options: .atomic)
        }
    }

    private func drain(final: Bool) {
        var mic16: [Float] = []
        for c in micRaw.drain() { mic16.append(contentsOf: micResampler.process(c.samples, rate: c.rate)) }
        var sys16: [Float] = []
        for c in sysRaw.drain() { sys16.append(contentsOf: sysResampler.process(c.samples, rate: c.rate)) }
        let expected = Int(Date().timeIntervalSince(t0) * Resampler.targetRate)
        if !micDelivered {
            if !mic16.isEmpty {
                micDelivered = true
                mic16.insert(contentsOf: [Float](repeating: 0, count: max(0, expected - micTotal - mic16.count)), at: 0)
            } else if Date().timeIntervalSince(t0) > 10 {
                if !micWarned { micWarned = true; Emit.err("microphone delivered no audio; check Microphone permission") }
                mic16 = [Float](repeating: 0, count: max(0, expected - micTotal))
            }
        }
        if micOnly {
            sys16 = [Float](repeating: 0, count: max(0, micTotal + mic16.count - sysTotal))
        } else if !sysDelivered {
            if !sys16.isEmpty {
                sysDelivered = true
                sys16.insert(contentsOf: [Float](repeating: 0, count: max(0, expected - sysTotal - sys16.count)), at: 0)
            } else if Date().timeIntervalSince(t0) > 10 {
                if !sysWarned { sysWarned = true; Emit.err("system audio delivered nothing; check System Audio permission") }
                sys16 = [Float](repeating: 0, count: max(0, expected - sysTotal))
            }
        }
        micTotal += mic16.count
        sysTotal += sys16.count
        for s in mic16 { micPeak = max(micPeak, abs(s)) }
        for s in sys16 { sysPeak = max(sysPeak, abs(s)) }
        micPending.append(contentsOf: mic16)
        sysPending.append(contentsOf: sys16)
        let n = min(micPending.count, sysPending.count)
        if n > 0 {
            wav?.write(mic: Array(micPending.prefix(n)), sys: Array(sysPending.prefix(n)))
            micPending.removeFirst(n)
            sysPending.removeFirst(n)
        }
        if final, !micPending.isEmpty || !sysPending.isEmpty {
            let m = max(micPending.count, sysPending.count)
            micPending.append(contentsOf: [Float](repeating: 0, count: m - micPending.count))
            sysPending.append(contentsOf: [Float](repeating: 0, count: m - sysPending.count))
            wav?.write(mic: micPending, sys: sysPending)
            micPending = []; sysPending = []
        }
        if Date().timeIntervalSince(lastLevel) >= 1 {
            lastLevel = Date()
            Emit.event(["type": "level", "mic": Double(micPeak), "sys": Double(sysPeak), "seconds": Double(wav?.frames ?? 0) / 16000])
            micPeak = 0; sysPeak = 0
        }
    }
}

let recorder = Recorder()

for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { recorder.stop(); exit(0) }
    src.resume()
    _ = Unmanaged.passRetained(src)
}

Emit.event(["type": "ready", "pid": ProcessInfo.processInfo.processIdentifier])

DispatchQueue.global().async {
    while let line = readLine(strippingNewline: true) {
        guard let data = line.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let cmd = obj["cmd"] as? String else { continue }
        switch cmd {
        case "start":
            guard let dir = obj["dir"] as? String else { Emit.err("start needs dir"); continue }
            recorder.start(dir: dir, micOnly: (obj["micOnly"] as? Bool) ?? false)
        case "stop":
            recorder.stop()
        case "quit":
            recorder.stop()
            exit(0)
        default:
            Emit.err("unknown cmd \(cmd)")
        }
    }
    recorder.stop()
    exit(0)
}
dispatchMain()
