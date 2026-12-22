/**
 * ESLint rule: `hotswap/no-sync-detective-in-resolver` (`ARM-9`).
 * Forbids importing or invoking `runDetectiveSweep` synchronously inside `src/resolvers/**`
 * so the 25 s Forge resolver limit can never be breached (must enqueue `DETECTIVE_SWEEP` on `hotswap-jobs`).
 */
export const noSyncDetectiveInResolverRule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Forbid synchronous runDetectiveSweep execution inside Forge UI resolvers (ARM-9)',
    },
    schema: [],
  },
  create(context) {
    return {
      ImportSpecifier(node) {
        if (node.imported?.name === 'runDetectiveSweep') {
          context.report({
            node,
            message:
              'ARM-9 violation: runDetectiveSweep MUST NOT be called synchronously from resolvers; enqueue DETECTIVE_SWEEP onto hotswap-jobs.',
          });
        }
      },
      CallExpression(node) {
        if (node.callee?.type === 'Identifier' && node.callee.name === 'runDetectiveSweep') {
          context.report({
            node,
            message:
              'ARM-9 violation: runDetectiveSweep MUST run asynchronously on the 900s consumer under job_mutex("heavy").',
          });
        }
      },
    };
  },
};
