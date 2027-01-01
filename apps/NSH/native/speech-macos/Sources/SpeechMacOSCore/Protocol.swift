import Foundation

/// JSONL stdin commands accepted by `fdbase-speech-macos`.
public struct SpeechHelperCommand: Codable, Sendable, Equatable {
    public let cmd: String
    public let generation: UInt64?
    public let locale: String?

    public init(cmd: String, generation: UInt64? = nil, locale: String? = nil) {
        self.cmd = cmd
        self.generation = generation
        self.locale = locale
    }
}

/// JSONL stdout events emitted by `fdbase-speech-macos`.
public struct SpeechHelperEvent: Codable, Sendable, Equatable {
    public let type: String
    public let generation: UInt64?
    public let text: String?
    public let progress: Double?
    public let rms: Double?
    public let backend: String?
    public let locale: String?
    public let available: Bool?
    public let code: String?
    public let message: String?

    public init(
        type: String,
        generation: UInt64? = nil,
        text: String? = nil,
        progress: Double? = nil,
        rms: Double? = nil,
        backend: String? = nil,
        locale: String? = nil,
        available: Bool? = nil,
        code: String? = nil,
        message: String? = nil
    ) {
        self.type = type
        self.generation = generation
        self.text = text
        self.progress = progress
        self.rms = rms
        self.backend = backend
        self.locale = locale
        self.available = available
        self.code = code
        self.message = message
    }

    public func encodeJSONLine() -> String? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(self),
              let line = String(data: data, encoding: .utf8) else {
            return nil
        }
        return line
    }
}
