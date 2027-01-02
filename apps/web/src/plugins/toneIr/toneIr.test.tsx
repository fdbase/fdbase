import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import goldenContractJson from '../../../../../docs/contracts/tone-ir-v2.json';
import { DeclarativeCardRenderer } from '../DeclarativeCardRenderer';
import { ToneIRRenderer } from './ToneIRRenderer';
import type { ToneIRDocument } from './types';
import { validateToneIRDocument } from './validator';

interface GoldenContractFile {
  meta: { schemaVersion: string };
  standard_tone_block_types: string[];
  inquiry_block_types: string[];
  golden_documents: Array<{ name: string; expectedValid: boolean; doc: ToneIRDocument }>;
  negative_validation_cases: Array<{
    name: string;
    expectedValid: boolean;
    expectedErrorCode: string;
    doc: unknown;
  }>;
}

function loadToneIRV2Golden(): GoldenContractFile {
  return goldenContractJson as unknown as GoldenContractFile;
}

describe('Web ToneIR v2 Validator & InquiryBlocks Renderer (ADR-0013 P2a)', () => {
  it('validates all positive and negative fixtures from docs/contracts/tone-ir-v2.json', () => {
    const golden = loadToneIRV2Golden();
    expect(golden.meta.schemaVersion).toBe('tone.blocks/v2');
    expect(golden.standard_tone_block_types).toHaveLength(18);
    expect(golden.inquiry_block_types).toEqual([
      'ThinkingStreamBlock',
      'QuestionCardBlock',
      'VisualContextBlock',
      'BranchNavigatorBlock',
    ]);

    for (const entry of golden.golden_documents) {
      const res = validateToneIRDocument(entry.doc);
      expect(res.valid, `Golden doc ${entry.name}: ${JSON.stringify(res.issues)}`).toBe(true);
    }

    for (const neg of golden.negative_validation_cases) {
      const res = validateToneIRDocument(neg.doc);
      expect(res.valid, `Negative case ${neg.name} should fail`).toBe(false);
      expect(res.issues.some((i) => i.code === neg.expectedErrorCode)).toBe(true);
    }
  });

  it('renders all 4 InquiryBlocks, recommended/tradeoff options, and HITL ApprovalActionCard', () => {
    const golden = loadToneIRV2Golden();
    const inquiryDoc = golden.golden_documents[0].doc;
    const html = renderToStaticMarkup(<ToneIRRenderer document={inquiryDoc} />);

    expect(html).toContain('data-schema-version="tone.blocks/v2"');
    expect(html).toContain('data-tone-block="BranchNavigatorBlock"');
    expect(html).toContain('data-tone-block="ThinkingStreamBlock"');
    expect(html).toContain('data-tone-block="VisualContextBlock"');
    expect(html).toContain('data-tone-block="QuestionCardBlock"');
    expect(html).toContain('推荐');
    expect(html).toContain('权衡：');
    expect(html).toContain('支持附带上下文附件');

    const scaleRankDoc = golden.golden_documents[1].doc;
    const scaleRankHtml = renderToStaticMarkup(<ToneIRRenderer document={scaleRankDoc} />);
    expect(scaleRankHtml).toContain('tir-scale');
    expect(scaleRankHtml).toContain('tir-rank-list');

    const hitlDoc = golden.golden_documents[2].doc;
    const hitlHtml = renderToStaticMarkup(<ToneIRRenderer document={hitlDoc} />);
    expect(hitlHtml).toContain('data-tone-block="DiffReviewBlock"');
    expect(hitlHtml).toContain('data-tone-block="ApprovalActionCard"');
    expect(hitlHtml).toContain('批准写回');
  });

  it('upgrades DeclarativeCardRenderer seamlessly when toneIrDocument is provided and fails closed on XSS', () => {
    const golden = loadToneIRV2Golden();
    const upgradedHtml = renderToStaticMarkup(
      <DeclarativeCardRenderer
        spec={{
          id: 'card-grill',
          pluginId: 'fdbase.grill',
          slot: 'chat_artifact',
          title: 'Grill Inquiry',
        }}
        toneIrDocument={golden.golden_documents[0].doc}
      />,
    );
    expect(upgradedHtml).toContain('dcard-toneir-host');
    expect(upgradedHtml).toContain('QuestionCardBlock');

    const blockedHtml = renderToStaticMarkup(
      <ToneIRRenderer document={golden.negative_validation_cases[1].doc as ToneIRDocument} />,
    );
    expect(blockedHtml).toContain('ToneIR 视图未通过安全校验');
    expect(blockedHtml).not.toContain('<script>');
  });
});
