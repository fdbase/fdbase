import Foundation
import os
#if canImport(AVFoundation)
import AVFoundation
#endif
#if canImport(Speech)
import Speech
#endif

/// Optional zero-footprint live transcript preview hook (`requiresOnDeviceRecognition = true`).
/// Never ships third-party ML weights and never sends audio off-device.
public protocol LiveSpeechTranscriberProtocol: Sendable {
    func startTranscribing(
        sampleRate: Double,
        onPartialTranscript: @escaping @Sendable (String) -> Void
    ) async
    func appendAudioSamples(_ samples: [Float], sampleRate: Double) async
    func stopTranscribing() async
}

/// Pure Apple Neural Engine on-device speech transcriber using `Speech.SFSpeechRecognizer`.
/// Gracefully no-ops when Speech recognition permission has not been granted or on-device
/// models are unavailable for the current locale.
public final class OnDeviceSpeechTranscriber: LiveSpeechTranscriberProtocol, Sendable {
    // safety-audit: Speech framework objects are created, mutated, and cancelled strictly inside OSAllocatedUnfairLock.withLock.
    private final class State: @unchecked Sendable {
        #if canImport(Speech) && canImport(AVFoundation)
        var recognizer: SFSpeechRecognizer?
        var request: SFSpeechAudioBufferRecognitionRequest?
        var task: SFSpeechRecognitionTask?
        var audioFormat: AVAudioFormat?
        #endif
    }

    private let localeIdentifier: String
    private let state = OSAllocatedUnfairLock<State>(initialState: State())

    public init(localeIdentifier: String = "zh-CN") {
        self.localeIdentifier = localeIdentifier
    }

    public func startTranscribing(
        sampleRate: Double,
        onPartialTranscript: @escaping @Sendable (String) -> Void
    ) async {
        await stopTranscribing()
        #if canImport(Speech) && canImport(AVFoundation)
        let currentStatus = SFSpeechRecognizer.authorizationStatus()
        let isAuthorized: Bool
        switch currentStatus {
        case .authorized:
            isAuthorized = true
        case .notDetermined:
            // Avoid TCC crash in non-interactive test runners or hosts missing NSSpeechRecognitionUsageDescription.
            guard !Self.isNonInteractiveTestHost(),
                  Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil else {
                return
            }
            let grantedStatus = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { status in
                    continuation.resume(returning: status)
                }
            }
            isAuthorized = (grantedStatus == .authorized)
        case .denied, .restricted:
            isAuthorized = false
        @unknown default:
            isAuthorized = false
        }
        guard isAuthorized else {
            return
        }
        let targetLocale = Locale(identifier: localeIdentifier)
        let clampedRate = max(8_000, sampleRate)

        state.withLock { box in
            guard let recognizer = SFSpeechRecognizer(locale: targetLocale),
                  recognizer.isAvailable,
                  recognizer.supportsOnDeviceRecognition,
                  let format = AVAudioFormat(
                      commonFormat: .pcmFormatFloat32,
                      sampleRate: clampedRate,
                      channels: 1,
                      interleaved: false
                  ) else {
                return
            }

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.requiresOnDeviceRecognition = true
            request.shouldReportPartialResults = true

            let task = recognizer.recognitionTask(with: request) { result, _ in
                if let text = result?.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines),
                   !text.isEmpty {
                    onPartialTranscript(text)
                }
            }

            box.recognizer = recognizer
            box.request = request
            box.task = task
            box.audioFormat = format
        }
        #else
        _ = (sampleRate, onPartialTranscript)
        #endif
    }

    public func appendAudioSamples(_ samples: [Float], sampleRate: Double) async {
        guard !samples.isEmpty else { return }
        #if canImport(Speech) && canImport(AVFoundation)
        _ = sampleRate
        state.withLock { box in
            guard let request = box.request,
                  let format = box.audioFormat,
                  let pcmBuffer = AVAudioPCMBuffer(
                      pcmFormat: format,
                      frameCapacity: AVAudioFrameCount(samples.count)
                  ),
                  let channelData = pcmBuffer.floatChannelData else {
                return
            }
            pcmBuffer.frameLength = AVAudioFrameCount(samples.count)
            samples.withUnsafeBufferPointer { src in
                guard let base = src.baseAddress else { return }
                channelData[0].update(from: base, count: samples.count)
            }
            request.append(pcmBuffer)
        }
        #else
        _ = sampleRate
        #endif
    }

    public func stopTranscribing() async {
        #if canImport(Speech) && canImport(AVFoundation)
        state.withLock { box in
            box.request?.endAudio()
            box.task?.cancel()
            box.request = nil
            box.task = nil
            box.recognizer = nil
            box.audioFormat = nil
        }
        #endif
    }

    private static func isNonInteractiveTestHost() -> Bool {
        let env = ProcessInfo.processInfo.environment
        if env["XCTestConfigurationFilePath"] != nil || env["XCTestBundlePath"] != nil {
            return true
        }
        return NSClassFromString("XCTestCase") != nil
    }
}
