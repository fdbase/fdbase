import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { fdbasePlugin } from './eslint-fdbase-rules.mjs';

const linter = new Linter({ configType: 'flat' });

function runRule(ruleName, code, filename = 'src/views/SampleView.tsx') {
  return linter.verify(
    code,
    [
      {
        files: ['**/*.{ts,tsx}'],
        languageOptions: {
          ecmaVersion: 2022,
          sourceType: 'module',
          parser: tseslint.parser,
          parserOptions: {
            ecmaFeatures: { jsx: true },
          },
        },
        plugins: {
          fdbase: fdbasePlugin,
        },
        rules: {
          [`fdbase/${ruleName}`]: 'error',
        },
      },
    ],
    { filename },
  );
}

describe('fdbase/no-fetch-in-views', () => {
  it('allows calling API helpers and hooks in views', () => {
    const code = `
      import { listTables } from '../api/endpoints';
      export function TablesView() {
        const load = () => listTables();
        return <button onClick={load}>Load</button>;
      }
    `;
    assert.deepEqual(runRule('no-fetch-in-views', code), []);
  });

  it('blocks direct fetch(), window.fetch(), and new EventSource() with fix hint', () => {
    const code = `
      export function BadView() {
        fetch('/api/items');
        window.fetch('/api/other');
        const es = new EventSource('/api/stream');
        return <div>{String(Boolean(es))}</div>;
      }
    `;
    const messages = runRule('no-fetch-in-views', code);
    assert.equal(messages.length, 3);
    for (const msg of messages) {
      assert.equal(msg.ruleId, 'fdbase/no-fetch-in-views');
      assert.match(msg.message, /web\/src\/api\//);
      assert.match(msg.message, /web\/src\/hooks\//);
    }
  });
});

describe('fdbase/base-ui-outside-primitives', () => {
  it('allows importing wrapped primitives from web/src/primitives', () => {
    const code = `
      import { Dialog } from '../primitives/BasePrimitives';
      export function Sample() {
        return <Dialog />;
      }
    `;
    assert.deepEqual(runRule('base-ui-outside-primitives', code), []);
  });

  it('blocks direct @base-ui/react and subpath imports with fix hint', () => {
    const code = `
      import { Dialog } from '@base-ui/react';
      import { Popover } from '@base-ui/react/popover';
      export const x = [Dialog, Popover];
    `;
    const messages = runRule('base-ui-outside-primitives', code);
    assert.equal(messages.length, 2);
    for (const msg of messages) {
      assert.equal(msg.ruleId, 'fdbase/base-ui-outside-primitives');
      assert.match(msg.message, /web\/src\/primitives\//);
    }
  });
});

describe('fdbase/no-static-inline-style', () => {
  it('allows dynamic expressions, spreads, and CSS custom properties', () => {
    const code = `
      export function Dynamic({ pct, extra }: { pct: number; extra: Record<string, string> }) {
        return (
          <>
            <div style={{ width: \`\${pct}%\`, display: 'block' }} />
            <div style={{ '--card-gap': '12px', padding: 8 } as React.CSSProperties} />
            <div style={{ ...extra, marginTop: 4 }} />
          </>
        );
      }
    `;
    assert.deepEqual(runRule('no-static-inline-style', code), []);
  });

  it('blocks style={{ ... }} when all properties are static literals with fix hint', () => {
    const code = `
      export function Static() {
        return <div style={{ marginTop: 12, padding: '8px', opacity: -1 }} />;
      }
    `;
    const messages = runRule('no-static-inline-style', code);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].ruleId, 'fdbase/no-static-inline-style');
    assert.match(messages[0].message, /theme\.css/);
    assert.match(messages[0].message, /CSS class/);
  });
});

describe('fdbase/no-native-control-bypass', () => {
  it('allows custom Dialog components and normal UI elements', () => {
    const code = `
      export function SafeUi() {
        return <Dialog><button type="button">OK</button></Dialog>;
      }
    `;
    assert.deepEqual(runRule('no-native-control-bypass', code), []);
  });

  it('blocks alert/confirm/prompt and bare <dialog> with fix hint', () => {
    const code = `
      export function UnsafeUi() {
        window.alert('hi');
        window.confirm('sure?');
        prompt('name?');
        return <dialog open>raw</dialog>;
      }
    `;
    const messages = runRule('no-native-control-bypass', code);
    assert.equal(messages.length, 4);
    for (const msg of messages) {
      assert.equal(msg.ruleId, 'fdbase/no-native-control-bypass');
      assert.match(msg.message, /web\/src\/primitives\//);
    }
  });
});

describe('fdbase/no-scattered-loading-booleans', () => {
  it('allows up to 2 loading booleans or a discriminated union phase state', () => {
    const code = `
      import { useState } from 'react';
      export function CleanHook() {
        const [isOpen, setIsOpen] = useState(false);
        const [isSaving, setIsSaving] = useState(false);
        const [phase, setPhase] = useState<'idle' | 'loading' | 'error'>('idle');
        return { isOpen, setIsOpen, isSaving, setIsSaving, phase, setPhase };
      }
    `;
    assert.deepEqual(runRule('no-scattered-loading-booleans', code), []);
  });

  it('blocks 3 or more scattered loading/boolean useState flags with fix hint', () => {
    const code = `
      import { useState } from 'react';
      export function MessyView() {
        const [loading, setLoading] = useState(false);
        const [isSaving, setIsSaving] = useState(false);
        const [modalOpen, setModalOpen] = useState(false);
        return <div>{String(loading || isSaving || modalOpen)}</div>;
      }
    `;
    const messages = runRule('no-scattered-loading-booleans', code);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].ruleId, 'fdbase/no-scattered-loading-booleans');
    assert.match(msgOrEmpty(messages[0]), /Phase/);
    assert.match(msgOrEmpty(messages[0]), /discriminated union/);
  });
});

function msgOrEmpty(m) {
  return m?.message ?? '';
}
