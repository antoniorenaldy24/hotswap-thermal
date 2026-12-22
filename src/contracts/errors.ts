import { z } from 'zod';

/**
 * Canonical Error Taxonomy (`04_INTEGRATIONS_MCP_AGENT_LLM_NETBOX.md` §5.3 + Stage-3 additions).
 */
export const ERROR_CODES = [
  'E_VALIDATION',
  'E_INPUT_TOO_LARGE',
  'E_NOT_CONFIGURED',
  'E_AUTHZ_CHECK_FAILED',
  'E_AUTHZ_FORBIDDEN',
  'E_PORTAL_FORBIDDEN',
  'E_NOT_FOUND',
  'E_ILLEGAL_TRANSITION',
  'E_CONFLICT_CAS',
  'E_CONFLICT_BUSY',
  'E_LEASE_LOST',
  'E_STALE_PLAN',
  'E_CERT_INVALID',
  'E_COST_BOUND',
  'E_SCAN_PULLED_MISMATCH',
  'E_SCAN_SUBSTITUTION_INVALID',
  'E_WAVE_NOT_ACTIVE',
  'E_HOLD_EXPIRED',
  'E_APPROVAL_REQUIRED',
  'E_JSM_CREATE_FORBIDDEN',
  'E_PRUNE_GUARD',
  'E_ILLEGAL_BLOCK',
  'E_SEED_COLLISION',
  'E_SEED_ACTIVE',
  'E_RATE_LIMITED',
  'E_SQL_BUDGET',
  'E_TIMEOUT',
  'E_INTERNAL',
] as const;

export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ERROR_META: Record<ErrorCode, { status: number; retryable: boolean }> = {
  E_VALIDATION: { status: 400, retryable: false },
  E_INPUT_TOO_LARGE: { status: 413, retryable: false },
  E_NOT_CONFIGURED: { status: 412, retryable: false },
  E_AUTHZ_CHECK_FAILED: { status: 502, retryable: true },
  E_AUTHZ_FORBIDDEN: { status: 403, retryable: false },
  E_PORTAL_FORBIDDEN: { status: 403, retryable: false },
  E_NOT_FOUND: { status: 404, retryable: false },
  E_ILLEGAL_TRANSITION: { status: 409, retryable: false },
  E_CONFLICT_CAS: { status: 409, retryable: true },
  E_CONFLICT_BUSY: { status: 409, retryable: true },
  E_LEASE_LOST: { status: 409, retryable: true },
  E_STALE_PLAN: { status: 409, retryable: false },
  E_CERT_INVALID: { status: 500, retryable: false },
  E_COST_BOUND: { status: 422, retryable: false },
  E_SCAN_PULLED_MISMATCH: { status: 409, retryable: false },
  E_SCAN_SUBSTITUTION_INVALID: { status: 409, retryable: false },
  E_WAVE_NOT_ACTIVE: { status: 409, retryable: false },
  E_HOLD_EXPIRED: { status: 409, retryable: false },
  E_APPROVAL_REQUIRED: { status: 403, retryable: false },
  E_JSM_CREATE_FORBIDDEN: { status: 403, retryable: false },
  E_PRUNE_GUARD: { status: 409, retryable: false },
  E_ILLEGAL_BLOCK: { status: 500, retryable: false },
  E_SEED_COLLISION: { status: 409, retryable: false },
  E_SEED_ACTIVE: { status: 409, retryable: false },
  E_RATE_LIMITED: { status: 429, retryable: true },
  E_SQL_BUDGET: { status: 503, retryable: true },
  E_TIMEOUT: { status: 504, retryable: true },
  E_INTERNAL: { status: 500, retryable: false },
};

export const AppErrorPayloadSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string().min(1).max(1000),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type AppErrorPayload = z.infer<typeof AppErrorPayloadSchema>;

export class HotswapError extends Error {
  public readonly code: ErrorCode;
  public readonly status: number;
  public readonly retryable: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'HotswapError';
    this.code = code;
    const meta = ERROR_META[code];
    this.status = meta.status;
    this.retryable = meta.retryable;
    this.details = details;
  }

  toPayload(): AppErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}
