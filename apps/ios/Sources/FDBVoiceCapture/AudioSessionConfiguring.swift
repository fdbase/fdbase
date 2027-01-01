import FDBCore
import Foundation
import os
#if canImport(AVFoundation)
import AVFoundation
#endif

/// Cross-platform notification names & userInfo keys for audio interruption, route hot-swap,
/// and media-services reset observation (bridges native `AVAudioSession` notifications on iOS
/// and enables deterministic `NotificationCenter` tests on macOS).
public enum SystemAudioNotifications: Sendable {
    #if os(iOS)
    public static let interruptionName: Notification.Name = AVAudioSession.interruptionNotification
    public static let routeChangeName: Notification.Name = AVAudioSession.routeChangeNotification
    public static let mediaServicesWereResetName: Notification.Name = AVAudioSession.mediaServicesWereResetNotification
    #else
    public static let interruptionName = Notification.Name("com.fdbase.audio.interruption")
    public static let routeChangeName = Notification.Name("com.fdbase.audio.routeChange")
    public static let mediaServicesWereResetName = Notification.Name("com.fdbase.audio.mediaServicesWereReset")
    #endif

    public static let interruptionTypeKey = "FDBAudioInterruptionType"
    public static let interruptionShouldResumeKey = "FDBAudioInterruptionShouldResume"
    public static let routeChangeReasonKey = "FDBAudioRouteChangeReason"

