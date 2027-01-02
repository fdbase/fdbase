import CryptoKit
import Foundation

public enum RemoteChannelError: Error, Sendable, Equatable, Hashable {
    case invalidKeyLength(expected: Int, actual: Int)
    case invalidEncoding(String)
    case invalidHandshakeState(String)
    case invalidHandshakeMessage(String)
    case decryptionFailed, encryptionFailed, nonceExhausted
    case invalidSignature(String)
    case timestampOutOfWindow(maxSkewSeconds: Int64)
    case invalidBinaryFrame(String)
    case payloadTooLarge(maxBytes: Int, actualBytes: Int)
}

public enum RemoteNoisePattern: String, Sendable, Equatable, Hashable, CaseIterable {
    case ik = "Noise_IK_25519_AESGCM_SHA256"
    public var protocolName: String { rawValue }
    public var suiteID: String { rawValue }
}

public enum RemoteRouteMode: String, Sendable, Equatable, Hashable, CaseIterable {
    case directLan = "direct_lan", directTailscale = "direct_tailscale", directWss = "direct_wss", relay = "relay"
}

public enum RemoteChannelProtocol: Sendable {
    public static let protocolVersion: UInt16 = 1
    public static let minClientVersion = "1.0.0"
    public static let minHostVersion = "1.0.0"
    public static let prologuePrefix = Data("fdbase-e2ee-v1".utf8)
    public static let aeadTagByteCount = 16

    public static func buildPrologue(pattern: RemoteNoisePattern = .ik, routeMode: RemoteRouteMode) -> Data {
        prologuePrefix + Data(pattern.suiteID.utf8) + Data(routeMode.rawValue.utf8)
    }

    public static func deriveSAS6Digit(handshakeHash: Data, hostSigningPublicKey: Data, deviceSigningPublicKey: Data) throws -> String {
        for d in [handshakeHash, hostSigningPublicKey, deviceSigningPublicKey] where d.count != 32 {
            throw RemoteChannelError.invalidKeyLength(expected: 32, actual: d.count)
        }
        var h = SHA256()
        h.update(data: Data("fdbase:sas:v1".utf8)); h.update(data: handshakeHash)
        h.update(data: hostSigningPublicKey); h.update(data: deviceSigningPublicKey)
        let d = Array(h.finalize())
        let num = (UInt32(d[0]) << 24) | (UInt32(d[1]) << 16) | (UInt32(d[2]) << 8) | UInt32(d[3])
        return String(format: "%06u", num % 1_000_000)
    }

    public static func encodeBase64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    public static func decodeBase64URL(_ encoded: String) throws -> Data {
        let t = encoded.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { throw RemoteChannelError.invalidEncoding("empty base64url") }
        var b64 = t.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let rem = b64.count % 4
        if rem == 1 { throw RemoteChannelError.invalidEncoding("invalid base64url length") }
        if rem > 0 { b64.append(String(repeating: "=", count: 4 - rem)) }
        guard let data = Data(base64Encoded: b64) else { throw RemoteChannelError.invalidEncoding("malformed base64url") }
        return data
    }

    public static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

/// Dedicated Ed25519 signing identity keypair (strictly separated from X25519 DH).
public struct RemoteSigningKeyPair: Sendable {
    public let privateKey: Curve25519.Signing.PrivateKey
    public init() { self.privateKey = Curve25519.Signing.PrivateKey() }
    public init(rawRepresentation: Data) throws {
        guard rawRepresentation.count == 32 else { throw RemoteChannelError.invalidKeyLength(expected: 32, actual: rawRepresentation.count) }
        do { self.privateKey = try Curve25519.Signing.PrivateKey(rawRepresentation: rawRepresentation) }
        catch { throw RemoteChannelError.invalidEncoding("invalid Ed25519 private key") }
    }
    public var publicKeyData: Data { privateKey.publicKey.rawRepresentation }
    public var publicKeyBase64URL: String { RemoteChannelProtocol.encodeBase64URL(publicKeyData) }
    public func sign(_ data: Data) throws -> Data {
        do { return try privateKey.signature(for: data) } catch { throw RemoteChannelError.invalidSignature("Ed25519 signing failed") }
    }
}

/// Dedicated X25519 DH keypair for Noise_IK (strictly separated from Ed25519 signing).
public struct RemoteDHKeyPair: Sendable {
    public let privateKey: Curve25519.KeyAgreement.PrivateKey
    public init() { self.privateKey = Curve25519.KeyAgreement.PrivateKey() }
    public init(rawRepresentation: Data) throws {
        guard rawRepresentation.count == 32 else { throw RemoteChannelError.invalidKeyLength(expected: 32, actual: rawRepresentation.count) }
        do { self.privateKey = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: rawRepresentation) }
        catch { throw RemoteChannelError.invalidEncoding("invalid X25519 private key") }
    }
    public var publicKeyData: Data { privateKey.publicKey.rawRepresentation }
    public func dh(remotePublicKeyData: Data) throws -> Data {
        guard remotePublicKeyData.count == 32 else { throw RemoteChannelError.invalidKeyLength(expected: 32, actual: remotePublicKeyData.count) }
        do {
            let remote = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: remotePublicKeyData)
            return try privateKey.sharedSecretFromKeyAgreement(with: remote).withUnsafeBytes { Data($0) }
        } catch { throw RemoteChannelError.invalidEncoding("X25519 key agreement failed") }
    }
}

