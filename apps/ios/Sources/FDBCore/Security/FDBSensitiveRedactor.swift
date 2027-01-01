import Foundation

/// Single source of truth (SSOT) deterministic redactor implementing all 8 ADR-0009 golden
/// vectors (`contracts/diagnostics-redaction-golden.json`) plus comprehensive mobile secret
/// hygiene across `HumanErrorPresenter`, `SafeLogger`, and `DiagnosticsRedactor` (18 rules):
/// - Closed & truncated/unclosed PEM private key blocks (linear O(N), zero backtracking)
/// - PostgreSQL DSN & HTTP/HTTPS URL userinfo credentials (including `@` inside passwords)
/// - `fdb://` pairing / OIDC callback one-time `code=` parameters
/// - Case-insensitive `Bearer` & `Basic` authorization credentials
/// - Standalone three-segment JWTs (`eyJ...`)
/// - High-confidence API keys / PATs (`sk-`, `fdb_`, `ghp_`, `github_pat_`, `gho_`, `AKIA`)
/// - Vault `enc:v1:` ciphertext envelopes
/// - Double-quoted (JSON/KV), single-quoted, and unquoted secret fields (`password`, `token`,
///   `secret`, `code_verifier`, `pair_code`, `client_secret`, `api_key`, etc.)
/// - HTTP `Cookie:` / `Set-Cookie:` headers and `fdbase_session=` cookies
/// - macOS/Unix (`/Users/`, `/home/`), Windows (`C:\Users\`), and iOS sandbox container paths
///
/// Uses a zero-allocation single-pass ASCII case-insensitive trigger scan so clean strings
/// short-circuit without invoking regex evaluation.
public enum FDBSensitiveRedactor: Sendable {
    // safety-audit: NSRegularExpression is immutable after initialization and thread-safe for concurrent matching.
    private struct CompiledRule: @unchecked Sendable {
        let regex: NSRegularExpression
        let replacement: String
    }

    private static let compiledRules: [CompiledRule] = {
        let specs: [(pattern: String, replacement: String, options: NSRegularExpression.Options)] = [
            // 1. Complete PEM private key blocks (multiline)
            (
                #"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"#,
                "[REDACTED_PRIVATE_KEY]",
                []
            ),
            // 2. Truncated / unclosed PEM private key header + remainder (linear O(N), zero backtracking)
            (
                #"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*"#,
                "[REDACTED_PRIVATE_KEY]",
                []
            ),
            // 3. PostgreSQL connection DSNs (supports passwords containing '@')
            (
                #"\b(postgres(?:ql)?://)([^\s/?#]+)@"#,
                "$1[REDACTED]@",
                [.caseInsensitive]
            ),
            // 4. HTTP / HTTPS URL userinfo credentials
            (
                #"\b(https?://)([^\s/?#]+)@"#,
                "$1[REDACTED]@",
                [.caseInsensitive]
            ),
            // 5. fdb:// one-time pairing / callback code query parameter
            (
                #"(fdb://[^\s"'`#]*?[?&]code=)(?!\[REDACTED)[^&\s"'`#]+"#,
                "$1[REDACTED]",
                [.caseInsensitive]
            ),
            // 6. Authorization Bearer tokens (must run before standalone JWT & API key rules)
            (
                #"\b((?:authorization\s*[:=]\s*)?Bearer\s+)(?!\[REDACTED)[A-Za-z0-9._~+/=-]+"#,
                "$1[REDACTED]",
                [.caseInsensitive]
            ),
            // 7. Authorization Basic credentials
            (
                #"\b((?:authorization\s*[:=]\s*)?Basic\s+)(?!\[REDACTED)[A-Za-z0-9+/=]{6,}"#,
                "$1[REDACTED]",
                [.caseInsensitive]
            ),
            // 8. Standalone three-segment JWTs
            (
                #"\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b"#,
                "[REDACTED_JWT]",
                []
            ),
            // 9. High-confidence API keys & PATs (OpenAI sk-, FDBase fdb_/fdb_pc_/fdb_wt_, GitHub ghp_/gho_/github_pat_, AWS AKIA)
            (
                #"\b(?:sk-[A-Za-z0-9_-]{12,}|fdb_(?!\[REDACTED)[A-Za-z0-9_~.-]{4,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|gho_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b"#,
                "[REDACTED_KEY]",
                []
            ),
            // 10. Vault enc:v1: ciphertext envelopes
            (
                #"enc:v1:(?!\[REDACTED\])[A-Za-z0-9+/=._:-]+"#,
                "enc:v1:[REDACTED]",
                []
            ),
            // 11. JSON & double-quoted secret fields (handles multi-word values with spaces & escaped quotes)
            (
                #"("?(?:password|passwd|secret|token|access_token|refresh_token|desktop_token|session_cookie|api_key|apikey|authorization|cookie|set-cookie|private_key|client_secret|code_verifier|pair_code)"?\s*[:=]\s*")(?!\[REDACTED)([^"\\]*(?:\\.[^"\\]*)*)(")"#,
                "$1[REDACTED]$3",
                [.caseInsensitive]
            ),
            // 12. Single-quoted secret fields (handles multi-word values with spaces & escaped quotes)
            (
                #"('?(?:password|passwd|secret|token|access_token|refresh_token|desktop_token|session_cookie|api_key|apikey|authorization|cookie|set-cookie|private_key|client_secret|code_verifier|pair_code)'?\s*[:=]\s*')(?!\[REDACTED)([^'\\]*(?:\\.[^'\\]*)*)(')"#,
                "$1[REDACTED]$3",
                [.caseInsensitive]
            ),
            // 13. HTTP Cookie / Set-Cookie headers
            (
                #"\b((?:set-)?cookie\s*:\s*)(?!\[REDACTED\])[^\r\n"]+"#,
                "$1[REDACTED]",
                [.caseInsensitive]
            ),
            // 14. fdbase_session cookie assignments
            (
                #"\b(fdbase_session\s*=\s*)(?!\[REDACTED\])[^;\s,'"&}\r\n]+"#,
                "$1[REDACTED]",
                [.caseInsensitive]
            ),
            // 15. Unquoted key=value / key:value secret parameters (preserves already-redacted JWT/API keys & bare `code=`)
            (
                #"(\b(?:password|passwd|secret|token|access_token|refresh_token|desktop_token|session_cookie|api_key|apikey|private_key|client_secret|code_verifier|pair_code)\b\s*[:=]\s*)(?!\[REDACTED)([^\s,&;"'}\]]+)"#,
                "$1[REDACTED]",
                [.caseInsensitive]
            ),
            // 16. macOS / Unix home paths
            (
                #"/(Users|home)/(?!\[REDACTED\])[^/\s"'`]+/"#,
                "/$1/[REDACTED]/",
                []
            ),
            // 17. Windows home paths
            (
                #"([A-Za-z]:\\Users\\)(?!\[REDACTED\])[^\\\s"'`]+(\\)"#,
                "$1[REDACTED]$2",
                []
            ),
            // 18. iOS application sandbox container UUID paths
            (
                #"/(?:private/)?var/mobile/Containers/(Data|Bundle)/Application/(?!\[REDACTED\])[0-9A-Fa-f-]+/"#,
                "/var/mobile/Containers/$1/Application/[REDACTED]/",
                [.caseInsensitive]
            ),
        ]

        return specs.compactMap { spec in
            guard let regex = try? NSRegularExpression(pattern: spec.pattern, options: spec.options) else {
                return nil
            }
            return CompiledRule(regex: regex, replacement: spec.replacement)
        }
    }()

