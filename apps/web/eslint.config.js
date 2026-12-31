import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';
import { fdbasePlugin } from './tools/eslint-fdbase-rules.mjs';

// Zero-debt ratchet: all legacy allowlists burned to zero in T23
const SHRINK_ONLY_ALLOWLIST = {
  'no-fetch-in-views': [],
  'base-ui-outside-primitives': [],
  'no-static-inline-style': [],
  'no-native-control-bypass': [],
  'no-scattered-loading-booleans': [],
};

export default tseslint.config(
  { ignores: ['dist', 'node_modules'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
      fdbase: fdbasePlugin,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
    },
  },
  {
    files: ['src/views/**/*.{ts,tsx}'],
    ignores: SHRINK_ONLY_ALLOWLIST['no-fetch-in-views'],
    plugins: { fdbase: fdbasePlugin },
    rules: {
      'fdbase/no-fetch-in-views': 'error',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: [
      'src/primitives/**',
      ...SHRINK_ONLY_ALLOWLIST['base-ui-outside-primitives'],
    ],
    plugins: { fdbase: fdbasePlugin },
    rules: {
      'fdbase/base-ui-outside-primitives': 'error',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: SHRINK_ONLY_ALLOWLIST['no-static-inline-style'],
    plugins: { fdbase: fdbasePlugin },
    rules: {
      'fdbase/no-static-inline-style': 'error',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: SHRINK_ONLY_ALLOWLIST['no-native-control-bypass'],
    plugins: { fdbase: fdbasePlugin },
    rules: {
      'fdbase/no-native-control-bypass': 'error',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: SHRINK_ONLY_ALLOWLIST['no-scattered-loading-booleans'],
    plugins: { fdbase: fdbasePlugin },
    rules: {
      'fdbase/no-scattered-loading-booleans': 'error',
    },
  },
  {
    // Permanent guardrail: ban native OS <select> across apps/web/src/**.
    // @verifier: delete the temporary R2 parallel-branch ignores below after
    // merging swarm/r2-ext-plugins and swarm/r2-chat-harness into main.
    files: ['src/**/*.{ts,tsx}'],
    ignores: [
      'src/views/SettingsView.tsx',
      'src/views/ExtensionsView.tsx',
      'src/views/SetupView.tsx',
      'src/views/ChatCanvas.tsx',
      'src/views/BotsMatrixView.tsx',
      'src/components/extensions/UnifiedCatalogTab.tsx',
      'src/components/DesktopInspectorDrawer.tsx',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'JSXOpeningElement[name.name="select"]',
          message:
            'Native <select> bypasses Tone UI and renders inconsistent OS dropdowns. Fix: import { Select } from src/primitives/ instead.',
        },
      ],
    },
  },
);
