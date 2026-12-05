// System audio capture via Core Audio process taps (macOS 14.2+).
// Uses a private aggregate device and IOProc with continuous host-clock sample-rate
// verification so Bluetooth HFP/A2DP rate transitions never skew playback speed.
import AudioToolbox
import CoreAudio
import Foundation

final class SystemTap {
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private let onSamples: (_ samples: [Float], _ rate: Double) -> Void
    private var running = false
    private let q = DispatchQueue(label: "dev.opensenses.recorder.systap")
    private var defaultOutListener: AudioObjectPropertyListenerBlock?
    private var formatListener: AudioObjectPropertyListenerBlock?
    private var listenedObjects: [(AudioObjectID, AudioObjectPropertyAddress)] = []
    private var rebuildScheduled = false

    private let rateLock = NSLock()
    private var _rate: Double = 48000
    private var rate: Double {
        get { rateLock.lock(); defer { rateLock.unlock() }; return _rate }
        set { rateLock.lock(); _rate = newValue; rateLock.unlock() }
    }

    private var measAnchorHost: UInt64 = 0
    private var measFrames: Double = 0
    private static let hostToSec: Double = {
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        return Double(info.numer) / Double(info.denom) / 1e9
    }()
    private static let commonRates: [Double] = [8000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000]

    init(onSamples: @escaping (_ samples: [Float], _ rate: Double) -> Void) {
        self.onSamples = onSamples
    }

    func start() throws {
        try q.sync {
            guard !running else { return }
            try build()
            running = true
        }
        installDefaultOutputListener()
    }

    func stop() {
        q.sync {
            running = false
            teardown()
        }
    }

    private func resetRateMeasure() {
        rateLock.lock()
        measAnchorHost = 0
        measFrames = 0
        rateLock.unlock()
    }

    private func measuredRate(frames: Int, hostTime: UInt64) -> Double {
        rateLock.lock()
        defer { rateLock.unlock() }
        if measAnchorHost == 0 || hostTime <= measAnchorHost {
            measAnchorHost = hostTime
            measFrames = 0
            return _rate
        }
        measFrames += Double(frames)
        let elapsed = Double(hostTime - measAnchorHost) * Self.hostToSec
        guard elapsed >= 1.0 else { return _rate }
        let measured = measFrames / elapsed
        let snapped = Self.commonRates.min(by: { abs($0 - measured) < abs($1 - measured) }) ?? measured
        let effective = abs(snapped - measured) / measured < 0.05 ? snapped : measured
        if abs(effective - _rate) / _rate > 0.04 {
            FileHandle.standardError.write(Data(
                "systap: measured rate \(Int(measured)) Hz (claimed \(Int(_rate))), adjusting to \(Int(effective))\n".utf8
            ))
            _rate = effective
        }
        if elapsed >= 10 {
            measAnchorHost = hostTime
            measFrames = 0
        }
        return _rate
    }

