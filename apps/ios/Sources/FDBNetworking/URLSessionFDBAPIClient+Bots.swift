import FDBCore
import Foundation

// MARK: - Named Bots & AI Gateway Model Catalog (/api/v1/spaces/{space_id}/bots*, /api/v1/gateway/models)

extension URLSessionFDBAPIClient {
    // MARK: - AI Gateway Model Catalog

    public func listGatewayModels(endpoint: ServerEndpoint) async throws -> [GatewayModelEntry] {
        try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "gateway", "models"],
            method: "GET"
        ) { data, _ in
            if let envelope = try? Self.codecPool.decode(GatewayModelsResponse.self, from: data) {
                return envelope.models
            }
            return try Self.decodeListEnvelope(GatewayModelEntry.self, from: data, envelopeKeys: ["models", "items"])
        }
    }

    // MARK: - Named Bots & Group-Chat Channels

    public func listBots(
        endpoint: ServerEndpoint,
        spaceID: String
    ) async throws -> [BotSummary] {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "bots"],
            method: "GET"
        ) { data, _ in
            try Self.decodeListEnvelope(BotSummary.self, from: data, envelopeKeys: ["bots", "items"])
        }
    }

    public func listBotThreads(
        endpoint: ServerEndpoint,
        spaceID: String
    ) async throws -> [BotThreadSummary] {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "bots", "threads"],
            method: "GET"
        ) { data, _ in
            try Self.decodeListEnvelope(BotThreadSummary.self, from: data, envelopeKeys: ["threads", "items"])
        }
    }

    public func createBotThread(
        endpoint: ServerEndpoint,
        spaceID: String,
        request: CreateBotThreadRequest
    ) async throws -> BotThreadSummary {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "bots", "threads"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(BotThreadSummary.self, from: data)
        }
    }

    public func listBotThreadMessages(
        endpoint: ServerEndpoint,
        spaceID: String,
        threadID: String,
        sinceRev: Int64?
    ) async throws -> [BotThreadMessage] {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        let safeThreadID = try Self.validateSinglePathSegment(threadID, fieldName: "thread_id")
        var items: [URLQueryItem] = []
        if let sinceRev, sinceRev > 0 {
            items.append(URLQueryItem(name: "since_rev", value: String(sinceRev)))
        }
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "bots", "threads", safeThreadID, "messages"],
            method: "GET",
            queryItems: items
        ) { data, _ in
            try Self.decodeListEnvelope(BotThreadMessage.self, from: data, envelopeKeys: ["messages", "items"])
        }
    }

    public func postBotThreadMessage(
        endpoint: ServerEndpoint,
        spaceID: String,
        threadID: String,
        request: PostBotThreadMessageRequest
    ) async throws -> PostBotThreadMessageResponse {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        let safeThreadID = try Self.validateSinglePathSegment(threadID, fieldName: "thread_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "bots", "threads", safeThreadID, "messages"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(PostBotThreadMessageResponse.self, from: data)
        }
    }

    public func listSpaceBotTriggers(
        endpoint: ServerEndpoint,
        spaceID: String
    ) async throws -> [BotTriggerSummary] {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "bots", "triggers"],
            method: "GET"
        ) { data, _ in
            try Self.decodeListEnvelope(BotTriggerSummary.self, from: data, envelopeKeys: ["triggers", "items"])
        }
    }

    public func runBotTrigger(
        endpoint: ServerEndpoint,
        spaceID: String,
        triggerID: String,
        request: RunBotTriggerRequest
    ) async throws -> RunBotTriggerResponse {
        let safeSpaceID = try Self.validateSinglePathSegment(spaceID, fieldName: "space_id")
        let safeTriggerID = try Self.validateSinglePathSegment(triggerID, fieldName: "trigger_id")
        let bodyData = try Self.codecPool.encode(request)
        return try await executeAuthenticated(
            endpoint: endpoint,
            pathSegments: ["api", "v1", "spaces", safeSpaceID, "bots", "triggers", safeTriggerID, "run"],
            method: "POST",
            bodyData: bodyData
        ) { data, _ in
            try Self.codecPool.decode(RunBotTriggerResponse.self, from: data)
        }
    }
}
