/**
 * ESLint rule `hotswap/no-style-prop` (`UI-V2-02`, `UI-D1`, `UI-D8`).
 *
 * Forbids JSX `style={...}` attributes in `static/**\/*.tsx` so all styling flows through
 * external Carbon Sheet CSS classes and CSS custom properties (`setCssVars`).
 */
export const noStylePropRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow JSX style attributes in Custom UI components (use Carbon Sheet CSS classes or setCssVars).',
    },
    schema: [],
    messages: {
      noStyleProp:
        'UI-V2-02: JSX `style` prop is forbidden. Use external Carbon Sheet CSS classes or `setCssVars()` for dynamic geometry.',
    },
  },
  create(context) {
    return {
      JSXAttribute(node) {
        if (node.name && node.name.type === 'JSXIdentifier' && node.name.name === 'style') {
          context.report({ node, messageId: 'noStyleProp' });
        }
      },
    };
  },
};
