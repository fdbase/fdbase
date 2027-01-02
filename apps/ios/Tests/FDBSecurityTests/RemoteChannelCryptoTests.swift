import CryptoKit
import FDBCore
import FDBSecurity
import Foundation
import Testing

@Suite("ADR-0009 CryptoKit E2EE Channel v1, FDBase-Sig, Relay Wire v1 & APNs Sealed Push")
struct RemoteChannelCryptoTests {
    @Test("Noise_IK_25519_AESGCM_SHA256 handshake, bidirectional AES-256-GCM transport, and prologue downgrade protection")
    func noiseIKHandshakeAndTransportRoundTrip() throws {
        let clientStatic = try RemoteDHKeyPair(rawRepresentation: Data(repeating: 0x11, count: 32))
        let hostStatic = try RemoteDHKeyPair(rawRepresentation: Data(repeating: 0x22, count: 32))
        let clientEph = try RemoteDHKeyPair(rawRepresentation: Data(repeating: 0x33, count: 32))
        let hostEph = try RemoteDHKeyPair(rawRepresentation: Data(repeating: 0x44, count: 32))

        var i = try NoiseIKHandshakeState(isInitiator: true, routeMode: .relay, localStatic: clientStatic, remoteStaticPublicKey: hostStatic.publicKeyData, ephemeralKeyPair: clientEph)
        var r = try NoiseIKHandshakeState(isInitiator: false, routeMode: .relay, localStatic: hostStatic, ephemeralKeyPair: hostEph)
        let m1 = try i.writeMessage1(payload: Data("hello-from-ios".utf8))
        #expect(m1.count == 32 + 48 + 14 + 16)
        #expect(try r.readMessage1(m1) == Data("hello-from-ios".utf8))

        let (m2, rT0) = try r.writeMessage2(payload: Data("hello-from-host".utf8))
        var rT = rT0
        let (ack, iT0) = try i.readMessage2(m2)
        var iT = iT0
        #expect(ack == Data("hello-from-host".utf8))
        #expect(iT.handshakeHash == rT.handshakeHash)

        let ct = try iT.encrypt(plaintext: Data("POST /approve".utf8), associatedData: Data("req:1".utf8))
        #expect(try rT.decrypt(ciphertext: ct, associatedData: Data("req:1".utf8)) == Data("POST /approve".utf8))
        var tampered = ct; tampered[0] ^= 0xFF
        #expect(throws: RemoteChannelError.decryptionFailed) { _ = try rT.decrypt(ciphertext: tampered, associatedData: Data("req:1".utf8)) }

        // Route-mode downgrade attack (.directLan vs .relay) MUST fail
        var badI = try NoiseIKHandshakeState(isInitiator: true, routeMode: .directLan, localStatic: clientStatic, remoteStaticPublicKey: hostStatic.publicKeyData, ephemeralKeyPair: clientEph)
        var goodR = try NoiseIKHandshakeState(isInitiator: false, routeMode: .relay, localStatic: hostStatic, ephemeralKeyPair: hostEph)
        let badM1 = try badI.writeMessage1(payload: Data("hi".utf8))
        #expect(throws: RemoteChannelError.decryptionFailed) { _ = try goodR.readMessage1(badM1) }
    }

