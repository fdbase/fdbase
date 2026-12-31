const NATIVE_DIALOG_FNS = new Set(['alert', 'confirm', 'prompt']);
const GLOBAL_RECEIVERS = new Set(['window', 'globalThis']);

const LOADING_BOOLEAN_PREFIX_RE =
  /^(is|has|show|loading|saving|submitting|deleting|creating|editing|busy|pending|fetching)/i;
const LOADING_BOOLEAN_SUFFIX_RE =
  /(Loading|Saving|Busy|Open|Submitting|Pending)$/;

function isGlobalMemberCall(callee, names) {
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'Identifier' &&
    GLOBAL_RECEIVERS.has(callee.object.name) &&
    callee.property.type === 'Identifier' &&
    names.has(callee.property.name)
  );
}

function isBaseUiSpecifier(value) {
  return (
    typeof value === 'string' &&
    (value === '@base-ui/react' || value.startsWith('@base-ui/react/'))
  );
}

function getStaticPropertyKeyName(prop) {
  if (!prop.computed) {
    if (prop.key.type === 'Identifier') return prop.key.name;
    if (prop.key.type === 'Literal') return String(prop.key.value);
    return null;
  }
  if (prop.key.type === 'Literal') return String(prop.key.value);
  if (
    prop.key.type === 'TemplateLiteral' &&
    prop.key.expressions.length === 0 &&
    prop.key.quasis.length === 1
  ) {
    return prop.key.quasis[0].value.cooked ?? prop.key.quasis[0].value.raw;
  }
  return null;
}

function isStaticStyleValue(expr) {
  if (!expr) return false;
  if (expr.type === 'Literal') return true;
  if (
    expr.type === 'UnaryExpression' &&
    (expr.operator === '-' || expr.operator === '+') &&
    expr.argument.type === 'Literal'
  ) {
    return true;
  }
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0) {
    return true;
  }
  return false;
}

function isUseStateBooleanCall(init) {
  if (!init || init.type !== 'CallExpression') return false;
  const callee = init.callee;
  const isUseState =
    (callee.type === 'Identifier' && callee.name === 'useState') ||
    (callee.type === 'MemberExpression' &&
      !callee.computed &&
      callee.object.type === 'Identifier' &&
      callee.object.name === 'React' &&
      callee.property.type === 'Identifier' &&
      callee.property.name === 'useState');
  if (!isUseState) return false;
  if (init.arguments.length === 0) return false;
  const firstArg = init.arguments[0];
  return firstArg.type === 'Literal' && typeof firstArg.value === 'boolean';
}

function isLoadingBooleanName(name) {
  return (
    LOADING_BOOLEAN_PREFIX_RE.test(name) ||
    LOADING_BOOLEAN_SUFFIX_RE.test(name)
  );
}

/** @type {import('eslint').Rule.RuleModule} */
const noFetchInViews = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow direct fetch() or EventSource calls inside view files.',
    },
    schema: [],
  },
  create(context) {
    const message =
      'Views must not perform direct network or SSE I/O. Fix: move fetch()/EventSource calls into web/src/api/ or a dedicated hook in web/src/hooks/ and pass state into the view.';
    return {
      CallExpression(node) {
        if (
          (node.callee.type === 'Identifier' && node.callee.name === 'fetch') ||
          isGlobalMemberCall(node.callee, new Set(['fetch']))
        ) {
          context.report({ node, message });
        }
      },
      NewExpression(node) {
        if (
          (node.callee.type === 'Identifier' &&
            node.callee.name === 'EventSource') ||
          isGlobalMemberCall(node.callee, new Set(['EventSource']))
        ) {
          context.report({ node, message });
        }
      },
    };
  },
};

/** @type {import('eslint').Rule.RuleModule} */
const baseUiOutsidePrimitives = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow importing @base-ui/react outside web/src/primitives/.',
    },
    schema: [],
  },
  create(context) {
    const message =
      'Do not import @base-ui/react directly outside web/src/primitives/. Fix: wrap and re-export the primitive from web/src/primitives/ (e.g. web/src/primitives/BasePrimitives.tsx) and import it from there.';
    return {
      ImportDeclaration(node) {
        if (isBaseUiSpecifier(node.source?.value)) {
          context.report({ node: node.source, message });
        }
      },
      ExportNamedDeclaration(node) {
        if (isBaseUiSpecifier(node.source?.value)) {
          context.report({ node: node.source, message });
        }
      },
      ExportAllDeclaration(node) {
        if (isBaseUiSpecifier(node.source?.value)) {
          context.report({ node: node.source, message });
        }
      },
      ImportExpression(node) {
        if (
          node.source?.type === 'Literal' &&
          isBaseUiSpecifier(node.source.value)
        ) {
          context.report({ node: node.source, message });
        }
      },
    };
  },
};

