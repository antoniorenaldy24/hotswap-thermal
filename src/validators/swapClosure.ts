import { sql } from '@forge/sql';

export interface ValidatorPayload {
  issue?: { key?: string };
}

export interface ValidatorResponse {
  result: boolean;
  errorMessage?: string;
}

/**
 * `jira:workflowValidator` (`verified-swap-gate`, `06` §7.3, C3 & H4-P4).
 * - Upserts passive heartbeat `validator.lastSeen` on every invocation (< 20 ms).
 * - Neutral ALLOW for non-HOTSWAP issues.
 * - Uses shared `latestOpen(W)` query; fails closed on SQL error/timeout.
 */
export async function validate(payload: ValidatorPayload): Promise<ValidatorResponse> {
  const issueKey = payload?.issue?.key;
  if (!issueKey) {
    return { result: true };
  }

  try {
    const now = Date.now();
    // Passive heartbeat upsert (H4-P4, zero manage:jira-configuration scope required)
    await sql
      .prepare(
        'INSERT INTO app_config (cfg_key, cfg_value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE cfg_value = VALUES(cfg_value), updated_at = VALUES(updated_at)',
      )
      .bindParams('validator.lastSeen', JSON.stringify({ issueKey, at: now }), now, 'system:validator')
      .execute();

    const waveRes = await sql
      .prepare<{ wave_id: string; status: string }>(
        'SELECT wave_id, status FROM swap_wave WHERE jira_issue_key = ? LIMIT 1',
      )
      .bindParams(issueKey)
      .execute();

    const wave = waveRes.rows[0];
    if (!wave) {
      return { result: true };
    }

    // Shared `latestOpen(W)` query (`02` §3.3.4, C3-P2)
    const openRes = await sql
      .prepare<{ slot_path: string; attempt: number; scan_state: string }>(
        `SELECT a.slot_path, a.attempt, a.scan_state
         FROM swap_assignment a
         WHERE a.wave_id = ?
           AND a.attempt = (SELECT MAX(b.attempt) FROM swap_assignment b WHERE b.wave_id = ? AND b.slot_path = a.slot_path)
           AND NOT ( a.scan_state IN ('VERIFIED','EXPEDITE_PENDING')
                  OR (a.scan_state = 'RELEASED' AND a.exception_code IS NOT NULL) )
         ORDER BY a.slot_path
         LIMIT 6`,
      )
      .bindParams(wave.wave_id, wave.wave_id)
      .execute();

    if ((wave.status === 'VERIFIED' || wave.status === 'CLOSED') && openRes.rows.length === 0) {
      return { result: true };
    }

    const listed = openRes.rows
      .slice(0, 5)
      .map((r) => `${r.slot_path} (${r.scan_state})`)
      .join(', ');
    const countLabel = openRes.rows.length > 5 ? '5+' : String(openRes.rows.length);
    return {
      result: false,
      errorMessage:
        openRes.rows.length > 0
          ? `${countLabel} slots not verified: ${listed}`
          : `Wave ${wave.wave_id} is in status ${wave.status} (must be VERIFIED before closure).`,
    };
  } catch {
    // Fail closed (`06` §7.3)
    return {
      result: false,
      errorMessage:
        'HOTSWAP verification temporarily unavailable — retry in a minute. Jira admins may apply label hotswap-override with a reason (audited).',
    };
  }
}