    @Test("FDBase-Sig Ed25519 signing enforces canonical request binding and ±60s clock skew window")
    func fdbaseSigSignAndVerify() throws {
        let kp = try RemoteSigningKeyPair(rawRepresentation: Data(repeating: 0x7A, count: 32))
        let body = Data("{\"host_id\":\"host_01\"}".utf8), now: Int64 = 1_770_000_000
        let hdr = try FDBaseSig.signRequest(keyPair: kp, method: "post", authority: "RELAY.FDBASE.COM", pathAndQuery: "/v1/relay/host?epoch=3", timestamp: now, nonce: "nonce_abc12345", body: body)
        let ok = try FDBaseSig.verifyRequest(headerValue: hdr, method: "POST", authority: "relay.fdbase.com", pathAndQuery: "/v1/relay/host?epoch=3", body: body, nowUnix: now + 60)
        #expect(ok.publicKeyData == kp.publicKeyData && ok.nonce == "nonce_abc12345")
        #expect(throws: RemoteChannelError.timestampOutOfWindow(maxSkewSeconds: 60)) {
            _ = try FDBaseSig.verifyRequest(headerValue: hdr, method: "POST", authority: "relay.fdbase.com", pathAndQuery: "/v1/relay/host?epoch=3", body: body, nowUnix: now + 61)
        }
        #expect(throws: RemoteChannelError.invalidSignature("Ed25519 signature mismatch")) {
            _ = try FDBaseSig.verifyRequest(headerValue: hdr, method: "POST", authority: "relay.fdbase.com", pathAndQuery: "/v1/relay/host?epoch=3", body: Data("tampered".utf8), nowUnix: now)
        }
    }

    @Test("Relay Wire v1 binary frame codec encodes/decodes [1B ver/type][4B link_id][raw bytes] and enforces 256 KiB cap")
    func relayWireV1BinaryFrameCodec() throws {
        let wire = try RelayBinaryFrameCodec.encode(frameType: .data, linkID: 0x0102_0304, payload: Data([0xDE, 0xAD, 0xBE, 0xEF]))
        #expect(Array(wire.prefix(5)) == [0x10, 0x01, 0x02, 0x03, 0x04])
        #expect(try RelayBinaryFrameCodec.decode(wire) == RelayBinaryFrame(frameType: .data, linkID: 0x0102_0304, payload: Data([0xDE, 0xAD, 0xBE, 0xEF])))
        #expect(throws: RemoteChannelError.invalidBinaryFrame("binary frame shorter than 5-byte header")) { _ = try RelayBinaryFrameCodec.decode(Data([0x10, 0, 0, 1])) }
        #expect(throws: RemoteChannelError.invalidBinaryFrame("unsupported binary wire version")) { _ = try RelayBinaryFrameCodec.decode(Data([0x20, 0, 0, 0, 1])) }
        #expect(throws: RemoteChannelError.payloadTooLarge(maxBytes: RelayBinaryFrameCodec.maxPayloadByteCount, actualBytes: RelayBinaryFrameCodec.maxPayloadByteCount + 1)) {
            _ = try RelayBinaryFrameCodec.encode(frameType: .data, linkID: 1, payload: Data(repeating: 0xAB, count: RelayBinaryFrameCodec.maxPayloadByteCount + 1))
        }
    }

    @Test("APNs sealed push helper uses isolated subkey, handles BFU Keychain fallback, and enforces 256-entry replay ring buffer")
    func apnsSealedPushSubkeyBFUAndReplayRing() throws {
        struct MockProvider: APNsPushSubkeyProviding {
            let fn: @Sendable (String) throws -> Data?
            func pushDecryptionSubkey(forHostID hostID: String) throws -> Data? { try fn(hostID) }
        }
        let master = Data((0..<32).map { UInt8($0 + 1) })
        let subA = try APNsSealedPushHelper.derivePushDecryptionSubkey(masterSecret: master, hostID: "host_a", deviceID: "dev_1")
        let subB = try APNsSealedPushHelper.derivePushDecryptionSubkey(masterSecret: master, hostID: "host_b", deviceID: "dev_1")
        #expect(subA.count == 32 && subA != master && subA != subB)

        let content = APNsSealedNotificationContent(title: "部署审批", body: "需要确认生产环境发布", senderID: "bot_deploy", senderName: "发布助手", tier: .needsYou, needsYouBadgeCount: 1)
        let sealed = try APNsSealedPushHelper.seal(content: content, hostID: "host_a", pushID: "push_01", subkey: subA)
        let ring = APNsPushReplayRingBuffer(capacity: 256)
        let okProvider = MockProvider { $0 == "host_a" ? subA : nil }

        let dec = try APNsSealedPushHelper.decrypt(sealedBase64: sealed, hostID: "host_a", pushID: "push_01", keyProvider: okProvider, replayBuffer: ring)
        #expect(dec.decryptedLocally && !dec.usedBFUFallback && dec.title == "部署审批" && dec.body == "需要确认生产环境发布")
        #expect(throws: APNsSealedPushError.replayedPushID("push_01")) {
            _ = try APNsSealedPushHelper.decrypt(sealedBase64: sealed, hostID: "host_a", pushID: "push_01", keyProvider: okProvider, replayBuffer: ring)
        }

        // BFU Keychain unavailable -> graceful localized fallback
        let bfuProvider = MockProvider { _ in throw APNsSealedPushError.keychainUnavailableBeforeFirstUnlock }
        let bfu = try APNsSealedPushHelper.decrypt(sealedBase64: sealed, hostID: "host_a", pushID: "push_02", keyProvider: bfuProvider, replayBuffer: ring, locale: .zh)
        #expect(!bfu.decryptedLocally && bfu.usedBFUFallback && bfu.body == APNsSealedPushHelper.bfuFallbackBody(locale: .zh) && !bfu.body.contains("生产环境"))

        // 256-entry ring buffer eviction & 2.5 KiB ciphertext cap
        let ring2 = APNsPushReplayRingBuffer(capacity: 256)
        for idx in 0..<256 { #expect(ring2.checkAndRecord(pushID: "p_\(idx)") == false) }
        #expect(ring2.checkAndRecord(pushID: "p_0") == true)
        #expect(ring2.checkAndRecord(pushID: "p_256") == false && !ring2.contains("p_0") && ring2.contains("p_256"))
        let huge = APNsSealedNotificationContent(title: "Big", body: String(repeating: "X", count: 3000), senderID: "b", senderName: "B")
        #expect(throws: APNsSealedPushError.self) { _ = try APNsSealedPushHelper.seal(content: huge, hostID: "host_a", pushID: "push_big", subkey: subA) }
    }

    @Test("Cross-platform golden vectors (remote-channel-vectors.json v1) match Rust byte-for-byte")
    func crossPlatformGoldenVectorsMatchRustByteForByte() throws {
        // 1. Noise_IK_25519_AESGCM_SHA256 + 3 AES-256-GCM transport messages
        let iS = try RemoteDHKeyPair(rawRepresentation: try decodeHex("0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"))
        let iE = try RemoteDHKeyPair(rawRepresentation: try decodeHex("2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40"))
        let rS = try RemoteDHKeyPair(rawRepresentation: try decodeHex("4142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f60"))
        let rE = try RemoteDHKeyPair(rawRepresentation: try decodeHex("6162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f80"))
        #expect(encodeHex(iS.publicKeyData) == "07a37cbc142093c8b755dc1b10e86cb426374ad16aa853ed0bdfc0b2b86d1c7c")
        #expect(encodeHex(rS.publicKeyData) == "64b101b1d0be5a8704bd078f9895001fc03e8e9f9522f188dd128d9846d48466")
        #expect(encodeHex(RemoteChannelProtocol.buildPrologue(pattern: .ik, routeMode: .relay)) == "6664626173652d653265652d76314e6f6973655f494b5f32353531395f41455347434d5f53484132353672656c6179")

        var initiator = try NoiseIKHandshakeState(isInitiator: true, routeMode: .relay, localStatic: iS, remoteStaticPublicKey: rS.publicKeyData, ephemeralKeyPair: iE)
        var responder = try NoiseIKHandshakeState(isInitiator: false, routeMode: .relay, localStatic: rS, ephemeralKeyPair: rE)
        let msg1 = try initiator.writeMessage1(payload: Data("fdbase-hello-v1".utf8))
        #expect(encodeHex(msg1) == "5869aff450549732cbaaed5e5df9b30a6da31cb0e5742bad5ad4a1a768f1a67bbeb0a72d563032cfea88c29124d800573170e017427ffe61bf11ab3ee7705d43f893fe38c972826d99a52d72c39884e9fa066ac5b4d5b9af5311bcb267c12cf2c03028bc8cb30ecd62b3e9dedfa242")
        #expect(try responder.readMessage1(msg1) == Data("fdbase-hello-v1".utf8))

        let (msg2, rT0) = try responder.writeMessage2(payload: Data("fdbase-ack-v1".utf8))
        var rT = rT0
        #expect(encodeHex(msg2) == "244fe3b963e899dd295baffce248d3530f3a9a7479ba063002680ebfe7adad49d318f509d7a28d9099569dbac63d32d1de966eaf167392336f2d82bbe6")
        let (ack, iT0) = try initiator.readMessage2(msg2)
        var iT = iT0
        #expect(ack == Data("fdbase-ack-v1".utf8))
        #expect(encodeHex(iT.handshakeHash) == "f64abc0a65c36f928bb4b8784d058efa1f6b86fa96d93f58a67173232782061b")
        #expect(encodeHex(try #require(iT.tx.rawKeyBytes)) == "f64a53bf579e222b4670772162488efa20e40e1eea0cab8618afcbb7826302ba")
        #expect(encodeHex(try #require(iT.rx.rawKeyBytes)) == "9e74f203005739c1f1fa8ebc48a692148973a5ffd04822c22b2b269ef7a36a18")

        let ct0 = try iT.encrypt(plaintext: Data("{\"req_id\":1,\"op\":\"ping\"}".utf8))
        #expect(encodeHex(ct0) == "788929526ef315b45045dc63d9c8f2b79fde536c3d5f7070705e5939d3933031cb9044f1284920cd")
        #expect(try rT.decrypt(ciphertext: ct0) == Data("{\"req_id\":1,\"op\":\"ping\"}".utf8))
        let ct1 = try rT.encrypt(plaintext: Data("{\"req_id\":1,\"ok\":true}".utf8))
        #expect(encodeHex(ct1) == "ae4fc629a0daee53e0dd4a2f50ede26cc7f07a80c754ccff6f75c540f4380d9f0dfc6aa30223")
        #expect(try iT.decrypt(ciphertext: ct1) == Data("{\"req_id\":1,\"ok\":true}".utf8))
        let ct2 = try iT.encrypt(plaintext: Data("approve:grant-42".utf8), associatedData: Data("req:2".utf8))
        #expect(encodeHex(ct2) == "4b5dc6dc8629911aa3bd1f43e8265a2bc3900dafa2e7d8ecca3772c9212261c2")
        #expect(try rT.decrypt(ciphertext: ct2, associatedData: Data("req:2".utf8)) == Data("approve:grant-42".utf8))

        // 2. 6-digit SAS golden vector
        let sas = try RemoteChannelProtocol.deriveSAS6Digit(
            handshakeHash: try decodeHex("1fc78b3085761ff9a33579a0f990bd6c9170b7fe8feeaaed6f792045e3cb7436"),
            hostSigningPublicKey: try decodeHex("020bd427446b723424d80d2cad352ba3df3649d0ef8faae0ca7eb25443941b29"),
            deviceSigningPublicKey: try decodeHex("0b47823e71095dd59be78ac271c576ef389f87b64561ab07cf9a4ebcd02d2041")
        )
        #expect(sas == "178721")

        // 3. FDBase-Sig golden vector (canonical string + Rust Ed25519 signature verification + Swift hedged Ed25519 round-trip)
        let sigKey = try RemoteSigningKeyPair(rawRepresentation: try decodeHex("a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0"))
        #expect(sigKey.publicKeyBase64URL == "C0eCPnEJXdWb54rCccV27zifh7ZFYasHz5pOvNAtIEE")
        #expect(FDBaseSig.canonicalRequestString(method: "GET", authority: "relay.fdbase.com", pathAndQuery: "/v1/relay/device/host-alpha?v=1", timestamp: 1_798_848_000, nonce: "nonce_0123456789abcdef", body: Data())
            == "fdbase-sig-v1\nGET\nrelay.fdbase.com\n/v1/relay/device/host-alpha?v=1\n1798848000\nnonce_0123456789abcdef\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        let rustHdr = "v=1,pk=C0eCPnEJXdWb54rCccV27zifh7ZFYasHz5pOvNAtIEE,ts=1798848000,nonce=nonce_0123456789abcdef,sig=d3YVRNVLR0WZK1lh0EC3cv1oh2h__QcYeFYamgGARkhWb6LIZ6K45Hzszp5U_do_bq7D4-rhM7aY9M_CKuGACQ"
        #expect(try FDBaseSig.verifyRequest(headerValue: rustHdr, method: "GET", authority: "relay.fdbase.com", pathAndQuery: "/v1/relay/device/host-alpha?v=1", body: Data(), nowUnix: 1_798_848_000).publicKeyData == sigKey.publicKeyData)
        let swiftHdr = try FDBaseSig.signRequest(keyPair: sigKey, method: "GET", authority: "relay.fdbase.com", pathAndQuery: "/v1/relay/device/host-alpha?v=1", timestamp: 1_798_848_000, nonce: "nonce_0123456789abcdef", body: Data())
        #expect(try FDBaseSig.verifyRequest(headerValue: swiftHdr, method: "GET", authority: "relay.fdbase.com", pathAndQuery: "/v1/relay/device/host-alpha?v=1", body: Data(), nowUnix: 1_798_848_000).publicKeyData == sigKey.publicKeyData)

        // 4. Relay Wire v1 binary frames golden vectors
        let f1 = try RelayBinaryFrameCodec.encode(frameType: .data, linkID: 42, payload: Data("opaque-e2ee-ciphertext-bytes".utf8))
        #expect(encodeHex(f1) == "100000002a6f70617175652d653265652d636970686572746578742d6279746573")
        let f2 = try RelayBinaryFrameCodec.encode(frameType: .handshake, linkID: 7, payload: Data("noise-handshake-msg".utf8))
        #expect(encodeHex(f2) == "11000000076e6f6973652d68616e647368616b652d6d7367")
    }

    private func encodeHex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
    private func decodeHex(_ hex: String) throws -> Data {
        var bytes: [UInt8] = []; var idx = hex.startIndex
        while idx < hex.endIndex {
            let next = hex.index(idx, offsetBy: 2)
            bytes.append(try #require(UInt8(hex[idx..<next], radix: 16))); idx = next
        }
        return Data(bytes)
    }
}
