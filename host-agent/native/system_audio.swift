import AVFoundation
import CoreGraphics
import Darwin
import Foundation
import ScreenCaptureKit

// stdout belongs exclusively to the parent: a startup marker, then interleaved
// 48 kHz stereo s16le. The first packet may arrive before startCapture returns.
@available(macOS 13.0, *)
final class AudioOutput: NSObject, SCStreamOutput, SCStreamDelegate {
    let queue = DispatchQueue(label: "CampusStream.system-audio")
    var ready = false  // accessed only on queue

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        fail(error.localizedDescription)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer,
                of type: SCStreamOutputType) {
        guard type == .audio, ready, sample.isValid, sample.numSamples > 0 else { return }
        guard let desc = sample.formatDescription?.audioStreamBasicDescription,
              desc.mFormatID == kAudioFormatLinearPCM, desc.mSampleRate == 48000,
              desc.mChannelsPerFrame == 2, desc.mBitsPerChannel == 32,
              desc.mFormatFlags & kAudioFormatFlagIsFloat != 0 else {
            fail("ScreenCaptureKit returned an unsupported PCM format")
        }
        do {
            try sample.withAudioBufferList { buffers, _ in
                let planar = desc.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
                let count = sample.numSamples
                guard buffers.count == (planar ? 2 : 1),
                      buffers.allSatisfy({ $0.mData != nil &&
                          Int($0.mDataByteSize) >= count * (planar ? 4 : 8) }) else {
                    fail("ScreenCaptureKit returned a truncated audio buffer")
                }
                let left = buffers[0].mData!.assumingMemoryBound(to: Float.self)
                let right = planar ? buffers[1].mData!.assumingMemoryBound(to: Float.self) : left + 1
                let stride = planar ? 1 : 2
                var pcm = [Int16](repeating: 0, count: count * 2)
                func quantize(_ value: Float) -> Int16 {
                    guard value.isFinite else { return 0 }
                    return Int16(max(-32768, min(32767, value * 32768))).littleEndian
                }
                for i in 0..<count {
                    pcm[2*i] = quantize(left[i*stride])
                    pcm[2*i + 1] = quantize(right[i*stride])
                }
                try pcm.withUnsafeBytes { bytes in
                    try FileHandle.standardOutput.write(contentsOf: Data(bytes))
                }
            }
        } catch {
            fail(error.localizedDescription)
        }
    }
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("System audio: " + message + "\n").utf8))
    exit(1)
}

@main
struct SystemAudio {
    static func main() async {
        signal(SIGPIPE, SIG_IGN)
        guard #available(macOS 13.0, *) else { fail("macOS 13 or later is required") }
        guard CGPreflightScreenCaptureAccess() else {
            fail("Screen Recording permission is required; allow access and reopen the host")
        }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first else { fail("No active display") }
            let filter = SCContentFilter(display: display, excludingWindows: [])
            let config = SCStreamConfiguration()
            config.capturesAudio = true
            config.excludesCurrentProcessAudio = true
            config.sampleRate = 48000
            config.channelCount = 2
            config.width = 2
            config.height = 2
            config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
            let output = AudioOutput()
            let stream = SCStream(filter: filter, configuration: config, delegate: output)
            try stream.addStreamOutput(output, type: .audio, sampleHandlerQueue: output.queue)
            try await stream.startCapture()
            try output.queue.sync {
                try FileHandle.standardOutput.write(contentsOf: Data("CSAU".utf8))
                output.ready = true
            }
            // EOF also arrives when the host dies without stopping the stream.
            await Task.detached { _ = FileHandle.standardInput.readDataToEndOfFile() }.value
            try await stream.stopCapture()
            withExtendedLifetime(output) {}
        } catch {
            fail(error.localizedDescription)
        }
    }
}
