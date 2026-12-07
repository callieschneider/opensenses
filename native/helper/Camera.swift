// On-device camera enumeration and single-frame JPEG capture via AVFoundation.
// Enumerating cameras never turns on the camera LED. Capturing opens an AVCaptureSession
// only long enough for auto-exposure/AWB to settle, writes one resized JPEG atomically,
// and stops the session right away so the green camera indicator turns off.
import AVFoundation
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers

private func cameraDiscoveryTypes() -> [AVCaptureDevice.DeviceType] {
    var types: [AVCaptureDevice.DeviceType] = [.builtInWideAngleCamera]
    if #available(macOS 14.0, *) {
        types.append(.external)
        types.append(.continuityCamera)
        types.append(.deskViewCamera)
    } else {
        types.append(.externalUnknown)
    }
    return types
}

private func discoverCameraDevices() -> [AVCaptureDevice] {
    let session = AVCaptureDevice.DiscoverySession(
        deviceTypes: cameraDiscoveryTypes(),
        mediaType: .video,
        position: .unspecified
    )
    return session.devices
}

private func cameraKindString(_ device: AVCaptureDevice) -> String {
    if device.deviceType == .builtInWideAngleCamera { return "built-in" }
    if #available(macOS 14.0, *) {
        if device.deviceType == .continuityCamera { return "continuity" }
        if device.deviceType == .deskViewCamera { return "desk-view" }
        if device.deviceType == .external { return "external" }
    }
    return "external"
}

private func cameraPositionString(_ pos: AVCaptureDevice.Position) -> String {
    switch pos {
    case .front: return "front"
    case .back: return "back"
    default: return "unspecified"
    }
}

func runCameras() {
    let devices = discoverCameraDevices()
    let defaultId = AVCaptureDevice.default(for: .video)?.uniqueID ?? ""
    let out: [[String: Any]] = devices.map { d in
        [
            "id": d.uniqueID,
            "name": d.localizedName,
            "modelId": d.modelID,
            "manufacturer": d.manufacturer,
            "kind": cameraKindString(d),
            "position": cameraPositionString(d.position),
            "isDefault": d.uniqueID == defaultId,
            "connected": d.isConnected,
            "suspended": d.isSuspended,
        ]
    }
    if let data = try? JSONSerialization.data(withJSONObject: out),
       let s = String(data: data, encoding: .utf8) {
        print(s)
    } else {
        print("[]")
    }
}

private final class SingleFrameGrabber: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    private let device: AVCaptureDevice
    private let maxWidth: Int
    private let minFrames: Int
    private let warmupSec: TimeInterval
    private let maxSettleSec: TimeInterval
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private let lock = NSLock()
    private let doneSema = DispatchSemaphore(value: 0)
    private var firstFrameAt: Date?
    private var frameCount = 0
    private var finished = false
    private(set) var capturedCGImage: CGImage?
    private(set) var totalFrames = 0

    init(device: AVCaptureDevice, maxWidth: Int, warmupMs: Int) {
        self.device = device
        self.maxWidth = maxWidth
        self.warmupSec = Double(warmupMs) / 1000.0
        self.minFrames = warmupMs > 0 ? 4 : 1
        self.maxSettleSec = min(max(self.warmupSec + 0.6, self.warmupSec), 2.5)
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        lock.lock()
        if finished {
            lock.unlock()
            return
        }
        frameCount += 1
        let now = Date()
        if firstFrameAt == nil { firstFrameAt = now }
        let elapsed = now.timeIntervalSince(firstFrameAt ?? now)
        let readyByTime = elapsed >= warmupSec && frameCount >= minFrames
        let settled = !device.isAdjustingExposure || elapsed >= maxSettleSec
        if !readyByTime || !settled {
            lock.unlock()
            return
        }
        guard let pixelBuf = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            lock.unlock()
            return
        }
        var image = CIImage(cvImageBuffer: pixelBuf)
        let extent = image.extent
        if Int(extent.width) > maxWidth && extent.width > 0 {
            let scale = CGFloat(maxWidth) / extent.width
            image = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        }
        capturedCGImage = ciContext.createCGImage(image, from: image.extent)
        totalFrames = frameCount
        finished = true
        lock.unlock()
        doneSema.signal()
    }

    func wait(timeoutSec: TimeInterval) -> Bool {
        return doneSema.wait(timeout: .now() + timeoutSec) == .success
    }
}

