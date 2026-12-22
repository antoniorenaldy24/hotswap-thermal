/**
 * ESLint rule: `hotswap/no-unscoped-asapp` (`ARM-10`, `AGY-C H2`).
 * Inspects every resolver method in `src/resolvers/main.ts` that references `jiraAsApp`:
 * it MUST call `requireAdmin()` before any `jiraAsApp` access (preventing confused-deputy
 * app-level fan-out from non-admin user inputs).
 */
export const noUnscopedAsAppRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Ensure resolver methods referencing jiraAsApp enforce requireAdmin() (ARM-10)',
    },
    schema: [],
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Property(node) {
        if (!node.method && node.value?.type !== 'FunctionExpression' && node.value?.type !== 'ArrowFunctionExpression') {
          return;
        }
        const fn = node.value;
        if (!fn || !fn.body) return;
        const text = sourceCode.getText(fn);
        if (!/\bjiraAsApp\b/.test(text)) return;
        // Skip runtime builder helper & non-handler factories
        const name = node.key?.name ?? '';
        if (name === 'buildRuntime' || name === 'createMainResolverHandlers') return;
        if (!/\.requireAdmin\s*\(/.test(text)) {
          context.report({
            node: node.key ?? node,
            message: `ARM-10 violation: resolver '${name}' references jiraAsApp without calling requireAdmin() first.`,
          });
        }
      },
    };
  },
};
