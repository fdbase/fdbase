import FDBCore
import FDBNetworking
import FDBSecurity
import Foundation
import os
import Testing

@Suite("URLSessionFDBAPIClient Binary Space Download")
struct SpaceBinaryDownloadTests {
    @Test("Downloads authenticated binary image/PDF via /api/v1/spaces/{slug}/download with Bearer auth")
    func downloadsAuthenticatedBinaryFile() async throws {
        let host = "dl-\(UUID().uuidString.lowercased()).fdbase.test"
        let baseURL = "https://\(host)"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: baseURL)

        let pngPayload = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])
        let captured = OSAllocatedUnfairLock<[CapturedHTTPRequest]>(initialState: [])

        StubURLProtocol.register(host: host) { req in
            captured.withLock { $0.append(req) }
            return StubHTTPResponse(
                statusCode: 200,
                headers: [
                    "Content-Type": "image/png",
                    "ETag": "\"img-1\"",
                    "X-Content-Type-Options": "nosniff",
                ],
                body: pngPayload
            )
        }
        defer { StubURLProtocol.unregister(host: host) }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        try await vault.saveBearerToken("tok_media_123", for: endpoint.serverID)
        let client = URLSessionFDBAPIClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault
        )

        let binary = try await client.downloadSpaceFile(
            endpoint: endpoint,
            spaceSlug: "eng",
            path: "docs/assets/arch.png"
        )

        #expect(binary.path == "docs/assets/arch.png")
        #expect(binary.name == "arch.png")
        #expect(binary.mimeType == "image/png")
        #expect(binary.data == pngPayload)
        #expect(binary.sizeBytes == Int64(pngPayload.count))
        #expect(binary.etag == "\"img-1\"")

        let req = try #require(captured.withLock { $0.first })
        #expect(req.method == "GET")
        #expect(req.url.path == "/api/v1/spaces/eng/download")
        #expect(URLComponents(url: req.url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "path" })?.value == "docs/assets/arch.png")
        #expect(req.header("Authorization") == "Bearer tok_media_123")
    }

    @Test("Rejects path traversal and oversized binary responses before decoding")
    func rejectsTraversalAndOversizedDownloads() async throws {
        let host = "dl-sec-\(UUID().uuidString.lowercased()).fdbase.test"
        let baseURL = "https://\(host)"
        let endpoint = ServerEndpoint(serverID: "srv-\(host)", baseURL: baseURL)

        let requestCount = OSAllocatedUnfairLock<Int>(initialState: 0)
        StubURLProtocol.register(host: host) { _ in
            requestCount.withLock { $0 += 1 }
            return StubHTTPResponse(
                statusCode: 200,
                headers: ["Content-Type": "application/pdf"],
                body: Data(repeating: 0x41, count: 64)
            )
        }
        defer { StubURLProtocol.unregister(host: host) }

        let vault = KeychainStore(backend: InMemoryKeychainBackend())
        let client = URLSessionFDBAPIClient(
            session: StubURLProtocol.makeSession(),
            credentialVault: vault
        )

        // Path traversal must fail client-side without issuing any network call
        await #expect(throws: FDBAppError.self) {
            _ = try await client.downloadSpaceFile(
                endpoint: endpoint,
                spaceSlug: "eng",
                path: "../../etc/passwd"
            )
        }
        #expect(requestCount.withLock { $0 } == 0)

        // Oversized payload must fail with 413 ProblemDetail
        await #expect(throws: FDBAppError.self) {
            _ = try await client.downloadSpaceFile(
                endpoint: endpoint,
                spaceSlug: "eng",
                path: "reports/large.pdf",
                maxBytes: 16
            )
        }
        #expect(requestCount.withLock { $0 } == 1)
    }
}
