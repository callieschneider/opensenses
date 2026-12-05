// Phase-continuous linear resampler to 16 kHz mono Float32.
import Foundation

final class Resampler {
    static let targetRate: Double = 16000
    private var phase: Double = 0
    private var last: Float = 0
    private var primed = false

    func process(_ input: [Float], rate: Double) -> [Float] {
        guard !input.isEmpty else { return [] }
        if rate == Resampler.targetRate { return input }
        let step = rate / Resampler.targetRate
        var out: [Float] = []
        out.reserveCapacity(Int(Double(input.count) / step) + 2)
        var pos = phase
        if !primed {
            last = input[0]
            primed = true
            pos = 0
        }
        while true {
            let i = Int(pos.rounded(.down))
            let bIdx = i + 1
            guard bIdx < input.count else { break }
            let a: Float = i < 0 ? last : input[i]
            let b = input[bIdx]
            let frac = Float(pos - Double(i))
            out.append(a + (b - a) * frac)
            pos += step
        }
        phase = pos - Double(input.count)
        last = input[input.count - 1]
        return out
    }

    func reset() {
        phase = 0
        last = 0
        primed = false
    }
}
