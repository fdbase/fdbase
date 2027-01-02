import FDBCore
import Foundation
import Testing
import ToneIR

@Suite("ToneIR v2 Golden Contract & InquiryBlocks (ADR-0013 P2a)")
struct ToneIRV2InquiryTests {
    private static func locateV2ContractFile() -> URL {
        let thisFile = URL(fileURLWithPath: #filePath)
        // apps/ios/Tests/ToneIRTests/ToneIRV2InquiryTests.swift -> repo root
        let monorepoRoot = thisFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        return monorepoRoot
            .appendingPathComponent("docs")
            .appendingPathComponent("contracts")
            .appendingPathComponent("tone-ir-v2.json")
    }

    @Test("Validates all positive and negative fixtures in docs/contracts/tone-ir-v2.json")
    func validatesToneIRV2GoldenContract() throws {
        let url = Self.locateV2ContractFile()
        let data = try Data(contentsOf: url)
        let rootVal = try JSONDecoder().decode(AnyJSONValue.self, from: data)
        let root = try #require(rootVal.objectValue)

        let validator = DefaultToneIRValidator.shared
        let positiveDocs = try #require(root["golden_documents"]?.arrayValue)
        #expect(positiveDocs.count == 4)

        var observedInquiryBlocks: Set<ToneIRBlockType> = []
        var sawEmitEvent = false
        var sawHitlApproval = false

        func walk(_ block: ToneIRBlock) {
            if let kind = block.blockType, ToneIRBlockType.inquiryCases.contains(kind) {
                observedInquiryBlocks.insert(kind)
            }
            if block.action?.emitEvent != nil { sawEmitEvent = true }
            if block.action?.requiresApproval == true && block.action?.approvalID != nil {
                sawHitlApproval = true
            }
            for child in block.children { walk(child) }
        }

        for entry in positiveDocs {
            let obj = try #require(entry.objectValue)
            let name = try #require(obj["name"]?.stringValue)
            let docVal = try #require(obj["doc"])
            #expect(validator.validateJSONValue(docVal).isValid, "Expected '\(name)' valid")
            let encoded = try JSONEncoder().encode(docVal)
            let parsed = validator.parseAndValidate(encoded)
            guard case let .valid(doc, _, _) = parsed else {
                Issue.record("Failed parsing '\(name)': \(parsed)")
                continue
            }
            #expect(doc.schemaVersion == "tone.blocks/v2")
            for top in doc.topLevelBlocks { walk(top) }
        }

        #expect(observedInquiryBlocks == Set(ToneIRBlockType.inquiryCases))
        #expect(sawEmitEvent)
        #expect(sawHitlApproval)

        let negativeCases = try #require(root["negative_validation_cases"]?.arrayValue)
        #expect(negativeCases.count == 4)
        for entry in negativeCases {
            let obj = try #require(entry.objectValue)
            let name = try #require(obj["name"]?.stringValue)
            let expectedCode = try #require(obj["expectedErrorCode"]?.stringValue)
            let docVal = try #require(obj["doc"])
            let res = validator.validateJSONValue(docVal)
            guard case let .invalid(issues) = res else {
                Issue.record("Expected negative case '\(name)' to fail")
                continue
            }
            #expect(issues.contains { $0.code == expectedCode }, "Case '\(name)' expected code '\(expectedCode)', got \(issues)")
        }
    }

    @Test("ToneQuestionSubmissionBuilder builds structured payloads and validator rejects invalid input_mode")
    func questionSubmissionAndValidation() throws {
        let block = ToneIRBlock(
            id: "q1",
            type: "QuestionCardBlock",
            title: "Pricing",
            action: ToneIRAction(
                actionURI: "action://grill/submit_answer",
                emitEvent: "grill.answer.submit",
                requiresApproval: false
            ),
            props: [
                "question_id": .string("q_pricing"),
                "turn_id": .string("turn_1"),
                "input_mode": .string("single_select"),
                "options": .array([
                    .object([
                        "id": .string("opt_a"),
                        "label": .string("Annual Tiered"),
                        "recommended": .bool(true),
                        "tradeoff": .string("Higher commitment"),
                    ]),
                ]),
            ]
        )

        let options = ToneInquiryOption.parseList(from: block)
        #expect(options.count == 1)
        #expect(options[0].recommended == true)
        #expect(options[0].tradeoff == "Higher commitment")

        let payload = ToneQuestionSubmissionBuilder.buildPayload(
            block: block,
            inputMode: "single_select",
            selectedIDs: ["opt_a"],
            scaleValue: nil,
            rankedIDs: [],
            freeformText: "Prefer 90-day pilot"
        )
        #expect(payload["question_id"] == "q_pricing")
        #expect(payload["selected_id"] == "opt_a")
        #expect(payload["freeform"] == "Prefer 90-day pilot")

        let invalidModeDoc = ToneIRDocument(
            schemaVersion: "tone.blocks/v2",
            blocks: [
                ToneIRBlock(
                    id: "q_bad",
                    type: "QuestionCardBlock",
                    props: ["input_mode": .string("arbitrary_eval")]
                ),
            ]
        )
        if case let .invalid(issues) = DefaultToneIRValidator.shared.validate(invalidModeDoc) {
            #expect(issues.contains { $0.code == "invalid_input_mode" })
        } else {
            Issue.record("Expected invalid_input_mode rejection")
        }
    }
}
