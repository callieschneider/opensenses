// Core Audio property query helpers for SystemTap.
import AudioToolbox
import CoreAudio
import Foundation

struct TapError: LocalizedError {
    let msg: String
    init(_ msg: String) { self.msg = msg }
    var errorDescription: String? { msg }
}

func defaultOutputDeviceUID() throws -> String {
    guard let devID: AudioDeviceID = getCoreAudioProperty(
        AudioObjectID(kAudioObjectSystemObject),
        kAudioHardwarePropertyDefaultOutputDevice
    ) else {
        throw TapError("no default output device")
    }
    guard let uid: CFString = getCoreAudioProperty(devID, kAudioDevicePropertyDeviceUID) else {
        throw TapError("default output device has no UID")
    }
    return uid as String
}

func coreAudioDeviceWithUID(_ uid: String) -> AudioDeviceID? {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var cf = uid as CFString
    var devID = AudioDeviceID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    let status = withUnsafeMutablePointer(to: &cf) { cfPtr in
        AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &addr,
            UInt32(MemoryLayout<CFString>.size),
            cfPtr,
            &size,
            &devID
        )
    }
    return (status == noErr && devID != kAudioObjectUnknown) ? devID : nil
}

func firstInputStreamID(of devID: AudioObjectID) -> AudioObjectID? {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreams,
        mScope: kAudioObjectPropertyScopeInput,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(devID, &addr, 0, nil, &size) == noErr, size > 0 else { return nil }
    var streams = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(devID, &addr, 0, nil, &size, &streams) == noErr else { return nil }
    return streams.first
}

func getCoreAudioProperty<T>(
    _ objID: AudioObjectID,
    _ selector: AudioObjectPropertySelector,
    scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
) -> T? {
    var addr = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain
    )
    var size = UInt32(MemoryLayout<T>.size)
    let mem = UnsafeMutablePointer<T>.allocate(capacity: 1)
    defer { mem.deallocate() }
    let status = AudioObjectGetPropertyData(objID, &addr, 0, nil, &size, mem)
    guard status == noErr else { return nil }
    return mem.pointee
}