    public static func parseInterruption(_ notification: Notification) -> AudioInterruptionEvent? {
        let info = notification.userInfo ?? [:]
        #if os(iOS)
        if let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
           let avType = AVAudioSession.InterruptionType(rawValue: rawType) {
            switch avType {
            case .began:
                return .began
            case .ended:
                let rawOptions = (info[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
                let options = AVAudioSession.InterruptionOptions(rawValue: rawOptions)
                return .ended(shouldResume: options.contains(.shouldResume))
            @unknown default:
                return nil
            }
        }
        #endif
        if let syntheticType = info[interruptionTypeKey] as? String {
            if syntheticType == "began" {
                return .began
            }
            if syntheticType == "ended" {
                let shouldResume = (info[interruptionShouldResumeKey] as? Bool) ?? false
                return .ended(shouldResume: shouldResume)
            }
        }
        return nil
    }

    public static func parseRouteChangeReason(_ notification: Notification) -> AudioRouteChangeReason? {
        let info = notification.userInfo ?? [:]
        #if os(iOS)
        if let rawReason = info[AVAudioSessionRouteChangeReasonKey] as? UInt,
           let avReason = AVAudioSession.RouteChangeReason(rawValue: rawReason) {
            switch avReason {
            case .newDeviceAvailable:
                return .newDeviceAvailable
            case .oldDeviceUnavailable:
                return .oldDeviceUnavailable
            case .categoryChange:
                return .categoryChange
            case .override:
                return .override
            case .wakeFromSleep:
                return .wakeFromSleep
            case .noSuitableRouteForCategory:
                return .noSuitableRouteForCategory
            case .routeConfigurationChange:
                return .routeConfigurationChange
            case .unknown:
                return .unknown
            @unknown default:
                return .unknown
            }
        }
        #endif
        if let raw = info[routeChangeReasonKey] as? String,
           let parsed = AudioRouteChangeReason(rawValue: raw) {
            return parsed
        }
        return nil
    }
}

/// Configuration payload passed to ``AudioSessionConfiguring``.
public struct AudioSessionConfiguration: Sendable, Equatable, Hashable {
    public let mode: AudioSessionModeChoice
    public let allowBluetoothHFP: Bool
    public let defaultToSpeaker: Bool
    public let preferredSampleRate: Double
    public let preferredIOBufferDuration: TimeInterval

    public init(
        mode: AudioSessionModeChoice = .voiceChat,
        allowBluetoothHFP: Bool = true,
        defaultToSpeaker: Bool = true,
        preferredSampleRate: Double = 16_000,
        preferredIOBufferDuration: TimeInterval = 0.02
    ) {
        self.mode = mode
        self.allowBluetoothHFP = allowBluetoothHFP
        self.defaultToSpeaker = defaultToSpeaker
        self.preferredSampleRate = preferredSampleRate
        self.preferredIOBufferDuration = preferredIOBufferDuration
    }

    public static func from(_ captureConfig: VoiceCaptureConfig) -> AudioSessionConfiguration {
        AudioSessionConfiguration(
            mode: captureConfig.sessionMode,
            allowBluetoothHFP: captureConfig.allowBluetoothHFP,
            defaultToSpeaker: captureConfig.defaultToSpeaker,
            preferredSampleRate: captureConfig.sampleRate
        )
    }
}

/// Layer 1 & Layer 3 abstraction over iOS `AVAudioSession` configuration, activation,
/// and input route hot-swap binding (100% deterministic & mockable in Swift Testing).
public protocol AudioSessionConfiguring: Sendable {
    func configureAndActivate(_ configuration: AudioSessionConfiguration) async throws -> AudioRouteDescriptor
    func deactivate() async throws
    func currentInputRoute() async -> AudioRouteDescriptor
    func rebindPreferredInputRoute() async throws -> AudioRouteDescriptor
}

/// Layer 4 abstraction over VoiceProcessingIO hardware AEC / AGC / NS audio capture engine.
public protocol VoiceProcessingAudioInputProtocol: Sendable {
    func startCapture(
        sampleRate: Double,
        enableVoiceProcessing: Bool,
        mode: AudioSessionModeChoice
    ) async throws -> VoiceProcessingCapabilities
    func setCapturedFrameHandler(_ handler: (@Sendable ([Float]) async -> Void)?) async
    func pauseCapture() async
    func resumeCapture() async throws
    func rebindInputRoute(_ route: AudioRouteDescriptor) async throws
    func stopCapture() async
}

public extension VoiceProcessingAudioInputProtocol {
    func setCapturedFrameHandler(_ handler: (@Sendable ([Float]) async -> Void)?) async {
        _ = handler
    }
}

/// Native iOS `AVAudioSession` adapter implementing Layer 1 (microphone permission gate,
/// `.playAndRecord`, `.voiceChat` / `.measurement`, `.allowBluetoothHFP` / `.defaultToSpeaker`)
/// and Layer 3 (automatic preferred input route hot-swap).
public actor AVAudioSessionAdapter: AudioSessionConfiguring {
    private let permissionChecker: (@Sendable () async -> Bool)?
    private var activeConfiguration: AudioSessionConfiguration?
    private var fallbackRoute: AudioRouteDescriptor = .builtInDefault

    public init(permissionChecker: (@Sendable () async -> Bool)? = nil) {
        self.permissionChecker = permissionChecker
    }

    public func configureAndActivate(_ configuration: AudioSessionConfiguration) async throws -> AudioRouteDescriptor {
        let permissionGranted: Bool
        if let permissionChecker {
            permissionGranted = await permissionChecker()
        } else {
            #if os(iOS)
            permissionGranted = await AVAudioApplication.requestRecordPermission()
            #else
            permissionGranted = true
            #endif
        }

        guard permissionGranted else {
            throw FDBAppError.problem(
                ProblemDetail(
                    code: "audio.permission_denied",
                    status: 403,
                    title: "Microphone permission required",
                    detail: "Record permission denied by system settings"
                )
            )
        }

        activeConfiguration = configuration
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        var options: AVAudioSession.CategoryOptions = []
        if configuration.allowBluetoothHFP {
            options.insert(.allowBluetoothHFP)
        }
        if configuration.defaultToSpeaker {
            options.insert(.defaultToSpeaker)
        }
        let avMode: AVAudioSession.Mode = configuration.mode == .voiceChat ? .voiceChat : .measurement
        try session.setCategory(.playAndRecord, mode: avMode, options: options)
        try session.setPreferredSampleRate(configuration.preferredSampleRate)
        try session.setPreferredIOBufferDuration(configuration.preferredIOBufferDuration)
        try session.setActive(true, options: [])
        let route = Self.describeCurrentRoute(from: session)
        fallbackRoute = route
        return route
        #else
        let route = AudioRouteDescriptor(
            uid: fallbackRoute.uid,
            name: fallbackRoute.name,
            kind: fallbackRoute.kind,
            sampleRate: configuration.preferredSampleRate,
            channelCount: 1
        )
        fallbackRoute = route
        return route
        #endif
    }

    public func deactivate() async throws {
        activeConfiguration = nil
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setActive(false, options: [.notifyOthersOnDeactivation])
        #endif
    }

    public func currentInputRoute() async -> AudioRouteDescriptor {
        #if os(iOS)
        let route = Self.describeCurrentRoute(from: AVAudioSession.sharedInstance())
        fallbackRoute = route
        return route
        #else
        return fallbackRoute
        #endif
    }

    public func rebindPreferredInputRoute() async throws -> AudioRouteDescriptor {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        if let available = session.availableInputs {
            if let preferred = Self.selectPreferredInput(from: available) {
                try session.setPreferredInput(preferred)
            }
        }
        let route = Self.describeCurrentRoute(from: session)
        fallbackRoute = route
        return route
        #else
        return fallbackRoute
        #endif
    }

    #if os(iOS)
    private static func selectPreferredInput(from inputs: [AVAudioSessionPortDescription]) -> AVAudioSessionPortDescription? {
        // Priority: Wired headset > USB audio > Bluetooth HFP > Bluetooth LE > Built-in mic
        let priority: [AVAudioSession.Port] = [
            .headsetMic,
            .usbAudio,
            .bluetoothHFP,
            .bluetoothLE,
            .builtInMic,
        ]
        for portType in priority {
            if let match = inputs.first(where: { $0.portType == portType }) {
                return match
            }
        }
        return inputs.first
    }

    private static func describeCurrentRoute(from session: AVAudioSession) -> AudioRouteDescriptor {
        if let input = session.currentRoute.inputs.first {
            return AudioRouteDescriptor(
                uid: input.uid,
                name: input.portName,
                kind: mapPortType(input.portType),
                sampleRate: session.sampleRate > 0 ? session.sampleRate : 16_000,
                channelCount: max(1, input.channels?.count ?? 1)
            )
        }
        return .builtInDefault
    }

    private static func mapPortType(_ portType: AVAudioSession.Port) -> AudioRouteKind {
        switch portType {
        case .builtInMic:
            return .builtInMic
        case .bluetoothHFP:
            return .bluetoothHFP
        case .bluetoothLE:
            return .bluetoothLE
        case .headsetMic:
            return .wiredHeadset
        case .usbAudio:
            return .usbAudio
        default:
            return .unknown
        }
    }
    #endif
}

/// Hardware `AVAudioConverter` resampler converting arbitrary hardware sample rates (e.g. 48kHz / 44.1kHz)
/// into canonical `16_000 Hz` mono `Float32` frames off the realtime tap thread.
// safety-audit: AVAudioConverter and formats are confined to a single serialized drain worker or OSAllocatedUnfairLock.
public final class MonoAudioResampler: @unchecked Sendable {
    public let sourceSampleRate: Double
    public let targetSampleRate: Double

    #if canImport(AVFoundation)
    private let lock = OSAllocatedUnfairLock<Void>(initialState: ())
    private let sourceFormat: AVAudioFormat?
    private let targetFormat: AVAudioFormat?
    private let converter: AVAudioConverter?
    #endif

    public init(sourceSampleRate: Double, targetSampleRate: Double = 16_000) {
        self.sourceSampleRate = max(8_000, sourceSampleRate)
        self.targetSampleRate = max(8_000, targetSampleRate)
        #if canImport(AVFoundation)
        let srcFmt = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: self.sourceSampleRate,
            channels: 1,
            interleaved: false
        )
        let dstFmt = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: self.targetSampleRate,
            channels: 1,
            interleaved: false
        )
        self.sourceFormat = srcFmt
        self.targetFormat = dstFmt
        if let srcFmt, let dstFmt, abs(self.sourceSampleRate - self.targetSampleRate) > 0.5 {
            self.converter = AVAudioConverter(from: srcFmt, to: dstFmt)
        } else {
            self.converter = nil
        }
        #endif
    }

