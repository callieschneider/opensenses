// macOS TCC permission probes and interactive permission requests.
import AVFoundation
import ApplicationServices
import Darwin
import Foundation

func micStatusString() -> String {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not-asked"
    @unknown default: return "unknown"
    }
}

func cameraStatusString() -> String {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not-asked"
    @unknown default: return "unknown"
    }
}

// Core Audio process-tap system audio permission (kTCCServiceAudioCapture).
private typealias TCCPreflightFn = @convention(c) (CFString, CFDictionary?) -> CInt
private typealias TCCRequestFn = @convention(c) (CFString, CFDictionary?, @escaping @convention(block) (Bool) -> Void) -> Void

private let tccHandle: UnsafeMutableRawPointer? = dlopen(
    "/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC",
    RTLD_NOW
)

func systemAudioStatusString() -> String {
    guard let h = tccHandle, let sym = dlsym(h, "TCCAccessPreflight") else { return "unknown" }
    let preflight = unsafeBitCast(sym, to: TCCPreflightFn.self)
    switch preflight("kTCCServiceAudioCapture" as CFString, nil) {
    case 0: return "granted"
    case 1: return "denied"
    case 2: return "not-asked"
    default: return "unknown"
    }
}

func requestSystemAudioStatus() -> String {
    let cur = systemAudioStatusString()
    if cur == "granted" { return cur }
    guard let h = tccHandle, let sym = dlsym(h, "TCCAccessRequest") else { return cur }
    let req = unsafeBitCast(sym, to: TCCRequestFn.self)
    let sema = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var grantedByPrompt = false
    req("kTCCServiceAudioCapture" as CFString, nil) { granted in
        lock.lock()
        grantedByPrompt = granted
        lock.unlock()
        sema.signal()
    }
    let waited = sema.wait(timeout: .now() + 60)
    if waited == .success {
        lock.lock()
        let ok = grantedByPrompt
        lock.unlock()
        if ok { return "granted" }
    }
    return systemAudioStatusString()
}
