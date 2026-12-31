import FDBCore
import FDBSecurity
import Foundation
import Testing

@Suite("KeychainStore")
struct KeychainStoreTests {
    @Test("Round-trips full ServerCredentials and preserves partial field updates")
    func roundTripAndPartialUpdates() async throws {
        let backend = InMemoryKeychainBackend()
        let store = KeychainStore(backend: backend)

        let initial = ServerCredentials(
            bearerToken: "fdb_initial_token_123",
            sessionCookie: "session_cookie_abc",
            refreshHint: "hint_1",
            sessionID: "sess_001",
            tokenExpiresAt: "2026-12-31T00:00:00Z",
            spkiPins: ["sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="]
        )
        try await store.saveCredentials(initial, for: "prod")
        let loaded = try await store.readCredentials(for: "prod")
        #expect(loaded == initial)

        // Verify physical split into fdbase.session.<id> and fdbase.trust.<id>
        #expect(backend.hasAccount(account: try KeychainStore.sessionAccountName(for: "prod")))
        #expect(backend.hasAccount(account: try KeychainStore.trustAccountName(for: "prod")))
        #expect(!backend.hasAccount(account: try KeychainStore.accountName(for: "prod")))

        // Updating bearer token must preserve cookie, sessionID, and SPKI pins
        try await store.saveBearerToken("fdb_rotated_token_456", for: "prod")
        #expect(try await store.readBearerToken(for: "prod") == "fdb_rotated_token_456")
        #expect(try await store.readSessionCookie(for: "prod") == "session_cookie_abc")
        #expect(try await store.readSPKIPins(for: "prod") == initial.spkiPins)

        // Updating session cookie preserves bearer token and pins
        try await store.saveSessionCookie("session_cookie_xyz", for: "prod")
        #expect(try await store.readBearerToken(for: "prod") == "fdb_rotated_token_456")
        #expect(try await store.readSessionCookie(for: "prod") == "session_cookie_xyz")

        // Updating SPKI pins preserves auth secrets
        let newPins: Set<String> = ["sha256/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB="]
        try await store.saveSPKIPins(newPins, for: "prod")
        #expect(try await store.readSPKIPins(for: "prod") == newPins)
        #expect(try await store.readBearerToken(for: "prod") == "fdb_rotated_token_456")
    }

    @Test("clearServer wipes session tokens while preserving pinned SPKI trust anchors across logout")
    func clearServerPreservesTrustPinsUntilExplicitTrustDelete() async throws {
        let backend = InMemoryKeychainBackend()
        let store = KeychainStore(backend: backend)
        let pin = "sha256/CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC="

        try await store.saveCredentials(
            ServerCredentials(
                bearerToken: "fdb_live_tok",
                sessionCookie: "sess_live_cookie",
                refreshHint: "rot_hint",
                sessionID: "sid_9",
                spkiPins: [pin]
            ),
            for: "lan-corp"
        )

        // Session logout / 401 wipe: auth secrets deleted, SPKI trust pins preserved!
        try await store.clearServer("lan-corp")
        #expect(try await store.readBearerToken(for: "lan-corp") == nil)
        #expect(try await store.readSessionCookie(for: "lan-corp") == nil)
        #expect(try await store.readSPKIPins(for: "lan-corp") == [pin])
        let postLogoutCreds = try await store.readCredentials(for: "lan-corp")
        #expect(postLogoutCreds?.hasAuthSecret == false)
        #expect(postLogoutCreds?.spkiPins == [pin])

        // Re-login saving only bearer token preserves existing SPKI trust pins
        try await store.saveCredentials(ServerCredentials(bearerToken: "fdb_relogin_tok"), for: "lan-corp")
        #expect(try await store.readBearerToken(for: "lan-corp") == "fdb_relogin_tok")
        #expect(try await store.readSPKIPins(for: "lan-corp") == [pin])

        // Explicit complete server removal deletes both session and trust pins
        try await store.deleteServerCompletely("lan-corp")
        #expect(try await store.readCredentials(for: "lan-corp") == nil)
        #expect(try await store.readSPKIPins(for: "lan-corp").isEmpty)
        #expect(backend.rawCount() == 0)
    }

