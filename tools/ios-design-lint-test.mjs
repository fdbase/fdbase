import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { lintSwiftSource, runIosDesignLint } from './ios-design-lint.mjs';

test('ios-design-lint blocks .fixedSize() on Text(..., style: .timer) both inline and chained', () => {
  const inlineBad = `
import SwiftUI
struct WidgetView: View {
  let start: Date
  var body: some View {
    Text(start, style: .timer).fixedSize()
  }
}
`;
  const hit1 = lintSwiftSource('apps/ios/Extensions/Widgets/Bad.swift', inlineBad);
  assert.ok(hit1.findings.some((f) => f.rule === 'ios-timer-fixed-size'));

  const chainedBad = `
import SwiftUI
struct WidgetView: View {
  let start: Date
  var body: some View {
    Text(start, style: .timer)
      .monospacedDigit()
      .fixedSize(horizontal: true, vertical: false)
  }
}
`;
  const hit2 = lintSwiftSource('apps/ios/Extensions/Widgets/BadChain.swift', chainedBad);
  assert.ok(hit2.findings.some((f) => f.rule === 'ios-timer-fixed-size'));

  const safeTimer = `
import SwiftUI
struct WidgetView: View {
  let start: Date
  var body: some View {
    Text(start, style: .timer)
      .monospacedDigit()
      .frame(width: 48, alignment: .trailing)
  }
}
`;
  const ok = lintSwiftSource('apps/ios/Extensions/Widgets/Good.swift', safeTimer);
  assert.equal(ok.findings.length, 0);
});

test('ios-design-lint --fix maps magic spacing/radius literals to ToneSpace/ToneRadius and adds import ToneUI', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdbase-ios-lint-'));
  try {
    const filePath = path.join(dir, 'CardView.swift');
    fs.writeFileSync(
      filePath,
      [
        'import SwiftUI',
        'struct CardView: View {',
        '  var body: some View {',
        '    VStack(spacing: 12) {',
        '      Text("Hello")',
        '    }',
        '    .padding(16)',
        '    .clipShape(.rect(cornerRadius: 10))',
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const before = runIosDesignLint({ rootDir: dir, targets: ['CardView.swift'], fix: false });
    assert.equal(before.findings.length, 3);
    assert.ok(before.findings.every((f) => f.rule === 'ios-token-literal'));

    const fixed = runIosDesignLint({ rootDir: dir, targets: ['CardView.swift'], fix: true });
    assert.deepEqual(fixed.fixedFiles, ['CardView.swift']);

    const rewritten = fs.readFileSync(filePath, 'utf8');
    assert.match(rewritten, /import ToneUI/);
    assert.match(rewritten, /spacing: ToneSpace\.md/);
    assert.match(rewritten, /\.padding\(ToneSpace\.lg\)/);
    assert.match(rewritten, /cornerRadius: ToneRadius\.md/);

    const after = runIosDesignLint({ rootDir: dir, targets: ['CardView.swift'], fix: false });
    assert.equal(after.findings.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