    /// Deterministically redacts all sensitive patterns in `input`.
    public static func redact(_ input: String) -> String {
        guard !input.isEmpty, mayContainSensitiveMaterial(input) else {
            return input
        }
        var output = input
        for rule in compiledRules {
            let range = NSRange(output.startIndex..<output.endIndex, in: output)
            output = rule.regex.stringByReplacingMatches(
                in: output,
                options: [],
                range: range,
                withTemplate: rule.replacement
            )
        }
        return output
    }

    // MARK: - Single-Pass Zero-Allocation Case-Insensitive ASCII Trigger Scan

    private static let kwBegin: [UInt8] = Array("-----begin".utf8)
    private static let kwScheme: [UInt8] = Array("://".utf8)
    private static let kwBearer: [UInt8] = Array("bearer".utf8)
    private static let kwBasic: [UInt8] = Array("basic".utf8)
    private static let kwEyj: [UInt8] = Array("eyj".utf8)
    private static let kwEncV1: [UInt8] = Array("enc:v1:".utf8)
    private static let kwSkDash: [UInt8] = Array("sk-".utf8)
    private static let kwSecret: [UInt8] = Array("secret".utf8)
    private static let kwFdbUnderscore: [UInt8] = Array("fdb_".utf8)
    private static let kwFdbaseSession: [UInt8] = Array("fdbase_session".utf8)
    private static let kwGhp: [UInt8] = Array("ghp_".utf8)
    private static let kwGho: [UInt8] = Array("gho_".utf8)
    private static let kwGithubPat: [UInt8] = Array("github_pat_".utf8)
    private static let kwAkia: [UInt8] = Array("akia".utf8)
    private static let kwApiKey: [UInt8] = Array("api_key".utf8)
    private static let kwApikey: [UInt8] = Array("apikey".utf8)
    private static let kwAuthorization: [UInt8] = Array("authorization".utf8)
    private static let kwCookie: [UInt8] = Array("cookie".utf8)
    private static let kwCodeVerifier: [UInt8] = Array("code_verifier".utf8)
    private static let kwPassword: [UInt8] = Array("password".utf8)
    private static let kwPasswd: [UInt8] = Array("passwd".utf8)
    private static let kwPrivateKey: [UInt8] = Array("private_key".utf8)
    private static let kwPairCode: [UInt8] = Array("pair_code".utf8)
    private static let kwToken: [UInt8] = Array("token".utf8)
    private static let kwSlashUsers: [UInt8] = Array("/users/".utf8)
    private static let kwSlashHome: [UInt8] = Array("/home/".utf8)
    private static let kwSlashVarMobile: [UInt8] = Array("/var/mobile/".utf8)
    private static let kwBackslashUsers: [UInt8] = Array(#"\users\"#.utf8)

    /// Fast linear scan over UTF-8 bytes checking all case-insensitive ASCII rule triggers
    /// without allocating a lowercased copy of `input`.
    static func mayContainSensitiveMaterial(_ input: String) -> Bool {
        if let hit = input.utf8.withContiguousStorageIfAvailable({ scanBuffer($0) }) {
            return hit
        }
        let copy = Array(input.utf8)
        return copy.withUnsafeBufferPointer { scanBuffer($0) }
    }

    private static func scanBuffer(_ buf: UnsafeBufferPointer<UInt8>) -> Bool {
        let count = buf.count
        guard count >= 3 else { return false }

        for i in 0..<count {
            let b = buf[i]
            let lower = (b >= 0x41 && b <= 0x5A) ? (b | 0x20) : b
            switch lower {
            case 0x2D: // '-'
                if matchesASCII(buf, at: i, pattern: kwBegin) { return true }
            case 0x3A: // ':'
                if matchesASCII(buf, at: i, pattern: kwScheme) { return true }
            case 0x61: // 'a'
                if matchesASCII(buf, at: i, pattern: kwAkia)
                    || matchesASCII(buf, at: i, pattern: kwApiKey)
                    || matchesASCII(buf, at: i, pattern: kwApikey)
                    || matchesASCII(buf, at: i, pattern: kwAuthorization) {
                    return true
                }
            case 0x62: // 'b'
                if matchesASCII(buf, at: i, pattern: kwBearer)
                    || matchesASCII(buf, at: i, pattern: kwBasic) {
                    return true
                }
            case 0x63: // 'c'
                if matchesASCII(buf, at: i, pattern: kwCookie)
                    || matchesASCII(buf, at: i, pattern: kwCodeVerifier) {
                    return true
                }
            case 0x65: // 'e'
                if matchesASCII(buf, at: i, pattern: kwEyj)
                    || matchesASCII(buf, at: i, pattern: kwEncV1) {
                    return true
                }
            case 0x66: // 'f'
                if matchesASCII(buf, at: i, pattern: kwFdbUnderscore)
                    || matchesASCII(buf, at: i, pattern: kwFdbaseSession) {
                    return true
                }
            case 0x67: // 'g'
                if matchesASCII(buf, at: i, pattern: kwGhp)
                    || matchesASCII(buf, at: i, pattern: kwGho)
                    || matchesASCII(buf, at: i, pattern: kwGithubPat) {
                    return true
                }
            case 0x70: // 'p'
                if matchesASCII(buf, at: i, pattern: kwPassword)
                    || matchesASCII(buf, at: i, pattern: kwPasswd)
                    || matchesASCII(buf, at: i, pattern: kwPrivateKey)
                    || matchesASCII(buf, at: i, pattern: kwPairCode) {
                    return true
                }
            case 0x73: // 's'
                if matchesASCII(buf, at: i, pattern: kwSkDash)
                    || matchesASCII(buf, at: i, pattern: kwSecret) {
                    return true
                }
            case 0x74: // 't'
                if matchesASCII(buf, at: i, pattern: kwToken) { return true }
            case 0x2F: // '/'
                if matchesASCII(buf, at: i, pattern: kwSlashUsers)
                    || matchesASCII(buf, at: i, pattern: kwSlashHome)
                    || matchesASCII(buf, at: i, pattern: kwSlashVarMobile) {
                    return true
                }
            case 0x5C: // '\\'
                if matchesASCII(buf, at: i, pattern: kwBackslashUsers) { return true }
            default:
                break
            }
        }
        return false
    }

    @inline(__always)
    private static func matchesASCII(
        _ buf: UnsafeBufferPointer<UInt8>,
        at index: Int,
        pattern: [UInt8]
    ) -> Bool {
        let len = pattern.count
        guard index + len <= buf.count else { return false }
        for offset in 1..<len {
            let b = buf[index + offset]
            let lower = (b >= 0x41 && b <= 0x5A) ? (b | 0x20) : b
            if lower != pattern[offset] {
                return false
            }
        }
        return true
    }
}
