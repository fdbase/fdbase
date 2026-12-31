// Enforces theme.css design tokens across all CSS files in web/src/.
import designValues from './tools/design-values-css.mjs';

/** @type {import('stylelint').Config} */
export default {
  plugins: [designValues],
  // Every exception says why after " -- ", and one that no longer silences anything fails.
  reportDescriptionlessDisables: true,
  reportNeedlessDisables: true,
  reportInvalidScopeDisables: true,
  reportUnscopedDisables: true,
  rules: {
    'codync/design-values': true,
  },
};
