import Foundation
import os
#if canImport(AVFoundation)
import AVFoundation
#endif
#if canImport(Speech)
import Speech
#endif

/// Snapshot of on-device speech engine readiness and optional model download progress.
public enum SpeechTranscriberBackend: String, Sendable, Equatable {
    case speechAnalyzer
    case legacySFSpeechRecognizer
    case unavailable
}

/// Upgraded on-device transcriber using Apple `SpeechAnalyzer` + `AssetInventory` on iOS 26+/macOS 26+
/// (mic-permission only, on-demand shared system assets, explicit `AssetInventory.release(reservedLocale:)`
/// on stop/cancel/locale switch) with automatic fallback to `SFSpeechRecognizer` on iOS 18–25.
///
/// Always selects preferred language via `Locale.preferredLanguages` (never `Locale.current`)
/// and normalizes emitted text through `SpeechScript`.
public final class SpeechAnalyzerTranscriber: LiveSpeechTranscriberProtocol, Sendable {
    // safety-audit: Mutable Speech/AVFoundation handles are exclusively accessed under OSAllocatedUnfairLock or serialized async teardown.
    private final class State: @unchecked Sendable {
        var generation: UInt64 = 0
        var activeLocale: Locale?
        var reservedLocale: Locale?
        var activeBackend: SpeechTranscriberBackend = .unavailable
        var modernTask: Task<Void, Never>?
        var downloadProgressTask: Task<Void, Never>?
        #if canImport(Speech) && canImport(AVFoundation)
        var legacyRecognizer: SFSpeechRecognizer?
        var legacyRequest: SFSpeechAudioBufferRecognitionRequest?
        var legacyTask: SFSpeechRecognitionTask?
        var audioFormat: AVAudioFormat?
        #endif
        var modernInputContinuation: (@Sendable ([Float], Double) -> Void)?
        var modernFinish: (@Sendable () -> Void)?
    }

    private let explicitLocaleIdentifier: String?
    private let onDownloadProgress: (@Sendable (Double) -> Void)?
    private let state = OSAllocatedUnfairLock<State>(initialState: State())

    public init(
        explicitLocaleIdentifier: String? = nil,
        onDownloadProgress: (@Sendable (Double) -> Void)? = nil
    ) {
        self.explicitLocaleIdentifier = explicitLocaleIdentifier
        self.onDownloadProgress = onDownloadProgress
    }

    public func currentBackend() -> SpeechTranscriberBackend {
        state.withLock { $0.activeBackend }
    }

