import Foundation

struct NativeCreateMeetingBody: Encodable {
    let spaceID: String
    let title: String
    let status: String
    let startedAt: String?

    enum CodingKeys: String, CodingKey {
        case spaceID = "space_id"
        case title
        case status
        case startedAt = "started_at"
    }
}

struct NativeUpsertTranscriptSegmentItem: Encodable {
    let seq: Int
    let startMs: Int64
    let endMs: Int64
    let channel: String
    let speakerLabel: String
    let text: String
    let confidence: Double?

    enum CodingKeys: String, CodingKey {
        case seq
        case startMs = "start_ms"
        case endMs = "end_ms"
        case channel
        case speakerLabel = "speaker_label"
        case text
        case confidence
    }
}

struct NativeUpsertMeetingSegmentsBody: Encodable {
    let segments: [NativeUpsertTranscriptSegmentItem]
    let replace: Bool
}

struct NativePatchMeetingBody: Encodable {
    let title: String?
    let status: String?
    let endedAt: String?
    let summaryMD: String?
    let transcriptMD: String?
    let audioDurationMs: Int64?

    enum CodingKeys: String, CodingKey {
        case title, status
        case endedAt = "ended_at"
        case summaryMD = "summary_md"
        case transcriptMD = "transcript_md"
        case audioDurationMs = "audio_duration_ms"
    }
}

struct NativePromoteMeetingBody: Encodable {
    let targetSpaceID: String
    let stripRawAudio: Bool
    let redactSpeakers: Bool
    let note: String?

    enum CodingKeys: String, CodingKey {
        case targetSpaceID = "target_space_id"
        case stripRawAudio = "strip_raw_audio"
        case redactSpeakers = "redact_speakers"
        case note
    }
}

struct NativeMeetingSummaryWire: Decodable {
    let id: String?
    let spaceID: String?
    let title: String?
    let status: String?
    let hasAudioBlob: Bool?
    let audioFilename: String?

    enum CodingKeys: String, CodingKey {
        case id, title, status
        case spaceID = "space_id"
        case hasAudioBlob = "has_audio_blob"
        case audioFilename = "audio_filename"
    }
}

struct NativeTranscriptSegmentWire: Decodable {
    let id: String?
    let meetingID: String?
    let seq: Int?
    let startMs: Int64?
    let endMs: Int64?
    let createdAt: String?

    enum CodingKeys: String, CodingKey {
        case id, seq
        case meetingID = "meeting_id"
        case startMs = "start_ms"
        case endMs = "end_ms"
        case createdAt = "created_at"
    }
}

struct NativeMeetingEnvelope: Decodable {
    let id: String?
    let spaceID: String?
    let title: String?
    let status: String?
    let meeting: NativeMeetingSummaryWire?
    let segments: [NativeTranscriptSegmentWire]?

    var resolvedID: String? { meeting?.id ?? id }
    var resolvedSpaceID: String? { meeting?.spaceID ?? spaceID }
    var resolvedTitle: String? { meeting?.title ?? title }
    var resolvedStatus: String? { meeting?.status ?? status }

    enum CodingKeys: String, CodingKey {
        case id
        case spaceID = "space_id"
        case title
        case status
        case meeting
        case segments
    }
}