/** @type {import('eslint').Rule.RuleModule} */
const noStaticInlineStyle = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Disallow JSX style={{ ... }} objects whose properties are all static literals.',
    },
    schema: [],
  },
  create(context) {
    const message =
      'Static inline style={{ ... }} objects belong in a semantic CSS class. Fix: move these declarations into a stylesheet using tokens from web/src/styles/theme.css; reserve inline style={{ ... }} for runtime-computed values or CSS custom properties (--*).';
    return {
      JSXAttribute(node) {
        if (
          node.name?.type !== 'JSXIdentifier' ||
          node.name.name !== 'style' ||
          node.value?.type !== 'JSXExpressionContainer' ||
          node.value.expression?.type !== 'ObjectExpression'
        ) {
          return;
        }
        const props = node.value.expression.properties;
        if (props.length === 0) return;

        for (const prop of props) {
          if (prop.type === 'SpreadElement') return;
          if (prop.type !== 'Property') return;
          const keyName = getStaticPropertyKeyName(prop);
          if (keyName === null) return;
          if (keyName.startsWith('--')) return;
          if (!isStaticStyleValue(prop.value)) return;
        }

        context.report({ node: node.value.expression, message });
      },
    };
  },
};

/** @type {import('eslint').Rule.RuleModule} */
const noNativeControlBypass = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow native browser alert/confirm/prompt dialogs and bare <dialog> elements in UI code.',
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          (node.callee.type === 'Identifier' &&
            NATIVE_DIALOG_FNS.has(node.callee.name)) ||
          isGlobalMemberCall(node.callee, NATIVE_DIALOG_FNS)
        ) {
          const fnName =
            node.callee.type === 'Identifier'
              ? node.callee.name
              : node.callee.property.name;
          context.report({
            node,
            message: `Native blocking browser dialog "${fnName}()" is forbidden in UI code. Fix: use a non-blocking component or confirmation dialog from web/src/primitives/ instead.`,
          });
        }
      },
      JSXOpeningElement(node) {
        if (node.name?.type === 'JSXIdentifier' && node.name.name === 'dialog') {
          context.report({
            node,
            message:
              'Bare native <dialog> bypasses the design system. Fix: use the accessible Dialog primitive from web/src/primitives/ instead.',
          });
        }
      },
    };
  },
};

/** @type {import('eslint').Rule.RuleModule} */
const noScatteredLoadingBooleans = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Disallow declaring 3 or more scattered loading/boolean useState flags in a single component or hook.',
    },
    schema: [],
  },
  create(context) {
    function checkFunctionBody(fnNode) {
      const body = fnNode.body;
      if (!body || body.type !== 'BlockStatement') return;

      const matches = [];
      for (const stmt of body.body) {
        if (stmt.type !== 'VariableDeclaration') continue;
        for (const decl of stmt.declarations) {
          if (decl.id?.type !== 'ArrayPattern') continue;
          const firstElem = decl.id.elements[0];
          if (!firstElem || firstElem.type !== 'Identifier') continue;
          if (!isLoadingBooleanName(firstElem.name)) continue;
          if (!isUseStateBooleanCall(decl.init)) continue;
          matches.push({ name: firstElem.name, node: decl });
        }
      }

      if (matches.length >= 3) {
        const names = matches.map((m) => m.name).join(', ');
        context.report({
          node: matches[2].node,
          message: `Found ${matches.length} scattered boolean/loading useState flags (${names}) in one function. Fix: consolidate them into a single discriminated union state enum (e.g. type Phase = 'idle' | 'loading' | 'saving' | 'error').`,
        });
      }
    }

    return {
      FunctionDeclaration: checkFunctionBody,
      FunctionExpression: checkFunctionBody,
      ArrowFunctionExpression: checkFunctionBody,
    };
  },
};

export const fdbasePlugin = {
  rules: {
    'no-fetch-in-views': noFetchInViews,
    'base-ui-outside-primitives': baseUiOutsidePrimitives,
    'no-static-inline-style': noStaticInlineStyle,
    'no-native-control-bypass': noNativeControlBypass,
    'no-scattered-loading-booleans': noScatteredLoadingBooleans,
  },
};

export default fdbasePlugin;
