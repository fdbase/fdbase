import Foundation

public enum WhenValue: Sendable, Equatable, Hashable {
    case bool(Bool), string(String), null
    public var isTruthy: Bool { switch self { case let .bool(b): b; case let .string(s): !s.isEmpty; case .null: false } }
}
public enum WhenErrorCode: String, Sendable, Equatable {
    case emptyExpression = "empty_expression", exprLengthExceeded = "expr_length_exceeded", tokenLimitExceeded = "token_limit_exceeded", depthLimitExceeded = "depth_limit_exceeded"
    case arrayLimitExceeded = "array_limit_exceeded", unterminatedString = "unterminated_string", invalidToken = "invalid_token", syntaxError = "syntax_error"
}
public struct WhenClauseError: Error, Sendable, Equatable {
    public let code: WhenErrorCode; public let message: String
    public init(_ code: WhenErrorCode, _ message: String) { self.code = code; self.message = message }
}
public enum WhenEvaluator: Sendable {
    public static let maxExprLength = 1024, maxTokens = 128, maxDepth = 16, maxArrayItems = 32
    public static func parse(_ expr: String) throws(WhenClauseError) -> CompiledWhenExpr {
        let tokens = try tokenize(expr); if tokens.isEmpty { throw WhenClauseError(.emptyExpression, "empty") }
        var p = Parser(tokens: tokens); return CompiledWhenExpr(root: try p.parseRoot())
    }
    public static func evaluate(_ expr: String, context: [String: WhenValue]) throws(WhenClauseError) -> Bool { try parse(expr).evaluate(context: context) }
    public static func evaluateOptional(_ expr: String?, context: [String: WhenValue]) throws(WhenClauseError) -> Bool { guard let expr else { return true }; return try evaluate(expr, context: context) }
}
public struct CompiledWhenExpr: Sendable, Equatable {
    fileprivate let root: WhenExprNode
    public func evaluate(context: [String: WhenValue]) -> Bool { evalNode(root, context).isTruthy }
}
private enum Tok: Equatable { case op(String), lit(WhenValue), id(String) }
private indirect enum WhenExprNode: Sendable, Equatable { case bin(String, WhenExprNode, WhenExprNode), not(WhenExprNode), inArr(WhenExprNode, [WhenValue]), lit(WhenValue), key(String) }
private func tokenize(_ input: String) throws(WhenClauseError) -> [Tok] {
    let sc = Array(input.unicodeScalars); if sc.count > WhenEvaluator.maxExprLength { throw WhenClauseError(.exprLengthExceeded, "len") }
    var tokens: [Tok] = []; var i = 0
    func push(_ t: Tok) throws(WhenClauseError) { tokens.append(t); if tokens.count > WhenEvaluator.maxTokens { throw WhenClauseError(.tokenLimitExceeded, "tokens") } }
    while i < sc.count {
        let ch = sc[i]; if CharacterSet.whitespacesAndNewlines.contains(ch) { i += 1; continue }
        let two = (i + 1 < sc.count) ? String(String.UnicodeScalarView([ch, sc[i + 1]])) : ""
        if two == "&&" || two == "||" || two == "==" || two == "!=" { try push(.op(two)); i += 2; continue }
        if "!()[],".contains(Character(ch)) { try push(.op(String(ch))); i += 1; continue }
        if ch == "'" || ch == "\"" {
            let q = ch; i += 1; var out = ""; var closed = false
            while i < sc.count {
                let c = sc[i]
                if c == "\\" { guard i + 1 < sc.count else { throw WhenClauseError(.unterminatedString, "esc") }; let e = sc[i + 1]; guard e == "\\" || e == "'" || e == "\"" else { throw WhenClauseError(.invalidToken, "esc") }; out.unicodeScalars.append(e); i += 2 }
                else if c == q { i += 1; closed = true; break } else if c == "\0" { throw WhenClauseError(.invalidToken, "nul") } else { out.unicodeScalars.append(c); i += 1 }
            }
            if !closed { throw WhenClauseError(.unterminatedString, "eof") }; try push(.lit(.string(out))); continue
        }
        guard (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch == "_" else { throw WhenClauseError(.invalidToken, "char") }
        let s = i; i += 1; while i < sc.count && ((sc[i] >= "a" && sc[i] <= "z") || (sc[i] >= "A" && sc[i] <= "Z") || (sc[i] >= "0" && sc[i] <= "9") || sc[i] == "_" || sc[i] == "-" || sc[i] == ".") { i += 1 }
        let w = String(String.UnicodeScalarView(sc[s..<i])); if w.hasSuffix(".") || w.contains("..") { throw WhenClauseError(.invalidToken, "key") }
        try push(w == "true" ? .lit(.bool(true)) : w == "false" ? .lit(.bool(false)) : w == "in" ? .op("in") : .id(w))
    }
    return tokens
}
private struct Parser {
    let tokens: [Tok]; var pos = 0; var depth = 0
    mutating func parseRoot() throws(WhenClauseError) -> WhenExprNode { let r = try or(); if pos < tokens.count { throw WhenClauseError(.syntaxError, "trailing") }; return r }
    private mutating func eat(_ op: String) -> Bool { if pos < tokens.count, tokens[pos] == .op(op) { pos += 1; return true }; return false }
    private mutating func enter() throws(WhenClauseError) { depth += 1; if depth > WhenEvaluator.maxDepth { throw WhenClauseError(.depthLimitExceeded, "depth") } }
    private mutating func or() throws(WhenClauseError) -> WhenExprNode { var l = try and(); while eat("||") { l = .bin("||", l, try and()) }; return l }
    private mutating func and() throws(WhenClauseError) -> WhenExprNode { var l = try unary(); while eat("&&") { l = .bin("&&", l, try unary()) }; return l }
    private mutating func unary() throws(WhenClauseError) -> WhenExprNode { if eat("!") { try enter(); let e = try unary(); depth -= 1; return .not(e) }; return try cmp() }
    private mutating func cmp() throws(WhenClauseError) -> WhenExprNode { let l = try prim(); if eat("==") { return .bin("==", l, try prim()) }; if eat("!=") { return .bin("!=", l, try prim()) }; return eat("in") ? .inArr(l, try arr()) : l }
    private mutating func prim() throws(WhenClauseError) -> WhenExprNode {
        if eat("(") { try enter(); let e = try or(); depth -= 1; guard eat(")") else { throw WhenClauseError(.syntaxError, ")") }; return e }
        guard pos < tokens.count else { throw WhenClauseError(.syntaxError, "eof") }; let t = tokens[pos]; pos += 1
        switch t { case let .lit(v): return .lit(v); case let .id(k): return .key(k); default: throw WhenClauseError(.syntaxError, "atom") }
    }
    private mutating func arr() throws(WhenClauseError) -> [WhenValue] {
        guard eat("[") else { throw WhenClauseError(.syntaxError, "[") }; var items: [WhenValue] = []; if eat("]") { return items }
        while true {
            guard pos < tokens.count, case let .lit(v) = tokens[pos] else { throw WhenClauseError(.syntaxError, "lit") }
            pos += 1; items.append(v); if items.count > WhenEvaluator.maxArrayItems { throw WhenClauseError(.arrayLimitExceeded, "arr") }
            if eat(",") { continue }; if eat("]") { return items }; throw WhenClauseError(.syntaxError, "]")
        }
    }
}
private func evalNode(_ n: WhenExprNode, _ ctx: [String: WhenValue]) -> WhenValue {
    switch n {
    case let .bin("||", l, r): .bool(evalNode(l, ctx).isTruthy || evalNode(r, ctx).isTruthy)
    case let .bin("&&", l, r): .bool(evalNode(l, ctx).isTruthy && evalNode(r, ctx).isTruthy)
    case let .bin("==", l, r): .bool(evalNode(l, ctx) == evalNode(r, ctx))
    case let .bin("!=", l, r): .bool(evalNode(l, ctx) != evalNode(r, ctx))
    case let .not(e): .bool(!evalNode(e, ctx).isTruthy)
    case let .inArr(l, items): .bool(items.contains(evalNode(l, ctx)))
    case let .lit(v): v; case let .key(k): ctx[k] ?? .null; default: .bool(false)
    }
}
