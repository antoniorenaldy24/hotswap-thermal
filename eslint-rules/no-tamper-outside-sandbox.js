/**
 * ESLint rule: `hotswap/no-tamper-outside-sandbox` (`X7`, `I-THEATER-2`).
 * Enforces that any mutating SQL statement (`UPDATE`/`DELETE`) inside `src/app/tamper/**`
 * explicitly restricts mutations to `cage_id = 'SPC-SANDBOX'`.
 */
export const noTamperOutsideSandboxRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Enforce WHERE cage_id = SPC-SANDBOX guard on any tamper SQL statement (I-THEATER-2)',
    },
    schema: [],
  },
  create(context) {
    function checkSqlLiteral(node, raw) {
      if (typeof raw !== 'string') return;
      if (/\b(?:UPDATE\s+[a-z0-9_]+\s+SET|DELETE\s+FROM\s+[a-z0-9_]+)/i.test(raw) && !/cage_id\s*=\s*'SPC-SANDBOX'/i.test(raw)) {
        context.report({
          node,
          message:
            "I-THEATER-2 violation: server-side tamper SQL MUST include `WHERE cage_id = 'SPC-SANDBOX'`.",
        });
      }
    }
    return {
      Literal(node) {
        checkSqlLiteral(node, node.value);
      },
      TemplateLiteral(node) {
        const joined = node.quasis.map((q) => q.value.raw).join('');
        checkSqlLiteral(node, joined);
      },
    };
  },
};
