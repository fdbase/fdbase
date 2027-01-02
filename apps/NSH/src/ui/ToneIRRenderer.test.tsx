/**
 * Unit tests for NSH ToneIR v2 Validator, InquiryBlocks integration in ExtensionSlotHost,
 * and emit/HITL dispatch parity against `docs/contracts/tone-ir-v2.json`.
 */
import { describe, expect, test } from "nsh/test";
import goldenContract from "../../../../docs/contracts/tone-ir-v2.json";
import {
  type ExtensionActionEmitEvent,
  type ExtensionApprovalRequest,
  handleExtensionSlotAction,
  lastExtensionActionEmit,
  pendingExtensionApproval,
  registerExtensionApprovalHandler,
  resolvePendingExtensionApproval,
  subscribeExtensionActionEmit,
} from "../lib/store";
import {
  sanitizeExtensionContributions,
  validateDeclarativeUiNode,
} from "./ExtensionSlotHost";
import {
  type NshToneIRDocument,
  validateNshToneIRDocument,
} from "./ToneIRRenderer";

describe("NSH ToneIR v2 contract validation & ExtensionSlotHost tone_ir integration", () => {
  test("validates all positive and negative fixtures from docs/contracts/tone-ir-v2.json", () => {
    expect(goldenContract.meta.schemaVersion).toBe("tone.blocks/v2");
    expect(goldenContract.golden_documents.length).toBe(4);
    for (const entry of goldenContract.golden_documents) {
      const res = validateNshToneIRDocument(entry.doc);
      expect(res.valid).toBe(true);
    }

    expect(goldenContract.negative_validation_cases.length).toBe(4);
    for (const neg of goldenContract.negative_validation_cases) {
      const res = validateNshToneIRDocument(neg.doc);
      expect(res.valid).toBe(false);
      expect(res.errorCode).toBe(neg.expectedErrorCode);
    }
  });

  test("accepts valid tone_ir nodes in ExtensionSlotHost and rejects XSS/invalid documents fail-closed", () => {
    const validDoc = goldenContract.golden_documents[0].doc as unknown as NshToneIRDocument;
    const validNode = validateDeclarativeUiNode({
      type: "tone_ir",
      document: validDoc,
    });
    expect(validNode?.type).toBe("tone_ir");

    const invalidNode = validateDeclarativeUiNode({
      type: "tone_ir",
      document: goldenContract.negative_validation_cases[1].doc,
    });
    expect(invalidNode).toBeNull();

    const sanitized = sanitizeExtensionContributions("chat_artifact", [
      {
        pluginId: "fdbase.grill",
        pluginName: "Grill",
        slot: "chat_artifact",
        node: { type: "tone_ir", document: validDoc },
      },
      {
        pluginId: "ext.bad",
        pluginName: "Bad",
        slot: "chat_artifact",
        node: {
          type: "tone_ir",
          document: goldenContract.negative_validation_cases[0].doc as unknown as NshToneIRDocument,
        },
      },
    ]);
    expect(sanitized.length).toBe(1);
    expect(sanitized[0].pluginId).toBe("fdbase.grill");
  });

  test("routes ToneIR v2 inquiry emit and HITL writeback actions through handleExtensionSlotAction", () => {
    const emitted: ExtensionActionEmitEvent[] = [];
    const approvals: ExtensionApprovalRequest[] = [];
    const unsubEmit = subscribeExtensionActionEmit((ev) => emitted.push(ev));
    const unsubApproval = registerExtensionApprovalHandler((req) => approvals.push(req));

    try {
      handleExtensionSlotAction({
        pluginId: "fdbase.grill",
        slot: "chat_artifact",
        action: {
          id: "q_pricing_model",
          label: "提交并继续追问",
          actionType: "emit",
          command: "grill.answer.submit",
          payload: {
            turn_id: "turn_03a",
            selected_id: "opt_tiered_annual",
            freeform: "支持 90 天试点",
          },
          requiresApproval: false,
        },
      });
      expect(emitted.length).toBe(1);
      expect(emitted[0].command).toBe("grill.answer.submit");
      expect(emitted[0].payload?.selected_id).toBe("opt_tiered_annual");

      handleExtensionSlotAction({
        pluginId: "fdbase.grill",
        slot: "inspector",
        action: {
          id: "appr_grill_20270102_01",
          label: "批准写回",
          actionType: "emit",
          command: "grill.writeback.decide",
          payload: { approval_id: "appr_grill_20270102_01", decision: "approve" },
          requiresApproval: true,
        },
      });
      expect(approvals.length).toBe(1);
      expect(emitted.length).toBe(1);
      expect(resolvePendingExtensionApproval(true)).toBe(true);
      expect(emitted.length).toBe(2);
      expect(emitted[1].approved).toBe(true);
    } finally {
      unsubEmit();
      unsubApproval();
      lastExtensionActionEmit.set(null);
      pendingExtensionApproval.set(null);
    }
  });
});