    public func startTranscribing(
        sampleRate: Double,
        onPartialTranscript: @escaping @Sendable (String) -> Void
    ) async {
        await stopTranscribing()

        let generation = state.withLock { box -> UInt64 in
            box.generation &+= 1
            return box.generation
        }

        #if canImport(Speech) && canImport(AVFoundation)
        if #available(iOS 26.0, macOS 26.0, *) {
            let startedModern = await startModernSpeechAnalyzer(
                sampleRate: sampleRate,
                generation: generation,
                onPartialTranscript: onPartialTranscript
            )
            if startedModern {
                return
            }
        }
        await startLegacyRecognizer(
            sampleRate: sampleRate,
            generation: generation,
            onPartialTranscript: onPartialTranscript
        )
        #else
        _ = (sampleRate, generation, onPartialTranscript)
        #endif
    }

    public func appendAudioSamples(_ samples: [Float], sampleRate: Double) async {
        guard !samples.isEmpty else { return }
        let modernFeed = state.withLock { $0.modernInputContinuation }
        if let modernFeed {
            modernFeed(samples, sampleRate)
            return
        }

        #if canImport(Speech) && canImport(AVFoundation)
        state.withLock { box in
            guard let request = box.legacyRequest,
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
        let cleanup: (Task<Void, Never>?, Task<Void, Never>?, (@Sendable () -> Void)?, Locale?) = state.withLock { box in
            box.generation &+= 1
            let modern = box.modernTask
            let dl = box.downloadProgressTask
            let finish = box.modernFinish
            let reserved = box.reservedLocale
            box.modernTask = nil
            box.downloadProgressTask = nil
            box.modernInputContinuation = nil
            box.modernFinish = nil
            box.reservedLocale = nil
            box.activeBackend = .unavailable
            #if canImport(Speech) && canImport(AVFoundation)
            box.legacyRequest?.endAudio()
            box.legacyTask?.cancel()
            box.legacyRequest = nil
            box.legacyTask = nil
            box.legacyRecognizer = nil
            box.audioFormat = nil
            #endif
            return (modern, dl, finish, reserved)
        }

        cleanup.1?.cancel()
        cleanup.2?()
        cleanup.0?.cancel()

        #if canImport(Speech)
        if #available(iOS 26.0, macOS 26.0, *), let reserved = cleanup.3 {
            await AssetInventory.release(reservedLocale: reserved)
        }
        #endif
    }

    // MARK: - iOS 26+ / macOS 26+ SpeechAnalyzer + AssetInventory

    #if canImport(Speech) && canImport(AVFoundation)
    @available(iOS 26.0, macOS 26.0, *)
    private func startModernSpeechAnalyzer(
        sampleRate: Double,
        generation: UInt64,
        onPartialTranscript: @escaping @Sendable (String) -> Void
    ) async -> Bool {
        guard !Self.isNonInteractiveTestHost() else { return false }

        let supported = Array(await SpeechTranscriber.supportedLocales)
        guard let locale = SpeechScript.selectPreferredLocale(
            supportedLocales: supported,
            explicitOverride: explicitLocaleIdentifier
        ) else {
            return false
        }

        // Release any previously reserved locale slot before reserving a new one.
        let prevReserved = state.withLock { box -> Locale? in
            let old = box.reservedLocale
            box.reservedLocale = nil
            return old
        }
        if let prevReserved {
            await AssetInventory.release(reservedLocale: prevReserved)
        }

        let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
        do {
            if let downloader = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                state.withLock { $0.reservedLocale = locale }
                let progress = downloader.progress
                let progressCallback = onDownloadProgress
                let progressTask = Task {
                    while !Task.isCancelled {
                        progressCallback?(progress.fractionCompleted)
                        try? await Task.sleep(for: .milliseconds(250))
                    }
                }
                state.withLock { $0.downloadProgressTask = progressTask }
                try await downloader.downloadAndInstall()
                progressTask.cancel()
                state.withLock { $0.downloadProgressTask = nil }
            } else {
                _ = try? await AssetInventory.reserve(locale: locale)
                state.withLock { $0.reservedLocale = locale }
            }
        } catch {
            let reserved = state.withLock { box -> Locale? in
                box.downloadProgressTask?.cancel()
                box.downloadProgressTask = nil
                let r = box.reservedLocale
                box.reservedLocale = nil
                return r
            }
            if let reserved {
                await AssetInventory.release(reservedLocale: reserved)
            }
            return false
        }

        let stillCurrent = state.withLock { $0.generation == generation }
        guard stillCurrent else {
            let reserved = state.withLock { box -> Locale? in
                let r = box.reservedLocale
                box.reservedLocale = nil
                return r
            }
            if let reserved {
                await AssetInventory.release(reservedLocale: reserved)
            }
            return false
        }

        let clampedRate = max(8_000, sampleRate)
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: clampedRate,
            channels: 1,
            interleaved: false
        ) else {
            return false
        }

        let (inputSequence, inputBuilder) = AsyncStream<AnalyzerInput>.makeStream()
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let localeID = locale.identifier

        let feed: @Sendable ([Float], Double) -> Void = { samples, _ in
            guard let pcmBuffer = AVAudioPCMBuffer(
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
            inputBuilder.yield(AnalyzerInput(buffer: pcmBuffer))
        }

        let finish: @Sendable () -> Void = {
            inputBuilder.finish()
        }

        let task = Task { [weak self] in
            do {
                try await analyzer.start(inputSequence: inputSequence)
                for try await result in transcriber.results {
                    guard !Task.isCancelled else { break }
                    let isGenMatch = self?.state.withLock { $0.generation == generation } ?? false
                    guard isGenMatch else { break }
                    let raw = String(result.text.characters)
                    let normalized = SpeechScript.normalize(raw, localeIdentifier: localeID)
                    if !normalized.isEmpty {
                        onPartialTranscript(normalized)
                    }
                }
            } catch {
                // Graceful stop on cancellation or hardware interruption
            }
            inputBuilder.finish()
        }

        state.withLock { box in
            box.activeLocale = locale
            box.activeBackend = .speechAnalyzer
            box.modernInputContinuation = feed
            box.modernFinish = finish
            box.modernTask = task
        }
        return true
    }

    // MARK: - Legacy SFSpeechRecognizer Fallback (iOS 18–25)

    private func startLegacyRecognizer(
        sampleRate: Double,
        generation: UInt64,
        onPartialTranscript: @escaping @Sendable (String) -> Void
    ) async {
        let currentStatus = SFSpeechRecognizer.authorizationStatus()
        let isAuthorized: Bool
        switch currentStatus {
        case .authorized:
            isAuthorized = true
        case .notDetermined:
            guard !Self.isNonInteractiveTestHost(),
                  Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil else {
                return
            }
            let granted = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { status in
                    continuation.resume(returning: status)
                }
            }
            isAuthorized = (granted == .authorized)
        case .denied, .restricted:
            isAuthorized = false
        @unknown default:
            isAuthorized = false
        }
        guard isAuthorized else { return }

        let supported = Array(SFSpeechRecognizer.supportedLocales())
        guard let locale = SpeechScript.selectPreferredLocale(
            supportedLocales: supported,
            explicitOverride: explicitLocaleIdentifier
        ) else {
            return
        }

        let clampedRate = max(8_000, sampleRate)
        let localeID = locale.identifier

        state.withLock { box in
            guard box.generation == generation,
                  let recognizer = SFSpeechRecognizer(locale: locale),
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

            let task = recognizer.recognitionTask(with: request) { [weak self] result, _ in
                let matches = self?.state.withLock { $0.generation == generation } ?? false
                guard matches, let raw = result?.bestTranscription.formattedString else { return }
                let normalized = SpeechScript.normalize(raw, localeIdentifier: localeID)
                if !normalized.isEmpty {
                    onPartialTranscript(normalized)
                }
            }

            box.activeLocale = locale
            box.activeBackend = .legacySFSpeechRecognizer
            box.legacyRecognizer = recognizer
            box.legacyRequest = request
            box.legacyTask = task
            box.audioFormat = format
        }
    }
    #endif

    private static func isNonInteractiveTestHost() -> Bool {
        let env = ProcessInfo.processInfo.environment
        if env["XCTestConfigurationFilePath"] != nil || env["XCTestBundlePath"] != nil {
            return true
        }
        return NSClassFromString("XCTestCase") != nil
    }
}