private func writeJpeg(cg: CGImage, outPath: String, quality: Double) -> (Int, Int, Int)? {
    let outUrl = URL(fileURLWithPath: outPath)
    let tmpUrl = URL(fileURLWithPath: outPath + ".tmp")
    try? FileManager.default.createDirectory(at: outUrl.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? FileManager.default.removeItem(at: tmpUrl)

    guard let dest = CGImageDestinationCreateWithURL(tmpUrl as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
        return nil
    }
    let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
    CGImageDestinationAddImage(dest, cg, opts as CFDictionary)
    guard CGImageDestinationFinalize(dest) else {
        try? FileManager.default.removeItem(at: tmpUrl)
        return nil
    }
    do {
        if FileManager.default.fileExists(atPath: outUrl.path) {
            try FileManager.default.removeItem(at: outUrl)
        }
        try FileManager.default.moveItem(at: tmpUrl, to: outUrl)
        let attrs = try FileManager.default.attributesOfItem(atPath: outUrl.path)
        let size = (attrs[.size] as? NSNumber)?.intValue ?? 0
        return (cg.width, cg.height, size)
    } catch {
        try? FileManager.default.removeItem(at: tmpUrl)
        return nil
    }
}

func runCameraCapture(_ args: [String]) {
    var deviceId = ""
    var outPath = ""
    var maxWidth = 1600
    var quality = 0.85
    var warmupMs = 650
    var timeoutMs = 12000

    var i = 0
    while i < args.count {
        let a = args[i]
        if a == "--device", i + 1 < args.count { deviceId = args[i + 1]; i += 2 }
        else if a == "--out", i + 1 < args.count { outPath = args[i + 1]; i += 2 }
        else if a == "--max-width", i + 1 < args.count {
            maxWidth = max(320, min(4096, Int(args[i + 1]) ?? 1600)); i += 2
        } else if a == "--quality", i + 1 < args.count {
            let raw = Double(args[i + 1]) ?? 85
            quality = raw > 1.0 ? max(0.1, min(1.0, raw / 100.0)) : max(0.1, min(1.0, raw))
            i += 2
        } else if a == "--warmup-ms", i + 1 < args.count {
            warmupMs = max(0, min(4000, Int(args[i + 1]) ?? 650)); i += 2
        } else if a == "--timeout-ms", i + 1 < args.count {
            timeoutMs = max(2000, min(20000, Int(args[i + 1]) ?? 12000)); i += 2
        } else {
            i += 1
        }
    }

    if deviceId.isEmpty || outPath.isEmpty {
        emit(["ok": false, "reason": "bad-args", "error": "Pass --device <uniqueID> and --out <path>."])
        return
    }

    let perm = cameraStatusString()
    if perm != "granted" {
        emit(["ok": false, "reason": perm, "error": "Camera permission is \(perm). Grant Camera access in System Settings."])
        return
    }

    guard let device = discoverCameraDevices().first(where: { $0.uniqueID == deviceId }) else {
        emit(["ok": false, "reason": "offline", "error": "Requested camera is not connected."])
        return
    }
    if !device.isConnected || device.isSuspended {
        emit(["ok": false, "reason": "offline", "error": "Requested camera is currently offline or suspended."])
        return
    }

    let t0 = Date()
    let session = AVCaptureSession()
    session.beginConfiguration()
    if session.canSetSessionPreset(.high) {
        session.sessionPreset = .high
    } else if session.canSetSessionPreset(.hd1280x720) {
        session.sessionPreset = .hd1280x720
    }

    let input: AVCaptureDeviceInput
    do {
        input = try AVCaptureDeviceInput(device: device)
    } catch {
        emit(["ok": false, "reason": "device-error", "error": "Could not open camera: \(error.localizedDescription)"])
        return
    }
    guard session.canAddInput(input) else {
        emit(["ok": false, "reason": "device-error", "error": "Could not attach camera input to capture session."])
        return
    }
    session.addInput(input)

    let output = AVCaptureVideoDataOutput()
    output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
    output.alwaysDiscardsLateVideoFrames = true

    let queue = DispatchQueue(label: "dev.opensenses.camera.capture")
    let grabber = SingleFrameGrabber(device: device, maxWidth: maxWidth, warmupMs: warmupMs)
    output.setSampleBufferDelegate(grabber, queue: queue)
    guard session.canAddOutput(output) else {
        emit(["ok": false, "reason": "device-error", "error": "Could not attach video output to capture session."])
        return
    }
    session.addOutput(output)
    session.commitConfiguration()

    session.startRunning()
    let gotFrame = grabber.wait(timeoutSec: Double(timeoutMs) / 1000.0)
    output.setSampleBufferDelegate(nil, queue: nil)
    session.stopRunning()

    guard gotFrame else {
        emit(["ok": false, "reason": "timeout", "error": "Camera timed out before delivering a frame."])
        return
    }
    guard let cg = grabber.capturedCGImage,
          let (w, h, bytes) = writeJpeg(cg: cg, outPath: outPath, quality: quality) else {
        emit(["ok": false, "reason": "encode-error", "error": "Failed to encode captured camera frame as JPEG."])
        return
    }
    let elapsedMs = Int(Date().timeIntervalSince(t0) * 1000)
    emit([
        "ok": true,
        "path": outPath,
        "deviceId": device.uniqueID,
        "deviceName": device.localizedName,
        "width": w,
        "height": h,
        "bytes": bytes,
        "frames": grabber.totalFrames,
        "elapsedMs": elapsedMs,
    ])
}