    private func build() throws {
        let desc = CATapDescription(monoGlobalTapButExcludeProcesses: [])
        desc.name = "opensenses-recorder-tap"
        desc.isPrivate = true
        desc.muteBehavior = .unmuted
        var newTap = AudioObjectID(kAudioObjectUnknown)
        var status = AudioHardwareCreateProcessTap(desc, &newTap)
        guard status == noErr, newTap != kAudioObjectUnknown else {
            throw TapError("AudioHardwareCreateProcessTap failed (\(status)) - grant System Audio Recording permission")
        }
        tapID = newTap

        let outUID: String
        do {
            outUID = try defaultOutputDeviceUID()
        } catch {
            teardown()
            throw error
        }
        let aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey as String: "opensenses-recorder-agg",
            kAudioAggregateDeviceUIDKey as String: "dev.opensenses.recorder.agg.\(UUID().uuidString)",
            kAudioAggregateDeviceMainSubDeviceKey as String: outUID,
            kAudioAggregateDeviceIsPrivateKey as String: true,
            kAudioAggregateDeviceIsStackedKey as String: false,
            kAudioAggregateDeviceTapAutoStartKey as String: true,
            kAudioAggregateDeviceSubDeviceListKey as String: [
                [kAudioSubDeviceUIDKey as String: outUID]
            ],
            kAudioAggregateDeviceTapListKey as String: [
                [
                    kAudioSubTapUIDKey as String: desc.uuid.uuidString,
                    kAudioSubTapDriftCompensationKey as String: true,
                ]
            ],
        ]
        var newAgg = AudioObjectID(kAudioObjectUnknown)
        status = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &newAgg)
        guard status == noErr, newAgg != kAudioObjectUnknown else {
            teardown()
            throw TapError("AudioHardwareCreateAggregateDevice failed (\(status))")
        }
        aggID = newAgg

        var trueRate: Double = 0
        if let streamID = firstInputStreamID(of: aggID),
           let asbd: AudioStreamBasicDescription = getCoreAudioProperty(streamID, kAudioStreamPropertyVirtualFormat) {
            trueRate = asbd.mSampleRate
        }
        if trueRate <= 0, let asbd: AudioStreamBasicDescription = getCoreAudioProperty(tapID, kAudioTapPropertyFormat) {
            trueRate = asbd.mSampleRate
        }
        if trueRate <= 0 { trueRate = 48000 }
        rate = trueRate
        FileHandle.standardError.write(Data("systap: capturing at \(Int(trueRate)) Hz\n".utf8))

        let handler = onSamples
        resetRateMeasure()
        var procID: AudioDeviceIOProcID?
        status = AudioDeviceCreateIOProcIDWithBlock(&procID, aggID, nil) { [weak self] inNow, inInputData, _, _, _ in
            guard let self else { return }
            let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
            var deliveryFrames = 0
            for buf in abl {
                let ch = max(1, Int(buf.mNumberChannels))
                deliveryFrames = max(deliveryFrames, Int(buf.mDataByteSize) / MemoryLayout<Float>.size / ch)
            }
            let r = self.measuredRate(frames: deliveryFrames, hostTime: inNow.pointee.mHostTime)
            for buf in abl {
                guard let data = buf.mData else { continue }
                let n = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
                guard n > 0 else { continue }
                let ptr = data.bindMemory(to: Float.self, capacity: n)
                let ch = max(1, Int(buf.mNumberChannels))
                if ch == 1 {
                    handler(Array(UnsafeBufferPointer(start: ptr, count: n)), r)
                } else {
                    let frames = n / ch
                    var mono = [Float](repeating: 0, count: frames)
                    for f in 0..<frames {
                        var acc: Float = 0
                        for c in 0..<ch { acc += ptr[f * ch + c] }
                        mono[f] = acc / Float(ch)
                    }
                    handler(mono, r)
                }
            }
        }
        guard status == noErr, let pid = procID else {
            teardown()
            throw TapError("AudioDeviceCreateIOProcIDWithBlock failed (\(status))")
        }
        ioProcID = pid

        status = AudioDeviceStart(aggID, pid)
        guard status == noErr else {
            teardown()
            throw TapError("AudioDeviceStart failed (\(status))")
        }
        installFormatListeners(outputUID: outUID)
    }

    private func teardown() {
        removeFormatListeners()
        if let pid = ioProcID, aggID != kAudioObjectUnknown {
            AudioDeviceStop(aggID, pid)
            AudioDeviceDestroyIOProcID(aggID, pid)
        }
        ioProcID = nil
        if aggID != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(aggID)
            aggID = kAudioObjectUnknown
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = kAudioObjectUnknown
        }
    }

    private func scheduleRebuild(_ why: String) {
        q.async {
            guard self.running, !self.rebuildScheduled else { return }
            self.rebuildScheduled = true
            self.q.asyncAfter(deadline: .now() + 0.4) {
                self.rebuildScheduled = false
                guard self.running else { return }
                FileHandle.standardError.write(Data("systap: rebuilding (\(why))\n".utf8))
                self.teardown()
                do {
                    try self.build()
                } catch {
                    Emit.err("system tap rebuild failed: \(error.localizedDescription)")
                }
            }
        }
    }

    private func installFormatListeners(outputUID: String) {
        if formatListener == nil {
            formatListener = { [weak self] _, _ in self?.scheduleRebuild("format change") }
        }
        guard let block = formatListener else { return }
        var targets: [(AudioObjectID, AudioObjectPropertySelector)] = [
            (tapID, kAudioTapPropertyFormat),
            (aggID, kAudioDevicePropertyNominalSampleRate),
        ]
        if let devID = coreAudioDeviceWithUID(outputUID) {
            targets.append((devID, kAudioDevicePropertyNominalSampleRate))
        }
        if let streamID = firstInputStreamID(of: aggID) {
            targets.append((streamID, kAudioStreamPropertyVirtualFormat))
        }
        for (obj, sel) in targets {
            var addr = AudioObjectPropertyAddress(
                mSelector: sel,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            if AudioObjectAddPropertyListenerBlock(obj, &addr, q, block) == noErr {
                listenedObjects.append((obj, addr))
            }
        }
    }

    private func removeFormatListeners() {
        guard let block = formatListener else { return }
        for (obj, addr) in listenedObjects {
            var a = addr
            AudioObjectRemovePropertyListenerBlock(obj, &a, q, block)
        }
        listenedObjects = []
    }

    private func installDefaultOutputListener() {
        guard defaultOutListener == nil else { return }
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            self?.scheduleRebuild("default output changed")
        }
        defaultOutListener = block
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, q, block)
    }
}