    public func convert(monoSamples: [Float]) -> [Float] {
        guard !monoSamples.isEmpty else { return [] }
        if abs(sourceSampleRate - targetSampleRate) <= 0.5 {
            return monoSamples
        }

        #if canImport(AVFoundation)
        if let converter, let sourceFormat, let targetFormat {
            let ratio = targetSampleRate / sourceSampleRate
            let estimatedOutFrames = max(64, Int(ceil(Double(monoSamples.count) * ratio)) + 64)
            let converted: [Float]? = lock.withLock { _ in
                guard let outBuffer = AVAudioPCMBuffer(
                    pcmFormat: targetFormat,
                    frameCapacity: AVAudioFrameCount(estimatedOutFrames)
                ) else {
                    return nil
                }

                // safety-audit: Synchronous input cursor & format holder confined to AVAudioConverter.convert callback under lock.
                final class InputSupplyState: @unchecked Sendable {
                    let samples: [Float]
                    let format: AVAudioFormat
                    var offset: Int = 0

                    init(samples: [Float], format: AVAudioFormat) {
                        self.samples = samples
                        self.format = format
                    }
                }
                let supplyState = InputSupplyState(samples: monoSamples, format: sourceFormat)
                var convError: NSError?
                _ = converter.convert(to: outBuffer, error: &convError) { requestedPackets, outStatus in
                    let remaining = supplyState.samples.count - supplyState.offset
                    guard remaining > 0 else {
                        outStatus.pointee = .noDataNow
                        return nil
                    }
                    let count = min(max(1, Int(requestedPackets)), remaining)
                    guard let chunkBuffer = AVAudioPCMBuffer(
                        pcmFormat: supplyState.format,
                        frameCapacity: AVAudioFrameCount(count)
                    ),
                          let channel = chunkBuffer.floatChannelData?[0] else {
                        outStatus.pointee = .noDataNow
                        return nil
                    }
                    chunkBuffer.frameLength = AVAudioFrameCount(count)
                    supplyState.samples.withUnsafeBufferPointer { ptr in
                        guard let base = ptr.baseAddress else { return }
                        channel.update(from: base.advanced(by: supplyState.offset), count: count)
                    }
                    supplyState.offset += count
                    outStatus.pointee = .haveData
                    return chunkBuffer
                }
                guard convError == nil,
                      outBuffer.frameLength > 0,
                      let outChannel = outBuffer.floatChannelData?[0] else {
                    return nil
                }
                return Array(UnsafeBufferPointer(start: outChannel, count: Int(outBuffer.frameLength)))
            }
            if let converted, !converted.isEmpty {
                return converted
            }
        }
        #endif

        // Deterministic linear-interpolation fallback if CoreAudio converter returns 0 frames
        let ratio = sourceSampleRate / targetSampleRate
        let outCount = max(1, Int(Double(monoSamples.count) / ratio))
        var resampled = [Float](repeating: 0.0, count: outCount)
        let lastIdx = monoSamples.count - 1
        for i in 0..<outCount {
            let pos = Double(i) * ratio
            let idx0 = min(lastIdx, max(0, Int(pos)))
            let idx1 = min(lastIdx, idx0 + 1)
            let frac = Float(pos - Double(idx0))
            resampled[i] = monoSamples[idx0] + (monoSamples[idx1] - monoSamples[idx0]) * frac
        }
        return resampled
    }
}

