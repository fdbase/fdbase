import Foundation
import SpeechMacOSCore
#if canImport(AVFoundation)
import AVFoundation
#endif
#if canImport(Speech)
import Speech
#endif

actor MacOSSpeechSessionEngine {
    private let emit: @Sendable (SpeechHelperEvent) -> Void
    private var activeGeneration: UInt64 = 0
    private var isRunning: Bool = false
    private var currentLocale: Locale?
    private var pauseDetector = PauseDetector()
    private var committedSegments: [String] = []
    private var latestPartial: String = ""

    #if canImport(AVFoundation)
    private var audioEngine: AVAudioEngine?
    private var tapInstalled: Bool = false
    #endif

    #if canImport(Speech)
    private var legacyRecognizer: SFSpeechRecognizer?
    private var legacyRequest: SFSpeechAudioBufferRecognitionRequest?
    private var legacyTask: SFSpeechRecognitionTask?
    #endif

    private var analyzerTask: Task<Void, Never>?
    private var downloadTask: Task<Void, Never>?
    private var reservedLocaleForCleanup: Locale?

    init(emit: @escaping @Sendable (SpeechHelperEvent) -> Void) {
        self.emit = emit
    }

    func emitStatus() async {
        let info = await resolveBackendInfo(explicitLocale: nil)
        emit(SpeechHelperEvent(
            type: "status",
            backend: info.backend,
            locale: info.locale?.identifier,
            available: info.available
        ))
    }

    func start(generation: UInt64, requestedLocale: String?) async {
        await teardownSession(releaseAssets: true)
        activeGeneration = generation
        isRunning = true
        committedSegments = []
        latestPartial = ""
        pauseDetector.reset()

        let info = await resolveBackendInfo(explicitLocale: requestedLocale)
        guard info.available, let locale = info.locale else {
            isRunning = false
            emit(SpeechHelperEvent(
                type: "error",
                generation: generation,
                backend: info.backend,
                code: "SPEECH_UNAVAILABLE",
                message: "On-device speech recognition is unavailable for the preferred locale."
            ))
            return
        }
        currentLocale = locale

        #if canImport(Speech)
        if #available(macOS 26.0, *) {
            await startModernSpeechAnalyzer(generation: generation, locale: locale)
            return
        }
        await startLegacyRecognizer(generation: generation, locale: locale)
        #else
        isRunning = false
        emit(SpeechHelperEvent(
            type: "error",
            generation: generation,
            backend: "none",
            code: "SPEECH_FRAMEWORK_MISSING",
            message: "Speech framework is not available on this host."
        ))
        #endif
    }

    func stop(generation: UInt64?) async {
        let gen = generation ?? activeGeneration
        let finalText = composedTranscript()
        await teardownSession(releaseAssets: true)
        if !finalText.isEmpty {
            emit(SpeechHelperEvent(
                type: "final",
                generation: gen,
                text: finalText,
                locale: currentLocale?.identifier
            ))
        }
        emit(SpeechHelperEvent(type: "stopped", generation: gen))
    }

    func cancel(generation: UInt64?) async {
        let gen = generation ?? activeGeneration
        await teardownSession(releaseAssets: true)
        emit(SpeechHelperEvent(type: "stopped", generation: gen))
    }

    // MARK: - macOS 26+ SpeechAnalyzer + AssetInventory

    #if canImport(Speech)
    @available(macOS 26.0, *)
    private func startModernSpeechAnalyzer(generation: UInt64, locale: Locale) async {
        // Release any previously reserved locale before reserving a new slot (5-slot AssetInventory limit).
        await releaseReservedLocaleIfNeeded()

        let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
        do {
            if let downloader = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                reservedLocaleForCleanup = locale
                let progress = downloader.progress
                downloadTask = Task { [emit] in
                    while !Task.isCancelled {
                        emit(SpeechHelperEvent(
                            type: "downloading",
                            generation: generation,
                            progress: progress.fractionCompleted,
                            backend: "speech_analyzer",
                            locale: locale.identifier
                        ))
                        try? await Task.sleep(for: .milliseconds(250))
                    }
                }
                try await downloader.downloadAndInstall()
                downloadTask?.cancel()
                downloadTask = nil
            } else {
                _ = try? await AssetInventory.reserve(locale: locale)
                reservedLocaleForCleanup = locale
            }
        } catch {
            downloadTask?.cancel()
            downloadTask = nil
            await releaseReservedLocaleIfNeeded()
            guard isRunning, activeGeneration == generation else { return }
            // Fall back to legacy SFSpeechRecognizer if SpeechAnalyzer asset install fails.
            await startLegacyRecognizer(generation: generation, locale: locale)
            return
        }

        guard isRunning, activeGeneration == generation else {
            await releaseReservedLocaleIfNeeded()
            return
        }

        let (inputSequence, inputBuilder) = AsyncStream<AnalyzerInput>.makeStream()
        let analyzer = SpeechAnalyzer(modules: [transcriber])

        #if canImport(AVFoundation)
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let hwFormat = inputNode.inputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
            await releaseReservedLocaleIfNeeded()
            isRunning = false
            emit(SpeechHelperEvent(
                type: "error",
                generation: generation,
                backend: "speech_analyzer",
                code: "NO_AUDIO_INPUT",
                message: "No active microphone input format available."
            ))
            return
        }

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { buffer, _ in
            inputBuilder.yield(AnalyzerInput(buffer: buffer))
        }
        tapInstalled = true
        audioEngine = engine
        do {
            engine.prepare()
            try engine.start()
        } catch {
            inputBuilder.finish()
            await teardownSession(releaseAssets: true)
            emit(SpeechHelperEvent(
                type: "error",
                generation: generation,
                backend: "speech_analyzer",
                code: "AUDIO_ENGINE_START_FAILED",
                message: error.localizedDescription
            ))
            return
        }
        #endif

        analyzerTask = Task {
            do {
                try await analyzer.start(inputSequence: inputSequence)
                for try await result in transcriber.results {
                    guard !Task.isCancelled else { break }
                    let raw = String(result.text.characters)
                    self.handleTranscriptUpdate(
                        raw: raw,
                        isFinal: result.isFinal,
                        generation: generation,
                        localeIdentifier: locale.identifier
                    )
                }
            } catch {
                if !Task.isCancelled {
                    self.emit(SpeechHelperEvent(
                        type: "error",
                        generation: generation,
                        backend: "speech_analyzer",
                        code: "ANALYZER_ERROR",
                        message: error.localizedDescription
                    ))
                }
            }
            inputBuilder.finish()
        }
    }

    @available(macOS 26.0, *)
    private func releaseReservedLocaleIfNeeded() async {
        if let reserved = reservedLocaleForCleanup {
            reservedLocaleForCleanup = nil
            await AssetInventory.release(reservedLocale: reserved)
        }
    }

    // MARK: - Legacy SFSpeechRecognizer Fallback (< macOS 26)

    private func startLegacyRecognizer(generation: UInt64, locale: Locale) async {
        guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.isAvailable else {
            isRunning = false
            emit(SpeechHelperEvent(
                type: "error",
                generation: generation,
                backend: "sf_speech_recognizer",
                code: "RECOGNIZER_UNAVAILABLE",
                message: "SFSpeechRecognizer is unavailable for locale \(locale.identifier)."
            ))
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        request.shouldReportPartialResults = true

        #if canImport(AVFoundation)
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let hwFormat = inputNode.inputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
            isRunning = false
            emit(SpeechHelperEvent(
                type: "error",
                generation: generation,
                backend: "sf_speech_recognizer",
                code: "NO_AUDIO_INPUT",
                message: "No active microphone input format available."
            ))
            return
        }

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { buffer, _ in
            request.append(buffer)
        }
        tapInstalled = true
        audioEngine = engine
        do {
            engine.prepare()
            try engine.start()
        } catch {
            await teardownSession(releaseAssets: true)
            emit(SpeechHelperEvent(
                type: "error",
                generation: generation,
                backend: "sf_speech_recognizer",
                code: "AUDIO_ENGINE_START_FAILED",
                message: error.localizedDescription
            ))
            return
        }
        #endif

        legacyRecognizer = recognizer
        legacyRequest = request
        let localeId = locale.identifier
        legacyTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            guard let self else { return }
            let formatted = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let errorMessage = error?.localizedDescription
            Task {
                if let formatted {
                    await self.handleTranscriptUpdate(
                        raw: formatted,
                        isFinal: isFinal,
                        generation: generation,
                        localeIdentifier: localeId
                    )
                } else if let errorMessage {
                    await self.handleLegacyError(errorMessage, generation: generation)
                }
            }
        }
    }

    private func handleLegacyError(_ message: String, generation: UInt64) {
        guard isRunning, activeGeneration == generation else { return }
        emit(SpeechHelperEvent(
            type: "error",
            generation: generation,
            backend: "sf_speech_recognizer",
            code: "RECOGNITION_ERROR",
            message: message
        ))
    }
    #endif

    // MARK: - Helpers

    private func handleTranscriptUpdate(
        raw: String,
        isFinal: Bool,
        generation: UInt64,
        localeIdentifier: String
    ) {
        guard isRunning, activeGeneration == generation else { return }
        let normalized = SpeechScript.normalize(raw, localeIdentifier: localeIdentifier)
        guard !normalized.isEmpty else { return }
        pauseDetector.observeTranscript(normalized)
        if isFinal {
            committedSegments.append(normalized)
            latestPartial = ""
        } else {
            latestPartial = normalized
        }
        emit(SpeechHelperEvent(
            type: isFinal ? "final" : "partial",
            generation: generation,
            text: composedTranscript(),
            locale: localeIdentifier
        ))
    }

    private func composedTranscript() -> String {
        var parts = committedSegments
        if !latestPartial.isEmpty {
            parts.append(latestPartial)
        }
        return parts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func teardownSession(releaseAssets: Bool) async {
        isRunning = false
        downloadTask?.cancel()
        downloadTask = nil
        analyzerTask?.cancel()
        analyzerTask = nil

        #if canImport(AVFoundation)
        if let engine = audioEngine {
            if tapInstalled {
                engine.inputNode.removeTap(onBus: 0)
                tapInstalled = false
            }
            engine.stop()
            audioEngine = nil
        }
        #endif

        #if canImport(Speech)
        legacyRequest?.endAudio()
        legacyTask?.cancel()
        legacyRequest = nil
        legacyTask = nil
        legacyRecognizer = nil

        if releaseAssets {
            if #available(macOS 26.0, *) {
                await releaseReservedLocaleIfNeeded()
            }
        }
        #endif
    }

    private func resolveBackendInfo(explicitLocale: String?) async -> (backend: String, locale: Locale?, available: Bool) {
        #if canImport(Speech)
        if #available(macOS 26.0, *) {
            let supported = await SpeechTranscriber.supportedLocales
            let chosen = SpeechLocaleSelector.selectLocale(
                supportedLocales: Array(supported),
                explicitOverride: explicitLocale
            )
            if let chosen {
                return ("speech_analyzer", chosen, true)
            }
        }
        let legacySupported = Array(SFSpeechRecognizer.supportedLocales())
        let chosen = SpeechLocaleSelector.selectLocale(
            supportedLocales: legacySupported,
            explicitOverride: explicitLocale
        )
        let available = chosen.flatMap { SFSpeechRecognizer(locale: $0)?.isAvailable } ?? false
        return ("sf_speech_recognizer", chosen, available)
        #else
        return ("none", nil, false)
        #endif
    }
}
