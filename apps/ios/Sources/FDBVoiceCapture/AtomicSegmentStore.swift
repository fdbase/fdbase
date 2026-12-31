#if canImport(Accelerate)
import Accelerate
#endif
import CryptoKit
import FDBCore
import Foundation

/// Pure-Swift PCM16 LE WAV encoder + atomic disk writer with `CryptoKit.SHA256` 64-hex digest
/// and `FileProtectionType.completeUntilFirstUserAuthentication` (Layer 5).
public actor AtomicSegmentStore {
    public let baseDirectory: URL
    private let clockDate: @Sendable () -> Date

    public init(
        baseDirectory: URL,
        clockDate: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.baseDirectory = baseDirectory
        self.clockDate = clockDate
    }

    public static func defaultBaseDirectory() -> URL {
        let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return root.appendingPathComponent("FDBase/VoiceCaptureSegments", isDirectory: true)
    }

    /// Returns a physically isolated per-server voice capture directory under `rootDirectory`.
    public static func serverDirectory(
        for serverID: String,
        rootDirectory: URL = defaultBaseDirectory()
    ) -> URL {
        let trimmed = serverID.trimmingCharacters(in: .whitespacesAndNewlines)
        let folder = trimmed.isEmpty ? "default" : sanitizeFilenameComponent(trimmed)
        return rootDirectory.appendingPathComponent(folder, isDirectory: true)
    }

    /// Physically removes the entire per-server directory (WAV segments and queue manifests).
    public static func purgeServerDirectory(
        for serverID: String,
        rootDirectory: URL = defaultBaseDirectory()
    ) {
        let dir = serverDirectory(for: serverID, rootDirectory: rootDirectory)
        if FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.removeItem(at: dir)
        }
    }

    /// Encodes mono float PCM samples into a canonical 16-bit PCM WAV file, writes it atomically
    /// with `completeUntilFirstUserAuthentication`, computes 64-hex SHA-256 over the exact persisted
    /// bytes, and attaches the `env32:v1` energy envelope fingerprint.
    public func persistSegment(
        localSessionID: String,
        seqNo: Int,
        startMs: Int64,
        endMs: Int64,
        samples: [Float],
        sampleRate: Double,
        route: AudioRouteDescriptor,
        speechRatio: Double
    ) throws -> PersistedAudioSegment {
        try FileManager.default.createDirectory(at: baseDirectory, withIntermediateDirectories: true)

        let wavData = Self.encodeMonoPCM16WAV(samples: samples, sampleRate: Int(sampleRate))
        let digest = SHA256.hash(data: wavData)
        let sha256Hex = digest.map { String(format: "%02x", $0) }.joined()
        let fingerprint = AudioFingerprint.computeEnv32V1(samples: samples)

        let sanitizedSession = Self.sanitizeFilenameComponent(localSessionID)
        let fileName = "\(sanitizedSession)_seg_\(String(format: "%05d", seqNo)).wav"
        let targetURL = baseDirectory.appendingPathComponent(fileName, isDirectory: false)

        try Self.writeAtomicallyWithFileProtection(data: wavData, to: targetURL)

        let resolvedDurationMs = max(0, endMs - startMs)

        return PersistedAudioSegment(
            id: "\(sanitizedSession)-seg-\(seqNo)",
            localSessionID: localSessionID,
            seqNo: seqNo,
            startMs: startMs,
            endMs: endMs,
            durationMs: resolvedDurationMs,
            sizeBytes: Int64(wavData.count),
            sha256: sha256Hex,
            audioFingerprint: fingerprint,
            fileName: fileName,
            sampleRate: sampleRate,
            speechRatio: speechRatio,
            route: route,
            createdAtISO8601: HumanFormat.formatISO8601(clockDate())
        )
    }

    /// Returns the local file URL for a persisted segment.
    public func fileURL(for segment: PersistedAudioSegment) -> URL {
        baseDirectory.appendingPathComponent(segment.fileName, isDirectory: false)
    }

    /// Reads the exact persisted audio bytes for verification or upload.
    public func readSegmentData(for segment: PersistedAudioSegment) throws -> Data {
        try Data(contentsOf: fileURL(for: segment))
    }

    /// Verifies that the persisted file on disk still matches its recorded SHA-256 digest.
    public func verifyIntegrity(of segment: PersistedAudioSegment) -> Bool {
        guard let data = try? Data(contentsOf: fileURL(for: segment)) else {
            return false
        }
        let digest = SHA256.hash(data: data)
        let actualHex = digest.map { String(format: "%02x", $0) }.joined()
        return actualHex == segment.sha256
    }

    /// Removes a persisted segment file once safely acknowledged by the control plane.
    public func removeSegmentFile(for segment: PersistedAudioSegment) {
        let url = fileURL(for: segment)
        try? FileManager.default.removeItem(at: url)
    }

    /// Physically removes all persisted segment files under `baseDirectory`.
    public func purgeAllFiles() {
        if FileManager.default.fileExists(atPath: baseDirectory.path) {
            try? FileManager.default.removeItem(at: baseDirectory)
        }
    }

    /// Encodes mono `Float` samples into a standard 44-byte RIFF/WAVE PCM16 LE container.
    public static func encodeMonoPCM16WAV(samples: [Float], sampleRate: Int) -> Data {
        let safeRate = max(8_000, sampleRate)
        let numChannels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate = UInt32(safeRate) * UInt32(numChannels) * UInt32(bitsPerSample / 8)
        let blockAlign = numChannels * (bitsPerSample / 8)
        let dataByteCount = UInt32(samples.count * 2)
        let riffChunkSize = 36 + dataByteCount

        var data = Data()
        data.reserveCapacity(44 + Int(dataByteCount))
        data.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // "RIFF"
        appendLittleEndian(riffChunkSize, to: &data)
        data.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // "WAVE"
        data.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // "fmt "
        appendLittleEndian(UInt32(16), to: &data) // PCM fmt chunk size
        appendLittleEndian(UInt16(1), to: &data) // AudioFormat = 1 (PCM)
        appendLittleEndian(numChannels, to: &data)
        appendLittleEndian(UInt32(safeRate), to: &data)
        appendLittleEndian(byteRate, to: &data)
        appendLittleEndian(blockAlign, to: &data)
        appendLittleEndian(bitsPerSample, to: &data)
        data.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // "data"
        appendLittleEndian(dataByteCount, to: &data)

        guard !samples.isEmpty else { return data }
        #if canImport(Accelerate)
        let count = samples.count
        let vCount = vDSP_Length(count)
        let sanitized: [Float]
        if samples.contains(where: { !$0.isFinite }) {
            sanitized = samples.map { $0.isFinite ? $0 : 0.0 }
        } else {
            sanitized = samples
        }
        var clipped = [Float](repeating: 0.0, count: count)
        var low: Float = -1.0
        var high: Float = 1.0
        vDSP_vclip(sanitized, 1, &low, &high, &clipped, 1, vCount)

        var scaled = [Float](repeating: 0.0, count: count)
        var scale: Float = 32_767.0
        vDSP_vsmul(clipped, 1, &scale, &scaled, 1, vCount)

        var pcm16 = [Int16](repeating: 0, count: count)
        vDSP_vfix16(scaled, 1, &pcm16, 1, vCount)

        #if _endian(big)
        for idx in pcm16.indices {
            pcm16[idx] = pcm16[idx].littleEndian
        }
        #endif
        pcm16.withUnsafeBytes { data.append(contentsOf: $0) }
        #else
        for sample in samples {
            let finite = sample.isFinite ? Double(sample) : 0.0
            let clamped = min(1.0, max(-1.0, finite))
            let scaled = clamped < 0.0 ? clamped * 32_768.0 : clamped * 32_767.0
            let int16Value = Int16(clamping: Int(Foundation.floor(scaled + 0.5)))
            appendLittleEndian(UInt16(bitPattern: int16Value), to: &data)
        }
        #endif
        return data
    }

    /// Writes bytes atomically and applies `FileProtectionType.completeUntilFirstUserAuthentication`.
    public static func writeAtomicallyWithFileProtection(data: Data, to url: URL) throws {
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: [.atomic])
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path
        )
        #endif
    }

    private static func appendLittleEndian(_ value: UInt16, to data: inout Data) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendLittleEndian(_ value: UInt32, to data: inout Data) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func sanitizeFilenameComponent(_ raw: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        let cleaned = raw.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
        let result = String(cleaned)
        return result.isEmpty ? "session" : result
    }
}

