import FDBCore
import Foundation

extension DefaultToneIRValidator {
    public static let emitEventPattern = #"^[a-z][a-z0-9._-]{1,95}$"#
    public static let allowedQuestionInputModes: Set<String> = ["single_select", "multi_select", "scale", "rank", "short_text"]
    public static let allowedVisualContextKinds: Set<String> = ["table", "code", "quote", "diff"]
    public static let allowedThinkingStatuses: Set<String> = ["streaming", "done"]
    private static let emitEventRegex = try? NSRegularExpression(pattern: emitEventPattern)

    func validateEmitEvent(path: String, value: String, issues: inout [ToneIRValidationIssue]) {
        if Self.containsXSSVector(value) {
            issues.append(ToneIRValidationIssue(path: path, code: "xss_payload", message: "XSS vector in emit_event"))
        }
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        if Self.emitEventRegex?.firstMatch(in: value, range: range) == nil {
            issues.append(ToneIRValidationIssue(path: path, code: "invalid_emit_event", message: "Invalid emit_event '\(value)'"))
        }
    }

    func validateInquiryBlockProps(blockType: ToneIRBlockType?, props: [String: AnyJSONValue], path: String, issues: inout [ToneIRValidationIssue]) {
        switch blockType {
        case .questionCardBlock:
            if let mode = props["input_mode"]?.stringValue, !Self.allowedQuestionInputModes.contains(mode) {
                issues.append(ToneIRValidationIssue(path: "\(path).input_mode", code: "invalid_input_mode", message: "Unsupported input_mode '\(mode)'"))
            }
        case .visualContextBlock:
            if let kind = props["context_kind"]?.stringValue, !Self.allowedVisualContextKinds.contains(kind) {
                issues.append(ToneIRValidationIssue(path: "\(path).context_kind", code: "invalid_context_kind", message: "Unsupported context_kind '\(kind)'"))
            }
        case .thinkingStreamBlock:
            if let status = props["status"]?.stringValue, !Self.allowedThinkingStatuses.contains(status) {
                issues.append(ToneIRValidationIssue(path: "\(path).status", code: "invalid_thinking_status", message: "Unsupported status '\(status)'"))
            }
        case .branchNavigatorBlock:
            if let idx = props["active_branch_index"]?.intValue, idx < 0 {
                issues.append(ToneIRValidationIssue(path: "\(path).active_branch_index", code: "invalid_branch_index", message: "active_branch_index must be >= 0"))
            }
            if let total = props["total_branches"]?.intValue, total < 1 {
                issues.append(ToneIRValidationIssue(path: "\(path).total_branches", code: "invalid_branch_total", message: "total_branches must be >= 1"))
            }
        default: break
        }
    }
}