/// Noise `CipherState` using AES-256-GCM with 12-byte big-endian nonce `[0,0,0,0] || BE64(n)`.
public struct NoiseCipherState: Sendable {
    private var keyData: Data?
    public private(set) var nonce: UInt64

    public init(keyData: Data? = nil, nonce: UInt64 = 0) throws {
        if let keyData, keyData.count != 32 { throw RemoteChannelError.invalidKeyLength(expected: 32, actual: keyData.count) }
        self.keyData = keyData; self.nonce = nonce
    }
    public var hasKey: Bool { keyData != nil }
    public var rawKeyBytes: Data? { keyData }

    public mutating func encrypt(plaintext: Data, associatedData: Data = Data()) throws -> Data {
        guard let keyData else { return plaintext }
        guard nonce < UInt64.max else { throw RemoteChannelError.nonceExhausted }
        let n = try Self.makeNonce(nonce)
        do {
            let box = try AES.GCM.seal(plaintext, using: SymmetricKey(data: keyData), nonce: n, authenticating: associatedData)
            nonce += 1
            var out = Data(capacity: box.ciphertext.count + box.tag.count)
            out.append(box.ciphertext); out.append(box.tag)
            return out
        } catch { throw RemoteChannelError.encryptionFailed }
    }

    public mutating func decrypt(ciphertext: Data, associatedData: Data = Data()) throws -> Data {
        guard let keyData else { return ciphertext }
        guard nonce < UInt64.max else { throw RemoteChannelError.nonceExhausted }
        guard ciphertext.count >= 16 else { throw RemoteChannelError.decryptionFailed }
        let n = try Self.makeNonce(nonce)
        let split = ciphertext.count - 16
        do {
            let box = try AES.GCM.SealedBox(nonce: n, ciphertext: ciphertext.prefix(split), tag: ciphertext.suffix(16))
            let pt = try AES.GCM.open(box, using: SymmetricKey(data: keyData), authenticating: associatedData)
            nonce += 1
            return pt
        } catch { throw RemoteChannelError.decryptionFailed }
    }

    private static func makeNonce(_ n: UInt64) throws -> AES.GCM.Nonce {
        var bytes = [UInt8](repeating: 0, count: 12)
        var be = n.bigEndian
        withUnsafeBytes(of: &be) { raw in for i in 0..<8 { bytes[4 + i] = raw[i] } }
        do { return try AES.GCM.Nonce(data: bytes) } catch { throw RemoteChannelError.encryptionFailed }
    }
}

public struct NoiseTransportState: Sendable {
    public private(set) var tx: NoiseCipherState
    public private(set) var rx: NoiseCipherState
    public let handshakeHash: Data
    public let remoteStaticPublicKey: Data

    public init(tx: NoiseCipherState, rx: NoiseCipherState, handshakeHash: Data, remoteStaticPublicKey: Data) {
        self.tx = tx; self.rx = rx; self.handshakeHash = handshakeHash; self.remoteStaticPublicKey = remoteStaticPublicKey
    }
    public mutating func encrypt(plaintext: Data, associatedData: Data = Data()) throws -> Data { try tx.encrypt(plaintext: plaintext, associatedData: associatedData) }
    public mutating func decrypt(ciphertext: Data, associatedData: Data = Data()) throws -> Data { try rx.decrypt(ciphertext: ciphertext, associatedData: associatedData) }
}