    @Test("Transparently migrates legacy fdbase.server.<id> records into split session + trust accounts")
    func transparentLegacyMigration() async throws {
        let backend = InMemoryKeychainBackend()
        let store = KeychainStore(backend: backend)
        let legacyAccount = try KeychainStore.accountName(for: "legacy-srv")
        let pin = "sha256/DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD="

        let legacyCreds = ServerCredentials(
            bearerToken: "fdb_legacy_bearer",
            sessionCookie: "legacy_cookie",
            spkiPins: [pin]
        )
        let legacyData = try JSONEncoder().encode(legacyCreds)
        try backend.write(legacyData, service: KeychainStore.defaultService, account: legacyAccount)
        #expect(backend.hasAccount(account: legacyAccount))

        // First read migrates transparently and deletes legacy combined entry
        let migrated = try await store.readCredentials(for: "legacy-srv")
        #expect(migrated == legacyCreds)
        #expect(!backend.hasAccount(account: legacyAccount))
        #expect(backend.hasAccount(account: try KeychainStore.sessionAccountName(for: "legacy-srv")))
        #expect(backend.hasAccount(account: try KeychainStore.trustAccountName(for: "legacy-srv")))

        // Subsequent clearServer preserves the migrated SPKI trust pin
        try await store.clearServer("legacy-srv")
        #expect(try await store.readBearerToken(for: "legacy-srv") == nil)
        #expect(try await store.readSPKIPins(for: "legacy-srv") == [pin])
    }

    @Test("Isolates credentials strictly per serverID")
    func multiServerIsolation() async throws {
        let backend = InMemoryKeychainBackend()
        let store = KeychainStore(backend: backend)

        #expect(try KeychainStore.accountName(for: "prod") == "fdbase.server.prod")
        #expect(try KeychainStore.sessionAccountName(for: "prod") == "fdbase.session.prod")
        #expect(try KeychainStore.trustAccountName(for: "prod") == "fdbase.trust.prod")

        try await store.saveBearerToken("fdb_prod_secret", for: "prod")
        try await store.saveBearerToken("fdb_staging_secret", for: "staging")

        #expect(try await store.readBearerToken(for: "prod") == "fdb_prod_secret")
        #expect(try await store.readBearerToken(for: "staging") == "fdb_staging_secret")

        try await store.clearServer("prod")
        #expect(try await store.readCredentials(for: "prod") == nil)
        #expect(try await store.readBearerToken(for: "staging") == "fdb_staging_secret")
    }

    @Test("Wipes corrupted JSON payload safely without destroying split SPKI trust pins")
    func corruptedPayloadRecovery() async throws {
        let backend = InMemoryKeychainBackend()
        let store = KeychainStore(backend: backend)

        // 1. Legacy corrupted record is wiped cleanly
        let legacyAccount = try KeychainStore.accountName(for: "corrupt-srv")
        try backend.write(Data("{not valid json!!!".utf8), service: KeychainStore.defaultService, account: legacyAccount)
        #expect(backend.rawCount() == 1)
        let result = try await store.readCredentials(for: "corrupt-srv")
        #expect(result == nil)
        #expect(backend.rawCount() == 0)

        // 2. Corrupted session record wipes only session while keeping trust pins intact
        let pin = "sha256/EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE="
        try await store.saveSPKIPins([pin], for: "pinned-srv")
        let sessionAccount = try KeychainStore.sessionAccountName(for: "pinned-srv")
        try backend.write(Data("corrupt-session".utf8), service: KeychainStore.defaultService, account: sessionAccount)

        let recovered = try await store.readCredentials(for: "pinned-srv")
        #expect(recovered?.bearerToken == nil)
        #expect(recovered?.spkiPins == [pin])
        #expect(!backend.hasAccount(account: sessionAccount))
    }

    @Test("Rejects blank serverID")
    func rejectsBlankServerID() async {
        let store = KeychainStore(backend: InMemoryKeychainBackend())
        await #expect(throws: KeychainError.invalidServerID) {
            try await store.saveBearerToken("fdb_secret", for: "   ")
        }
    }
}
