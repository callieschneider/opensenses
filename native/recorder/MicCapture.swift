// Microphone capture via AVAudioEngine.
// Hardware voice processing (AEC) defaults to off so macOS never ducks system playback;
// speaker bleed into the microphone is filtered downstream during transcription.
import AVFoundation
import Foundation

final class MicCapture {
    private var engine: AVAudioEngine?
    private let onSamples: (_ samples: [Float], _ rate: Double) -> Void
    private let useAEC: Bool

    init(useAEC: Bool, onSamples: @escaping (_ samples: [Float], _ rate: Double) -> Void) {
        self.useAEC = useAEC
        self.onSamples = onSamples
    }

    func start() throws {
        guard engine == nil else { return }
        let eng = AVAudioEngine()
        let input = eng.inputNode
        if useAEC {
            do {
                try input.setVoiceProcessingEnabled(true)
                input.voiceProcessingOtherAudioDuckingConfiguration =
                    AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
                        enableAdvancedDucking: false,
                        duckingLevel: .min
                    )
            } catch {
                Emit.err("mic AEC unavailable: \(error.localizedDescription)")
            }
        }
        let fmt = input.outputFormat(forBus: 0)
        let handler = onSamples
        input.installTap(onBus: 0, bufferSize: 2048, format: fmt) { buffer, _ in
            guard let ch = buffer.floatChannelData else { return }
            let n = Int(buffer.frameLength)
            guard n > 0 else { return }
            handler(Array(UnsafeBufferPointer(start: ch[0], count: n)), buffer.format.sampleRate)
        }
        try eng.start()
        engine = eng
    }

    func stop() {
        guard let eng = engine else { return }
        eng.inputNode.removeTap(onBus: 0)
        eng.stop()
        engine = nil
    }
}