/// Pure CryptoKit `Noise_IK_25519_AESGCM_SHA256` handshake state machine.
public struct NoiseIKHandshakeState: Sendable {
    private let isInitiator: Bool
    private var step = 0
    private var cipher: NoiseCipherState
    private var ck: Data, h: Data
    private let s: RemoteDHKeyPair
    private var e: RemoteDHKeyPair?
    private var rs: Data?, re: Data?

    public init(
        isInitiator: Bool, routeMode: RemoteRouteMode, localStatic: RemoteDHKeyPair,
        remoteStaticPublicKey: Data? = nil, ephemeralKeyPair: RemoteDHKeyPair? = nil, prologueOverride: Data? = nil
    ) throws {
        self.isInitiator = isInitiator; self.s = localStatic; self.e = ephemeralKeyPair
        let name = Data(RemoteNoisePattern.ik.protocolName.utf8)
        let initH = name.count <= 32 ? (name + Data(repeating: 0, count: 32 - name.count)) : Data(SHA256.hash(data: name))
        self.ck = initH; self.h = initH; self.cipher = try NoiseCipherState(keyData: nil)
        mixHash(prologueOverride ?? RemoteChannelProtocol.buildPrologue(pattern: .ik, routeMode: routeMode))
        if isInitiator {
            guard let rs = remoteStaticPublicKey else { throw RemoteChannelError.invalidHandshakeState("missing responder static key") }
            guard rs.count == 32 else { throw RemoteChannelError.invalidKeyLength(expected: 32, actual: rs.count) }
            self.rs = rs; mixHash(rs)
        } else {
            mixHash(localStatic.publicKeyData)
        }
    }

    public mutating func writeMessage1(payload: Data = Data()) throws -> Data {
        guard isInitiator, step == 0, let rs else { throw RemoteChannelError.invalidHandshakeState("invalid writeMessage1 state") }
        let eph = e ?? RemoteDHKeyPair(); e = eph
        var out = eph.publicKeyData; mixHash(eph.publicKeyData)
        try mixKey(eph.dh(remotePublicKeyData: rs))
        out.append(try encryptAndHash(s.publicKeyData))
        try mixKey(s.dh(remotePublicKeyData: rs))
        out.append(try encryptAndHash(payload))
        step = 1; return out
    }

    public mutating func readMessage1(_ message: Data) throws -> Data {
        guard !isInitiator, step == 0 else { throw RemoteChannelError.invalidHandshakeState("invalid readMessage1 state") }
        guard message.count >= 96 else { throw RemoteChannelError.invalidHandshakeMessage("Noise_IK msg1 truncated") }
        let s0 = message.startIndex
        let i32 = message.index(s0, offsetBy: 32), i80 = message.index(s0, offsetBy: 80)
        let rePub = Data(message[s0..<i32]); re = rePub; mixHash(rePub)
        try mixKey(s.dh(remotePublicKeyData: rePub))
        let rsPub = try decryptAndHash(Data(message[i32..<i80]))
        guard rsPub.count == 32 else { throw RemoteChannelError.invalidHandshakeMessage("invalid initiator static key") }
        rs = rsPub; try mixKey(s.dh(remotePublicKeyData: rsPub))
        let payload = try decryptAndHash(Data(message[i80...]))
        step = 1; return payload
    }

    public mutating func writeMessage2(payload: Data = Data()) throws -> (message: Data, transport: NoiseTransportState) {
        guard !isInitiator, step == 1, let re, let rs else { throw RemoteChannelError.invalidHandshakeState("invalid writeMessage2 state") }
        let eph = e ?? RemoteDHKeyPair(); e = eph
        var out = eph.publicKeyData; mixHash(eph.publicKeyData)
        try mixKey(eph.dh(remotePublicKeyData: re)); try mixKey(eph.dh(remotePublicKeyData: rs))
        out.append(try encryptAndHash(payload)); step = 2
        let (c1, c2) = try split()
        return (out, NoiseTransportState(tx: c2, rx: c1, handshakeHash: h, remoteStaticPublicKey: rs))
    }

    public mutating func readMessage2(_ message: Data) throws -> (payload: Data, transport: NoiseTransportState) {
        guard isInitiator, step == 1, let e, let rs else { throw RemoteChannelError.invalidHandshakeState("invalid readMessage2 state") }
        guard message.count >= 48 else { throw RemoteChannelError.invalidHandshakeMessage("Noise_IK msg2 truncated") }
        let s0 = message.startIndex, i32 = message.index(s0, offsetBy: 32)
        let rePub = Data(message[s0..<i32]); re = rePub; mixHash(rePub)
        try mixKey(e.dh(remotePublicKeyData: rePub)); try mixKey(s.dh(remotePublicKeyData: rePub))
        let payload = try decryptAndHash(Data(message[i32...])); step = 2
        let (c1, c2) = try split()
        return (payload, NoiseTransportState(tx: c1, rx: c2, handshakeHash: h, remoteStaticPublicKey: rs))
    }

