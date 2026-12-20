/**
 * Custom ESLint rule: `hotswap/no-raw-sql-interp` (`06` §7.1).
 * Forbids template literal interpolation or string concatenation inside `sql.prepare(...)`
 * so every Forge SQL statement uses bound parameters only.
 */
export const noRawSqlInterpRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow template interpolation or string concatenation in sql.prepare() calls',
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        const isPrepare =
          callee.type === 'MemberExpression' &&
          !callee.computed &&
          callee.property.type === 'Identifier' &&
          callee.property.name === 'prepare';
        if (!isPrepare) return;

        const firstArg = node.arguments[0];
        if (!firstArg) return;

        if (firstArg.type === 'TemplateLiteral' && firstArg.expressions.length > 0) {
          context.report({
            node: firstArg,
            message:
              '[no-raw-sql-interp] Template interpolation inside sql.prepare() is forbidden; use ? bound parameters.',
          });
        } else if (firstArg.type === 'BinaryExpression' && firstArg.operator === '+') {
          context.report({
            node: firstArg,
            message:
              '[no-raw-sql-interp] String concatenation inside sql.prepare() is forbidden; use static SQL literals with ? placeholders.',
          });
        }
      },
    };
  },
};
