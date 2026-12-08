// Live 16 kHz mono Int16 microphone capture with anti-aliasing decimation,
// automatic hardware-switch reattachment, and post-sleep stall recovery.
import AVFoundation
import Darwin
import Foundation

func runMic() {
    signal(SIGPIPE, SIG_IGN)
    let lock = NSLock()
    var engine = AVAudioEngine()
    var stopped = false
    var buffersReceived = 0
    var lastBufferAt: CFAbsoluteTime = 0
    var lastRecoverAt: CFAbsoluteTime = 0
    var consecutiveFails = 0
    var phase: Double = 0
    var lastSample: Float = 0
    var primed = false
    var readyEmitted = false

    func writePcm16(_ samples: [Float], rate: Double) {
        guard !samples.isEmpty, rate > 0 else { return }
        var outSamples: [Int16] = []
        if abs(rate - 16000.0) < 1.0 {
            outSamples.reserveCapacity(samples.count)
            for s in samples {
                let clamped = max(-1.0, min(1.0, s))
                outSamples.append(Int16(clamped * 32767.0))
            }
        } else {
            let step = rate / 16000.0
            let avgWin = max(1, Int(step.rounded()))
            outSamples.reserveCapacity(Int(Double(samples.count) / step) + 2)
            var pos = phase
            if !primed {
                lastSample = samples[0]
                primed = true
                pos = 0
            }
            while true {
                let i = Int(pos.rounded(.down))
                let bIdx = i + 1
                guard bIdx < samples.count else { break }
                let v: Float
                if avgWin > 1 {
                    let winEnd = min(samples.count - 1, i + avgWin - 1)
                    var sum: Float = 0
                    var cnt = 0
                    for k in i...winEnd {
                        sum += k < 0 ? lastSample : samples[k]
                        cnt += 1
                    }
                    v = max(-1.0, min(1.0, cnt > 0 ? sum / Float(cnt) : 0))
                } else {
                    let a: Float = i < 0 ? lastSample : samples[i]
                    let b = samples[bIdx]
                    let frac = Float(pos - Double(i))
                    v = max(-1.0, min(1.0, a + (b - a) * frac))
                }
                outSamples.append(Int16(v * 32767.0))
                pos += step
            }
            phase = pos - Double(samples.count)
            lastSample = samples[samples.count - 1]
        }
        guard !outSamples.isEmpty else { return }
        outSamples.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var offset = 0
            let total = raw.count
            while offset < total {
                let n = Darwin.write(STDOUT_FILENO, base.advanced(by: offset), total - offset)
                if n <= 0 { break }
                offset += n
            }
        }
    }

    func attachAndStart(eventName: String, freshEngine: Bool = false) -> Bool {
        lock.lock()
        if stopped { lock.unlock(); return false }
        let hadEngine = readyEmitted
        lock.unlock()

        if hadEngine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        if freshEngine || hadEngine {
            engine = AVAudioEngine()
        }
        let eng = engine

        lock.lock()
        if stopped { lock.unlock(); return false }
        phase = 0
        primed = false
        lock.unlock()

        let input = eng.inputNode
        let inFormat = input.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0, inFormat.channelCount > 0 else {
            emitErr(["event": "error", "reason": "no-input-device"])
            return false
        }

        // Request native hardware format (format: nil) so USB/Bluetooth/multi-channel
        // device switches never fail inside AVAudioConverter.
        input.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in
            let n = Int(buffer.frameLength)
            guard n > 0 else { return }
            let rate = buffer.format.sampleRate
            let chCount = max(1, Int(buffer.format.channelCount))
            let interleaved = buffer.format.isInterleaved
            var mono = [Float](repeating: 0, count: n)
            let scale = 1.0 / Float(chCount)
            if let fData = buffer.floatChannelData {
                if interleaved {
                    let ptr = fData[0]
                    for i in 0..<n {
                        var s: Float = 0
                        for c in 0..<chCount { s += ptr[i * chCount + c] }
                        mono[i] = s * scale
                    }
                } else if chCount == 1 {
                    mono = Array(UnsafeBufferPointer(start: fData[0], count: n))
                } else {
                    for c in 0..<chCount {
                        let ptr = fData[c]
                        for i in 0..<n { mono[i] += ptr[i] * scale }
                    }
                }
            } else if let i16Data = buffer.int16ChannelData {
                if interleaved {
                    let ptr = i16Data[0]
                    for i in 0..<n {
                        var s: Float = 0
                        for c in 0..<chCount { s += Float(ptr[i * chCount + c]) / 32768.0 }
                        mono[i] = s * scale
                    }
                } else {
                    for c in 0..<chCount {
                        let ptr = i16Data[c]
                        for i in 0..<n { mono[i] += (Float(ptr[i]) / 32768.0) * scale }
                    }
                }
            } else if let i32Data = buffer.int32ChannelData {
                let norm: Float = 1.0 / 2147483648.0
                if interleaved {
                    let ptr = i32Data[0]
                    for i in 0..<n {
                        var s: Float = 0
                        for c in 0..<chCount { s += Float(ptr[i * chCount + c]) * norm }
                        mono[i] = s * scale
                    }
                } else {
                    for c in 0..<chCount {
                        let ptr = i32Data[c]
                        for i in 0..<n { mono[i] += Float(ptr[i]) * norm * scale }
                    }
                }
            } else {
                return
            }
            lock.lock()
            if !stopped {
                buffersReceived += 1
                lastBufferAt = CFAbsoluteTimeGetCurrent()
                consecutiveFails = 0
                writePcm16(mono, rate: rate)
            }
            lock.unlock()
        }

        do {
            eng.prepare()
            try eng.start()
            let devName = AVCaptureDevice.default(for: .audio)?.localizedName ?? "unknown"
            lock.lock()
            readyEmitted = true
            lastBufferAt = CFAbsoluteTimeGetCurrent()
            lock.unlock()
            emitErr([
                "event": eventName,
                "device": devName,
                "rate": inFormat.sampleRate,
                "channels": inFormat.channelCount,
            ])
            return true
        } catch {
            emitErr(["event": "error", "reason": "start-failed", "message": error.localizedDescription])
            return false
        }
    }

    func triggerRecovery(reason: String) {
        let now = CFAbsoluteTimeGetCurrent()
        lock.lock()
        let okToTry = !stopped && readyEmitted && (now - lastRecoverAt) >= 0.8
        if okToTry { lastRecoverAt = now }
        lock.unlock()
        guard okToTry else { return }
        if attachAndStart(eventName: reason, freshEngine: true) {
            return
        }
        lock.lock()
        consecutiveFails += 1
        let fails = consecutiveFails
        lock.unlock()
        if fails >= 3 {
            emitErr(["event": "error", "reason": "recovery-exhausted", "message": "Audio engine failed to recover after device change or sleep."])
            exit(4)
        }
    }

    let cfgObserver = NotificationCenter.default.addObserver(
        forName: .AVAudioEngineConfigurationChange,
        object: nil,
        queue: nil
    ) { _ in
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
            triggerRecovery(reason: "reconfig")
        }
    }
    _ = cfgObserver

    var watchdogTimer: DispatchSourceTimer? = nil
    let start = {
        guard attachAndStart(eventName: "ready", freshEngine: false) else { exit(2) }
        // Continuous stall watchdog: if CoreAudio stops delivering buffers after sleep/wake
        // or an AirPods/Bluetooth profile switch, rebuild AVAudioEngine automatically.
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 1.0, repeating: 1.5)
        timer.setEventHandler {
            let now = CFAbsoluteTimeGetCurrent()
            lock.lock()
            let initialStall = !stopped && readyEmitted && buffersReceived == 0 && (now - lastBufferAt) >= 0.8
            let midStreamStall = !stopped && readyEmitted && buffersReceived > 0 && (now - lastBufferAt) >= 3.5
            lock.unlock()
            if initialStall || midStreamStall {
                triggerRecovery(reason: "stall-recovery")
            }
        }
        timer.resume()
        watchdogTimer = timer
        _ = watchdogTimer
    }

    exitOnStdinClose {
        lock.lock()
        stopped = true
        let active = readyEmitted
        lock.unlock()
        DispatchQueue.main.sync {
            watchdogTimer?.cancel()
            watchdogTimer = nil
            if active {
                engine.inputNode.removeTap(onBus: 0)
                engine.stop()
            }
        }
    }

    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
        start()
    case .notDetermined:
        AVCaptureDevice.requestAccess(for: .audio) { ok in
            if ok {
                DispatchQueue.main.async { start() }
            } else {
                emitErr(["event": "error", "reason": "denied"])
                exit(3)
            }
        }
    default:
        emitErr(["event": "error", "reason": "denied"])
        exit(3)
    }
    RunLoop.main.run()
}