    private mutating func mixHash(_ data: Data) { var s = SHA256(); s.update(data: h); s.update(data: data); h = Data(s.finalize()) }
    private mutating func mixKey(_ ikm: Data) throws { let (n, k) = Self.hkdf2(ck: ck, ikm: ikm); ck = n; cipher = try NoiseCipherState(keyData: k) }
    private mutating func encryptAndHash(_ pt: Data) throws -> Data { let ct = try cipher.encrypt(plaintext: pt, associatedData: h); mixHash(ct); return ct }
    private mutating func decryptAndHash(_ ct: Data) throws -> Data { let pt = try cipher.decrypt(ciphertext: ct, associatedData: h); mixHash(ct); return pt }
    private func split() throws -> (NoiseCipherState, NoiseCipherState) {
        let (k1, k2) = Self.hkdf2(ck: ck, ikm: Data()); return (try NoiseCipherState(keyData: k1), try NoiseCipherState(keyData: k2))
    }
    private static func hkdf2(ck: Data, ikm: Data) -> (Data, Data) {
        let prk = SymmetricKey(data: Data(HMAC<SHA256>.authenticationCode(for: ikm, using: SymmetricKey(data: ck))))
        let o1 = Data(HMAC<SHA256>.authenticationCode(for: Data([0x01]), using: prk))
        return (o1, Data(HMAC<SHA256>.authenticationCode(for: o1 + Data([0x02]), using: prk)))
    }
}

public struct VerifiedFDBaseSig: Sendable, Equatable, Hashable {
    public let publicKeyData: Data, timestamp: Int64, nonce: String
    public init(publicKeyData: Data, timestamp: Int64, nonce: String) { self.publicKeyData = publicKeyData; self.timestamp = timestamp; self.nonce = nonce }
}

/// Pure CryptoKit Ed25519 `FDBase-Sig` request signer/verifier (`±60s` clock skew).
public enum FDBaseSig: Sendable {
    public static let headerName = "FDBase-Sig"
    public static let maxClockSkewSeconds: Int64 = 60

    public static func canonicalRequestString(method: String, authority: String, pathAndQuery: String, timestamp: Int64, nonce: String, body: Data) -> String {
        "fdbase-sig-v1\n\(method.uppercased())\n\(authority.lowercased())\n\(pathAndQuery)\n\(timestamp)\n\(nonce)\n\(RemoteChannelProtocol.sha256Hex(body))"
    }

    public static func signRequest(keyPair: RemoteSigningKeyPair, method: String, authority: String, pathAndQuery: String, timestamp: Int64, nonce: String, body: Data = Data()) throws -> String {
        try validateNonce(nonce)
        let sig = try keyPair.sign(Data(canonicalRequestString(method: method, authority: authority, pathAndQuery: pathAndQuery, timestamp: timestamp, nonce: nonce, body: body).utf8))
        return "v=1,pk=\(keyPair.publicKeyBase64URL),ts=\(timestamp),nonce=\(nonce),sig=\(RemoteChannelProtocol.encodeBase64URL(sig))"
    }