/// Summary returned after flushing the durable offline segment upload queue.
public struct SegmentQueueFlushSummary: Sendable, Equatable, Hashable {
    public let uploadedCount: Int
    public let deduplicatedCount: Int
    public let deferredCount: Int
    public let failedCount: Int
    public let remainingCount: Int

    public init(
        uploadedCount: Int,
        deduplicatedCount: Int,
        deferredCount: Int,
        failedCount: Int,
        remainingCount: Int
    ) {
        self.uploadedCount = uploadedCount
        self.deduplicatedCount = deduplicatedCount
        self.deferredCount = deferredCount
        self.failedCount = failedCount
        self.remainingCount = remainingCount
    }
}

/// Durable Layer 5 pending segment upload queue with crash-safe atomic JSON manifest
/// and deterministic exponential backoff retries.
public actor OfflineSegmentUploadQueue {
    private struct QueueManifest: Codable, Sendable {
        var schemaVersion: Int = 1
        var items: [PendingSegmentUpload] = []
    }

    public let manifestURL: URL
    private let baseRetryDelaySeconds: TimeInterval
    private let maxRetryDelaySeconds: TimeInterval
    private let maxAttempts: Int
    private let nowEpochSeconds: @Sendable () -> Double
    private var manifest: QueueManifest
    private var purgeGeneration: UInt64 = 0

    public init(
        directory: URL,
        fileName: String = "pending-segments-queue.json",
        baseRetryDelaySeconds: TimeInterval = 2.0,
        maxRetryDelaySeconds: TimeInterval = 60.0,
        maxAttempts: Int = 8,
        nowEpochSeconds: @escaping @Sendable () -> Double = { Date().timeIntervalSince1970 }
    ) {
        self.manifestURL = directory.appendingPathComponent(fileName, isDirectory: false)
        self.baseRetryDelaySeconds = max(0.0, baseRetryDelaySeconds)
        self.maxRetryDelaySeconds = max(baseRetryDelaySeconds, maxRetryDelaySeconds)
        self.maxAttempts = max(1, maxAttempts)
        self.nowEpochSeconds = nowEpochSeconds
        self.manifest = Self.loadManifest(from: manifestURL)
    }

    /// Computes deterministic exponential backoff delay: `min(maxDelay, baseDelay * 2^(attempt - 1))`.
    public static func backoffDelay(
        attempt: Int,
        baseDelaySeconds: TimeInterval,
        maxDelaySeconds: TimeInterval
    ) -> TimeInterval {
        guard attempt > 0, baseDelaySeconds > 0 else { return 0 }
        let clampedExponent = min(attempt - 1, 16)
        let multiplier = Double(1 << clampedExponent)
        return min(maxDelaySeconds, baseDelaySeconds * multiplier)
    }

    /// Enqueues a persisted segment atomically (idempotent by segment ID) with strict `serverID` scoping.
    public func enqueue(
        _ segment: PersistedAudioSegment,
        remoteSessionID: String?,
        serverID: String? = nil,
        spaceSlug: String? = nil
    ) throws {
        if let existingIndex = manifest.items.firstIndex(where: { $0.id == segment.id }) {
            var updated = manifest.items[existingIndex]
            var changed = false
            if let remoteSessionID, updated.remoteSessionID == nil {
                updated = updated.withRemoteSessionID(remoteSessionID)
                changed = true
            }
            if serverID != nil || spaceSlug != nil {
                let scoped = updated.withServerScope(serverID: serverID, spaceSlug: spaceSlug)
                if scoped != updated {
                    updated = scoped
                    changed = true
                }
            }
            if changed {
                manifest.items[existingIndex] = updated
                try saveManifest()
            }
            return
        }
        let item = PendingSegmentUpload(
            segment: segment,
            serverID: serverID,
            spaceSlug: spaceSlug,
            remoteSessionID: remoteSessionID,
            vfsFileID: nil,
            attemptCount: 0,
            nextAttemptAtEpochSeconds: 0,
            lastErrorDiagnostic: nil
        )
        manifest.items.append(item)
        manifest.items.sort { lhs, rhs in
            if lhs.segment.localSessionID == rhs.segment.localSessionID {
                return lhs.segment.seqNo < rhs.segment.seqNo
            }
            return lhs.segment.createdAtISO8601 < rhs.segment.createdAtISO8601
        }
        try saveManifest()
    }

    /// Binds a newly created remote `capture_session_id` (and optional resolved `spaceSlug`) to all queued segments of a local session.
    public func attachRemoteSessionID(
        _ remoteSessionID: String,
        forLocalSessionID localSessionID: String,
        serverID: String? = nil,
        spaceSlug: String? = nil
    ) throws {
        var modified = false
        for idx in manifest.items.indices where manifest.items[idx].segment.localSessionID == localSessionID {
            var next = manifest.items[idx]
            if next.remoteSessionID != remoteSessionID {
                next = next.withRemoteSessionID(remoteSessionID)
            }
            if serverID != nil || spaceSlug != nil {
                next = next.withServerScope(serverID: serverID, spaceSlug: spaceSlug)
            }
            if next != manifest.items[idx] {
                manifest.items[idx] = next
                modified = true
            }
        }
        if modified {
            try saveManifest()
        }
    }

    public func pendingItems(forServerID serverID: String? = nil) -> [PendingSegmentUpload] {
        guard let serverID, !serverID.isEmpty else {
            return manifest.items
        }
        return manifest.items.filter { $0.serverID == nil || $0.serverID == serverID }
    }

    public func pendingCount(forLocalSessionID localSessionID: String? = nil, serverID: String? = nil) -> Int {
        manifest.items.filter { item in
            if let localSessionID, item.segment.localSessionID != localSessionID {
                return false
            }
            if let serverID, !serverID.isEmpty, let itemServer = item.serverID, !itemServer.isEmpty, itemServer != serverID {
                return false
            }
            return true
        }.count
    }

    /// Flushes all due queued segments through `syncClient`:
    /// 1. Strictly skips items bound to a different `serverID` (preventing cross-server leakage).
    /// 2. Reads real `.wav` bytes from `segmentStore`, verifies `SHA-256`, and uploads binary stream
    ///    to `PUT /api/v1/ext/vfs-stream/{ticket}` to obtain a confirmed `vfsFileID`.
    /// 3. Registers the segment at `/api/v1/ext/routes/workspace-meetings/capture-sessions/{id}/segments`.
    /// 4. Removes the local `.wav` file ONLY after confirmed `2xx` across both steps.
    public func flush(
        endpoint: ServerEndpoint,
        syncClient: any CaptureSessionSyncClientProtocol,
        segmentStore: AtomicSegmentStore? = nil,
        resolveRemoteSessionID: (@Sendable (String) async throws -> String)? = nil
    ) async throws -> SegmentQueueFlushSummary {
        let now = nowEpochSeconds()
        var uploadedCount = 0
        var deduplicatedCount = 0
        var deferredCount = 0
        var failedCount = 0

        let flushGeneration = purgeGeneration
        let snapshot = manifest.items
        if snapshot.isEmpty {
            return SegmentQueueFlushSummary(
                uploadedCount: 0,
                deduplicatedCount: 0,
                deferredCount: 0,
                failedCount: 0,
                remainingCount: 0
            )
        }

        let snapshotIDs = Set(snapshot.map(\.id))
        var updatedItems: [PendingSegmentUpload] = []
        updatedItems.reserveCapacity(snapshot.count)

        for var item in snapshot {
            guard purgeGeneration == flushGeneration else {
                return SegmentQueueFlushSummary(
                    uploadedCount: uploadedCount,
                    deduplicatedCount: deduplicatedCount,
                    deferredCount: 0,
                    failedCount: 0,
                    remainingCount: manifest.items.count
                )
            }

            // Strict per-server isolation: never flush or delete segments belonging to another workspace
            if let itemServer = item.serverID, !itemServer.isEmpty, itemServer != endpoint.serverID {
                deferredCount += 1
                updatedItems.append(item)
                continue
            }

            if item.attemptCount >= maxAttempts {
                failedCount += 1
                updatedItems.append(item)
                continue
            }
            if item.nextAttemptAtEpochSeconds > now {
                deferredCount += 1
                updatedItems.append(item)
                continue
            }

            do {
                let targetRemoteID: String
                if let existingRemoteID = item.remoteSessionID, !existingRemoteID.isEmpty {
                    targetRemoteID = existingRemoteID
                } else if let resolveRemoteSessionID {
                    let createdID = try await resolveRemoteSessionID(item.segment.localSessionID)
                    guard purgeGeneration == flushGeneration else {
                        return SegmentQueueFlushSummary(
                            uploadedCount: uploadedCount,
                            deduplicatedCount: deduplicatedCount,
                            deferredCount: 0,
                            failedCount: 0,
                            remainingCount: manifest.items.count
                        )
                    }
                    item = item.withRemoteSessionID(createdID)
                    targetRemoteID = createdID
                } else {
                    deferredCount += 1
                    updatedItems.append(item)
                    continue
                }

                // Upload real WAV payload to VFS stream before registering segment metadata
                var resolvedVFSFileID = item.vfsFileID
                if resolvedVFSFileID == nil, let segmentStore {
                    let wavData = try await segmentStore.readSegmentData(for: item.segment)
                    let actualDigest = SHA256.hash(data: wavData).map { String(format: "%02x", $0) }.joined()
                    guard actualDigest == item.segment.sha256 else {
                        throw FDBAppError.unexpected(
                            typeName: "CorruptedAudioSegment",
                            detail: "Local WAV SHA-256 mismatch for \(item.segment.fileName)"
                        )
                    }
                    let uploadedID = try await syncClient.uploadSegmentAudioToVFS(
                        endpoint: endpoint,
                        spaceSlug: item.spaceSlug,
                        sessionID: targetRemoteID,
                        fileName: item.segment.fileName,
                        sha256: item.segment.sha256,
                        wavData: wavData
                    )
                    guard purgeGeneration == flushGeneration else {
                        return SegmentQueueFlushSummary(
                            uploadedCount: uploadedCount,
                            deduplicatedCount: deduplicatedCount,
                            deferredCount: 0,
                            failedCount: 0,
                            remainingCount: manifest.items.count
                        )
                    }
                    resolvedVFSFileID = uploadedID
                    item = item.withVFSFileID(uploadedID)
                }

                let request = UploadCaptureSegmentRequest(
                    seqNo: item.segment.seqNo,
                    startMs: item.segment.startMs,
                    endMs: item.segment.endMs,
                    sha256: item.segment.sha256,
                    audioFingerprint: item.segment.audioFingerprint,
                    vfsFileID: resolvedVFSFileID,
                    durationMs: item.segment.durationMs,
                    sizeBytes: item.segment.sizeBytes,
                    metadata: [
                        "route_kind": .string(item.segment.route.kind.rawValue),
                        "route_name": .string(item.segment.route.name),
                        "speech_ratio": .double(item.segment.speechRatio),
                    ]
                )

                let response = try await syncClient.uploadSegment(
                    endpoint: endpoint,
                    sessionID: targetRemoteID,
                    request: request
                )
                guard purgeGeneration == flushGeneration else {
                    return SegmentQueueFlushSummary(
                        uploadedCount: uploadedCount,
                        deduplicatedCount: deduplicatedCount,
                        deferredCount: 0,
                        failedCount: 0,
                        remainingCount: manifest.items.count
                    )
                }

                if response.isDuplicate || response.dedupStatus == "dup_exact" {
                    deduplicatedCount += 1
                } else {
                    uploadedCount += 1
                }
                if let segmentStore {
                    await segmentStore.removeSegmentFile(for: item.segment)
                }
            } catch {
                guard purgeGeneration == flushGeneration else {
                    return SegmentQueueFlushSummary(
                        uploadedCount: uploadedCount,
                        deduplicatedCount: deduplicatedCount,
                        deferredCount: 0,
                        failedCount: 0,
                        remainingCount: manifest.items.count
                    )
                }
                let nextAttemptNumber = item.attemptCount + 1
                let delay = Self.backoffDelay(
                    attempt: nextAttemptNumber,
                    baseDelaySeconds: baseRetryDelaySeconds,
                    maxDelaySeconds: maxRetryDelaySeconds
                )
                let humanError = HumanError.present(anyError: error)
                let failedItem = item.recordingFailure(
                    nextAttemptAt: now + delay,
                    diagnostic: humanError.diagnostic
                )
                failedCount += 1
                updatedItems.append(failedItem)
            }
        }

        guard purgeGeneration == flushGeneration else {
            return SegmentQueueFlushSummary(
                uploadedCount: uploadedCount,
                deduplicatedCount: deduplicatedCount,
                deferredCount: 0,
                failedCount: 0,
                remainingCount: manifest.items.count
            )
        }

        let newlyEnqueued = manifest.items.filter { !snapshotIDs.contains($0.id) }
        manifest.items = updatedItems + newlyEnqueued
        if manifest.items.isEmpty {
            if FileManager.default.fileExists(atPath: manifestURL.path) {
                try? FileManager.default.removeItem(at: manifestURL)
            }
        } else {
            try saveManifest()
        }

        return SegmentQueueFlushSummary(
            uploadedCount: uploadedCount,
            deduplicatedCount: deduplicatedCount,
            deferredCount: deferredCount,
            failedCount: failedCount,
            remainingCount: manifest.items.count
        )
    }

    public func clearAll() throws {
        purgeGeneration &+= 1
        manifest.items = []
        if FileManager.default.fileExists(atPath: manifestURL.path) {
            try? FileManager.default.removeItem(at: manifestURL)
        }
    }

    /// Clears all pending queue items in memory, increments `purgeGeneration` so any suspended
    /// `flush(...)` task cannot resurrect purged items or recreate the directory, and removes the
    /// persisted queue manifest without re-creating any file on disk.
    public func purgeAllAndRemoveManifest() {
        purgeGeneration &+= 1
        manifest.items = []
        if FileManager.default.fileExists(atPath: manifestURL.path) {
            try? FileManager.default.removeItem(at: manifestURL)
        }
    }

    // MARK: - Private Atomic Persistence

    private func saveManifest() throws {
        let dir = manifestURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(manifest)
        try AtomicSegmentStore.writeAtomicallyWithFileProtection(data: data, to: manifestURL)
    }

    private static func loadManifest(from url: URL) -> QueueManifest {
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(QueueManifest.self, from: data) else {
            return QueueManifest()
        }
        return decoded
    }
}
