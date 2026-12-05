// Crash-safe stereo 16 kHz Int16 WAV writer whose RIFF/data headers sync every two seconds.
import Foundation

final class SafeWav {
    private let fh: FileHandle
    private(set) var frames: Int = 0
    private var sinceSync = 0
    let url: URL

    init(url: URL) throws {
        self.url = url
        FileManager.default.createFile(atPath: url.path, contents: nil)
        fh = try FileHandle(forWritingTo: url)
        fh.write(SafeWav.header(dataBytes: 0))
    }

    static func header(dataBytes: Int) -> Data {
        var d = Data()
        func u32(_ v: Int) { var x = UInt32(v).littleEndian; d.append(Data(bytes: &x, count: 4)) }
        func u16(_ v: Int) { var x = UInt16(v).littleEndian; d.append(Data(bytes: &x, count: 2)) }
        d.append("RIFF".data(using: .ascii)!)
        u32(36 + dataBytes)
        d.append("WAVEfmt ".data(using: .ascii)!)
        u32(16)
        u16(1)
        u16(2)
        u32(16000)
        u32(16000 * 4)
        u16(4)
        u16(16)
        d.append("data".data(using: .ascii)!)
        u32(dataBytes)
        return d
    }

    func write(mic: [Float], sys: [Float]) {
        let n = min(mic.count, sys.count)
        guard n > 0 else { return }
        var pcm = [Int16](repeating: 0, count: n * 2)
        for i in 0..<n {
            pcm[i * 2] = Int16(max(-1, min(1, mic[i])) * 32767)
            pcm[i * 2 + 1] = Int16(max(-1, min(1, sys[i])) * 32767)
        }
        pcm.withUnsafeBufferPointer { fh.write(Data(buffer: $0)) }
        frames += n
        sinceSync += n
        if sinceSync >= 32000 { sync() }
    }

    func sync() {
        sinceSync = 0
        let bytes = frames * 4
        fh.seek(toFileOffset: 4)
        fh.write(withUnsafeBytes(of: UInt32(36 + bytes).littleEndian) { Data($0) })
        fh.seek(toFileOffset: 40)
        fh.write(withUnsafeBytes(of: UInt32(bytes).littleEndian) { Data($0) })
        fh.seekToEndOfFile()
        fh.synchronizeFile()
    }

    func close() {
        sync()
        fh.closeFile()
    }
}