    public static func verifyRequest(headerValue: String, method: String, authority: String, pathAndQuery: String, body: Data = Data(), nowUnix: Int64) throws -> VerifiedFDBaseSig {
        var f: [String: String] = [:]
        for part in headerValue.split(separator: ",", omittingEmptySubsequences: false) {
            let t = part.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let eq = t.firstIndex(of: "=") else { throw RemoteChannelError.invalidSignature("malformed FDBase-Sig pair") }
            let k = t[..<eq].trimmingCharacters(in: .whitespacesAndNewlines)
            guard ["v", "pk", "ts", "nonce", "sig"].contains(k) else { throw RemoteChannelError.invalidSignature("unknown FDBase-Sig field") }
            f[k] = t[t.index(after: eq)...].trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard f["v"] == "1", let pkStr = f["pk"], let tsStr = f["ts"], let nonce = f["nonce"], let sigStr = f["sig"], let ts = Int64(tsStr) else {
            throw RemoteChannelError.invalidSignature("missing or invalid FDBase-Sig field")
        }
        guard (nowUnix >= ts ? (nowUnix - ts) : (ts - nowUnix)) <= maxClockSkewSeconds else {
            throw RemoteChannelError.timestampOutOfWindow(maxSkewSeconds: maxClockSkewSeconds)
        }
        try validateNonce(nonce)
        let pkData = try RemoteChannelProtocol.decodeBase64URL(pkStr), sigData = try RemoteChannelProtocol.decodeBase64URL(sigStr)
        guard pkData.count == 32, sigData.count == 64 else { throw RemoteChannelError.invalidSignature("invalid key or signature length") }
        let pubKey: Curve25519.Signing.PublicKey
        do { pubKey = try Curve25519.Signing.PublicKey(rawRepresentation: pkData) } catch { throw RemoteChannelError.invalidSignature("invalid Ed25519 public key") }
        let canonical = canonicalRequestString(method: method, authority: authority, pathAndQuery: pathAndQuery, timestamp: ts, nonce: nonce, body: body)
        guard pubKey.isValidSignature(sigData, for: Data(canonical.utf8)) else { throw RemoteChannelError.invalidSignature("Ed25519 signature mismatch") }
        return VerifiedFDBaseSig(publicKeyData: pkData, timestamp: ts, nonce: nonce)
    }

    private static func validateNonce(_ nonce: String) throws {
        guard (8...128).contains(nonce.count), nonce.unicodeScalars.allSatisfy({
            let v = $0.value
            return (0x30...0x39).contains(v) || (0x41...0x5A).contains(v) || (0x61...0x7A).contains(v) || v == 0x2D || v == 0x5F
        }) else { throw RemoteChannelError.invalidSignature("invalid nonce") }
    }
}

public enum RelayBinaryFrameType: UInt8, Sendable, Equatable, Hashable, CaseIterable {
    case data = 0x10, handshake = 0x11, control = 0x12
}

public struct RelayBinaryFrame: Sendable, Equatable, Hashable {
    public let frameType: RelayBinaryFrameType, linkID: UInt32, payload: Data
    public init(frameType: RelayBinaryFrameType, linkID: UInt32, payload: Data) { self.frameType = frameType; self.linkID = linkID; self.payload = payload }
}

/// Relay Wire v1 binary frame codec: `[1B ver/type][4B big-endian link_id][raw E2EE bytes]`.
public enum RelayBinaryFrameCodec: Sendable {
    public static let wireVersion: UInt8 = 1, headerByteCount = 5, maxPayloadByteCount = 256 * 1024

    public static func encode(_ frame: RelayBinaryFrame) throws -> Data { try encode(frameType: frame.frameType, linkID: frame.linkID, payload: frame.payload) }

    public static func encode(frameType: RelayBinaryFrameType, linkID: UInt32, payload: Data) throws -> Data {
        guard payload.count <= maxPayloadByteCount else { throw RemoteChannelError.payloadTooLarge(maxBytes: maxPayloadByteCount, actualBytes: payload.count) }
        var out = Data(capacity: headerByteCount + payload.count)
        out.append(frameType.rawValue)
        var be = linkID.bigEndian; withUnsafeBytes(of: &be) { out.append(contentsOf: $0) }
        out.append(payload); return out
    }

    public static func decode(_ bytes: Data) throws -> RelayBinaryFrame {
        guard bytes.count >= headerByteCount else { throw RemoteChannelError.invalidBinaryFrame("binary frame shorter than 5-byte header") }
        let payloadLen = bytes.count - headerByteCount
        guard payloadLen <= maxPayloadByteCount else { throw RemoteChannelError.payloadTooLarge(maxBytes: maxPayloadByteCount, actualBytes: payloadLen) }
        let s = bytes.startIndex, b0 = bytes[s]
        guard (b0 >> 4) == wireVersion else { throw RemoteChannelError.invalidBinaryFrame("unsupported binary wire version") }
        guard let kind = RelayBinaryFrameType(rawValue: b0) else { throw RemoteChannelError.invalidBinaryFrame("unknown binary frame type") }
        let linkID = (UInt32(bytes[bytes.index(s, offsetBy: 1)]) << 24) | (UInt32(bytes[bytes.index(s, offsetBy: 2)]) << 16)
            | (UInt32(bytes[bytes.index(s, offsetBy: 3)]) << 8) | UInt32(bytes[bytes.index(s, offsetBy: 4)])
        return RelayBinaryFrame(frameType: kind, linkID: linkID, payload: Data(bytes[bytes.index(s, offsetBy: headerByteCount)...]))
    }
}
