import FDBCore
import Foundation
import Testing
import ToneIR

@Suite("WhenEvaluator Golden Contract Parity")
struct WhenEvaluatorTests {
    @Test("All positive and negative golden vectors match Rust and TypeScript")
    func matchesGoldenContractVectors() throws {
        var dir = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { dir = dir.deletingLastPathComponent() }
        let url = dir.appendingPathComponent("docs/contracts/when-clause-golden.json")
        guard case let .object(root) = try JSONDecoder().decode(AnyJSONValue.self, from: Data(contentsOf: url)) else { throw NSError(domain: "WhenEvaluatorTests", code: 1) }
        let lim = try #require(root["limits"]?.objectValue)
        #expect(Int(try #require(lim["max_expr_length"]?.intValue)) == WhenEvaluator.maxExprLength)
        #expect(Int(try #require(lim["max_tokens"]?.intValue)) == WhenEvaluator.maxTokens)
        #expect(Int(try #require(lim["max_depth"]?.intValue)) == WhenEvaluator.maxDepth)
        #expect(Int(try #require(lim["max_array_items"]?.intValue)) == WhenEvaluator.maxArrayItems)
        for entry in try #require(root["positive_cases"]?.arrayValue) {
            let o = try #require(entry.objectValue)
            let name = try #require(o["name"]?.stringValue), expr = try #require(o["expr"]?.stringValue)
            let ctx = try #require(o["context"]?.objectValue).mapValues { v -> WhenValue in switch v { case let .bool(b): .bool(b); case let .string(s): .string(s); default: .null } }
            #expect(try WhenEvaluator.evaluate(expr, context: ctx) == (try #require(o["expected"]?.boolValue as Bool?)), "Positive '\(name)'")
        }
        for entry in try #require(root["negative_cases"]?.arrayValue) {
            let o = try #require(entry.objectValue)
            let name = try #require(o["name"]?.stringValue), expr = try #require(o["expr"]?.stringValue), code = try #require(o["expected_error_code"]?.stringValue)
            do { _ = try WhenEvaluator.parse(expr); Issue.record("Negative '\(name)' parsed") } catch { #expect(error.code.rawValue == code, "Negative '\(name)'") }
        }
        do { _ = try WhenEvaluator.parse(String(repeating: "a", count: WhenEvaluator.maxExprLength + 1)); Issue.record("Expected length error") } catch { #expect(error.code == .exprLengthExceeded) }
        #expect(try WhenEvaluator.evaluateOptional(nil, context: [:]) == true)
    }
}