/// Pure-native `AVAudioEngine` VoiceProcessingIO adapter providing hardware AEC/AGC/NS,
/// lock-free SPSC realtime tap buffering (`SPSCAudioRingBuffer`), and background `AVAudioConverter`
/// resampling into `16_000 Hz` mono `Float32` frames.
public actor AVAudioEngineVoiceProcessingAdapter: VoiceProcessingAudioInputProtocol {
    #if canImport(AVFoundation)
    // safety-audit: AVAudioEngine instance and configuration-change token are exclusively mutated on AVAudioEngineVoiceProcessingAdapter actor methods.
    private final class EngineBox: @unchecked Sendable {
        let engine = AVAudioEngine()
        var tapInstalled = false
        var hardwareSampleRate: Double = 16_000
        var configChangeObserver: (any NSObjectProtocol)?
    }
    private var engineBox: EngineBox?
    #endif

    private let enableHardwareEngine: Bool
    private let ringBuffer: SPSCAudioRingBuffer
    private var drainTask: Task<Void, Never>?
    private var activeResampler: MonoAudioResampler?
    private var frameHandler: (@Sendable ([Float]) async -> Void)?
    private var isRunning: Bool = false
    private var targetSampleRate: Double = 16_000
    private var lastVoiceProcessingFlag: Bool = true
    private var lastMode: AudioSessionModeChoice = .voiceChat
    private var lastCapabilities: VoiceProcessingCapabilities = VoiceProcessingCapabilities()
    private var currentRoute: AudioRouteDescriptor = .builtInDefault

    public init(
        enableHardwareEngine: Bool? = nil,
        ringBufferCapacity: Int = 131_072
    ) {
        #if os(iOS)
        self.enableHardwareEngine = enableHardwareEngine ?? true
        #else
        self.enableHardwareEngine = enableHardwareEngine ?? false
        #endif
        self.ringBuffer = SPSCAudioRingBuffer(minimumCapacity: ringBufferCapacity)
    }

    public func setCapturedFrameHandler(_ handler: (@Sendable ([Float]) async -> Void)?) async {
        frameHandler = handler
    }

    public func startCapture(
        sampleRate: Double,
        enableVoiceProcessing: Bool,
        mode: AudioSessionModeChoice
    ) async throws -> VoiceProcessingCapabilities {
        await teardownHardwareEngine()

        targetSampleRate = max(8_000, sampleRate)
        lastVoiceProcessingFlag = enableVoiceProcessing
        lastMode = mode

        let requestedDSP = enableVoiceProcessing && mode == .voiceChat
        var actualDSP = requestedDSP

        #if canImport(AVFoundation)
        if enableHardwareEngine {
            actualDSP = try startHardwareAudioEngineIfAvailable(requestedDSP: requestedDSP)
        }
        #endif

        let capabilities = VoiceProcessingCapabilities(
            hardwareAECEnabled: actualDSP,
            hardwareAGCEnabled: actualDSP,
            hardwareNSEnabled: actualDSP,
            mode: mode
        )
        lastCapabilities = capabilities
        isRunning = true
        return capabilities
    }

    public func pauseCapture() async {
        isRunning = false
        #if canImport(AVFoundation)
        engineBox?.engine.pause()
        #endif
        if let existingDrain = drainTask {
            drainTask = nil
            existingDrain.cancel()
            await existingDrain.value
        }
    }

    public func resumeCapture() async throws {
        #if canImport(AVFoundation)
        if let box = engineBox {
            try box.engine.start()
            startDrainLoop(hardwareSampleRate: box.hardwareSampleRate, targetRate: targetSampleRate)
        } else if enableHardwareEngine {
            _ = try startHardwareAudioEngineIfAvailable(
                requestedDSP: lastVoiceProcessingFlag && lastMode == .voiceChat
            )
        }
        #endif
        isRunning = true
    }

    public func rebindInputRoute(_ route: AudioRouteDescriptor) async throws {
        currentRoute = route
        #if canImport(AVFoundation)
        if isRunning && enableHardwareEngine {
            await teardownHardwareEngine()
            _ = try startHardwareAudioEngineIfAvailable(
                requestedDSP: lastVoiceProcessingFlag && lastMode == .voiceChat
            )
        }
        #endif
    }

    public func stopCapture() async {
        isRunning = false
        await teardownHardwareEngine()
    }

    public func activeCapabilities() -> VoiceProcessingCapabilities {
        lastCapabilities
    }

    public func activeRoute() -> AudioRouteDescriptor {
        currentRoute
    }

    public func captureActive() -> Bool {
        isRunning
    }

    // MARK: - Private Hardware AVAudioEngine Tap + SPSC Consumer

    #if canImport(AVFoundation)
    private func startHardwareAudioEngineIfAvailable(requestedDSP: Bool) throws -> Bool {
        let box = EngineBox()
        let inputNode = box.engine.inputNode
        var dspApplied = requestedDSP

        #if os(iOS)
        do {
            try inputNode.setVoiceProcessingEnabled(requestedDSP)
        } catch {
            dspApplied = false
        }
        #endif

        // Always read true hardware sample rate from `inputFormat(forBus: 0)` to avoid
        // AVAudioEngine tap crashes after AirPods / Bluetooth HFP route hot-swaps.
        let hwInputFormat = inputNode.inputFormat(forBus: 0)
        let fallbackOutputFormat = inputNode.outputFormat(forBus: 0)
        let effectiveSampleRate = hwInputFormat.sampleRate > 0 ? hwInputFormat.sampleRate : fallbackOutputFormat.sampleRate
        let effectiveChannels = hwInputFormat.channelCount > 0 ? hwInputFormat.channelCount : fallbackOutputFormat.channelCount
        guard effectiveSampleRate > 0, effectiveChannels > 0 else {
            // Headless CI simulator without virtual audio input device: fall back cleanly without crashing.
            return dspApplied
        }

        let tapFormat = (hwInputFormat.sampleRate > 0 && hwInputFormat.channelCount > 0)
            ? hwInputFormat
            : fallbackOutputFormat

        ringBuffer.reset()
        let spscRef = ringBuffer
        inputNode.installTap(onBus: 0, bufferSize: 1_024, format: tapFormat) { pcmBuffer, _ in
            let frames = Int(pcmBuffer.frameLength)
            let chCount = Int(pcmBuffer.format.channelCount)
            guard frames > 0, chCount > 0, let channels = pcmBuffer.floatChannelData else {
                return
            }
            let mixChannels = chCount > 2 ? 1 : chCount
            _ = spscRef.writeNonInterleavedMonoMix(
                channels: channels,
                channelCount: mixChannels,
                frameCount: frames
            )
        }
        box.tapInstalled = true
        box.hardwareSampleRate = effectiveSampleRate
        box.configChangeObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: box.engine,
            queue: nil
        ) { [weak self] _ in
            guard let self else { return }
            Task { await self.recoverFromConfigurationChange() }
        }

        do {
            box.engine.prepare()
            try box.engine.start()
            engineBox = box
            startDrainLoop(hardwareSampleRate: effectiveSampleRate, targetRate: targetSampleRate)
        } catch {
            if let token = box.configChangeObserver {
                NotificationCenter.default.removeObserver(token)
                box.configChangeObserver = nil
            }
            if box.tapInstalled {
                inputNode.removeTap(onBus: 0)
                box.tapInstalled = false
            }
            throw error
        }
        return dspApplied
    }

    private func recoverFromConfigurationChange() async {
        guard isRunning, enableHardwareEngine else { return }
        await teardownHardwareEngine()
        _ = try? startHardwareAudioEngineIfAvailable(
            requestedDSP: lastVoiceProcessingFlag && lastMode == .voiceChat
        )
    }
    #endif

    /// Internal test seam staging unread hardware-rate samples into the SPSC ring buffer
    /// with an active `MonoAudioResampler` so `teardownHardwareEngine()` residual tail resampling
    /// can be deterministically verified on headless CI hosts without a physical mic.
    func stageHardwareFramesForTesting(_ samples: [Float], hardwareSampleRate: Double) {
        activeResampler = MonoAudioResampler(
            sourceSampleRate: hardwareSampleRate,
            targetSampleRate: targetSampleRate
        )
        _ = samples.withUnsafeBufferPointer { ptr in
            guard let base = ptr.baseAddress else { return 0 }
            return ringBuffer.write(base, count: samples.count)
        }
    }

    private func startDrainLoop(hardwareSampleRate: Double, targetRate: Double) {
        drainTask?.cancel()
        let spscRef = ringBuffer
        let handlerRef = frameHandler
        let resampler = MonoAudioResampler(
            sourceSampleRate: hardwareSampleRate,
            targetSampleRate: targetRate
        )
        activeResampler = resampler
        let chunkFrames = max(320, Int(hardwareSampleRate * 0.04))

        drainTask = Task {
            while !Task.isCancelled {
                let rawChunk = spscRef.read(maxCount: chunkFrames)
                if !rawChunk.isEmpty, let handlerRef {
                    let converted = resampler.convert(monoSamples: rawChunk)
                    if !converted.isEmpty {
                        await handlerRef(converted)
                    }
                } else {
                    try? await Task.sleep(for: .milliseconds(20))
                }
            }
        }
    }

    private func teardownHardwareEngine() async {
        #if canImport(AVFoundation)
        if let box = engineBox {
            engineBox = nil
            if let token = box.configChangeObserver {
                NotificationCenter.default.removeObserver(token)
                box.configChangeObserver = nil
            }
            if box.tapInstalled {
                box.engine.inputNode.removeTap(onBus: 0)
                box.tapInstalled = false
            }
            box.engine.stop()
        }
        #endif

        if let existingDrain = drainTask {
            drainTask = nil
            existingDrain.cancel()
            await existingDrain.value
        }

        let resampler = activeResampler
        activeResampler = nil

        // Drain any residual samples remaining in the SPSC ring buffer and resample to targetSampleRate before reset
        let remaining = ringBuffer.read(maxCount: ringBuffer.capacity)
        ringBuffer.reset()
        if !remaining.isEmpty, let handler = frameHandler {
            let convertedTail = resampler?.convert(monoSamples: remaining) ?? remaining
            if !convertedTail.isEmpty {
                await handler(convertedTail)
            }
        }
    }
}
