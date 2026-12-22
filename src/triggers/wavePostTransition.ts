/**
 * Post-Transition Wave Closure Handlers (`ARM-7`, `C5/AB-06`, `AGY-B H6`):
 *
 * 1. `closeWavePostFunction` (`jira:workflowPostFunction`): Runs strictly AFTER Jira commits a
 *    workflow transition. Idempotently transitions `VERIFIED -> CLOSED` and hands off `EXPEDITE_PENDING`.
 * 2. `handleIssueUpdatedBackstop` (`trigger` `avi:jira:updated:issue`): Idempotent product-event backstop
 *    using existing `read:jira-work` scope. Whenever a `hotswap-wave` issue transitions into the `done`
 *    status category, closes a `VERIFIED` wave (never mutates unverified waves; Detective handles bypasses!).
 */
import { closeVerifiedWave } from '../app/waves/waveCommitService';
import type { PrngPort } from '../core/ulid';
import { DbClient } from '../db/client';
import { getWaveByIssueKey } from '../db/waveRepo';
import { createCryptoPrngPort } from '../platform/crypto';
import {
  createForgeRealtimeTransport,
  RealtimePublisher,
  type RealtimePublisherPort,
} from '../platform/realtime';

export interface PostFunctionPayload {
  issue?: {
    key?: string;
    fields?: {
      labels?: string[];
      status?: { statusCategory?: { key?: string } };
    };
  };
  transition?: {
    to?: {
      statusCategory?: { key?: string };
    };
  };
}

export interface IssueUpdatedEventPayload {
  issue?: {
    key?: string;
    fields?: {
      labels?: string[];
      status?: { statusCategory?: { key?: string } };
    };
  };
  changelog?: {
    items?: Array<{
      field?: string;
      toString?: string;
      fromString?: string;
    }>;
  };
}

export interface PostTransitionDeps {
  db?: DbClient;
  realtime?: RealtimePublisherPort;
  prng?: PrngPort;
  nowMs?: () => number;
}

export interface PostTransitionOutcome {
  ok: true;
  issueKey: string | null;
  waveId: string | null;
  closed: boolean;
  expeditesHandedOff: number;
  skippedReason?: string;
}

/**
 * `jira:workflowPostFunction` handler (`manifest.yml`: `triggers/wavePostTransition.closeWavePostFunction`).
 * Runs ONLY after Jira commits the transition — never inside the read-only validator!
 */
export async function executeCloseWavePostFunction(
  payload: PostFunctionPayload,
  deps?: PostTransitionDeps,
): Promise<PostTransitionOutcome> {
  const issueKey = payload?.issue?.key;
  if (!issueKey || typeof issueKey !== 'string') {
    return { ok: true, issueKey: null, waveId: null, closed: false, expeditesHandedOff: 0, skippedReason: 'NO_ISSUE_KEY' };
  }
  const toCat =
    payload?.transition?.to?.statusCategory?.key?.toLowerCase() ??
    payload?.issue?.fields?.status?.statusCategory?.key?.toLowerCase();
  if (toCat && toCat !== 'done') {
    return { ok: true, issueKey, waveId: null, closed: false, expeditesHandedOff: 0, skippedReason: 'NOT_DONE_CATEGORY' };
  }

  const nowMs = deps?.nowMs ?? (() => Date.now());
  const db = deps?.db ?? new DbClient({ clock: { nowMs } });
  const prng = deps?.prng ?? createCryptoPrngPort();
  const realtime = deps?.realtime ?? new RealtimePublisher(createForgeRealtimeTransport(), nowMs);

  const wave = await getWaveByIssueKey(db, issueKey);
  if (!wave) {
    return { ok: true, issueKey, waveId: null, closed: false, expeditesHandedOff: 0, skippedReason: 'NON_HOTSWAP_ISSUE' };
  }
  if (wave.status !== 'VERIFIED') {
    return {
      ok: true,
      issueKey,
      waveId: String(wave.wave_id),
      closed: false,
      expeditesHandedOff: 0,
      skippedReason: `WAVE_STATUS_${wave.status}`,
    };
  }

  const res = await closeVerifiedWave({ db, realtime, prng }, { waveId: String(wave.wave_id) });
  return {
    ok: true,
    issueKey,
    waveId: String(wave.wave_id),
    closed: res.closed,
    expeditesHandedOff: res.expeditesHandedOff,
  };
}

/**
 * `avi:jira:updated:issue` trigger backstop (`manifest.yml`: `triggers/wavePostTransition.onIssueUpdated`).
 * Idempotently closes a `VERIFIED` wave if a `hotswap-wave` issue moved to Done (e.g., if post-function
 * was not yet attached on a custom workflow, without touching unverified bypasses).
 */
export async function executeIssueUpdatedBackstop(
  event: IssueUpdatedEventPayload,
  deps?: PostTransitionDeps,
): Promise<PostTransitionOutcome> {
  const issueKey = event?.issue?.key;
  if (!issueKey || typeof issueKey !== 'string') {
    return { ok: true, issueKey: null, waveId: null, closed: false, expeditesHandedOff: 0, skippedReason: 'NO_ISSUE_KEY' };
  }
  const labels = event?.issue?.fields?.labels ?? [];
  const statusCat = event?.issue?.fields?.status?.statusCategory?.key?.toLowerCase();
  const statusChanged =
    !event?.changelog?.items ||
    event.changelog.items.length === 0 ||
    event.changelog.items.some((i) => i.field?.toLowerCase() === 'status');

  if (labels.length > 0 && !labels.includes('hotswap-wave')) {
    return { ok: true, issueKey, waveId: null, closed: false, expeditesHandedOff: 0, skippedReason: 'NON_WAVE_LABEL' };
  }
  if (statusCat !== 'done' || !statusChanged) {
    return { ok: true, issueKey, waveId: null, closed: false, expeditesHandedOff: 0, skippedReason: 'NOT_DONE_TRANSITION' };
  }

  const nowMs = deps?.nowMs ?? (() => Date.now());
  const db = deps?.db ?? new DbClient({ clock: { nowMs } });
  const prng = deps?.prng ?? createCryptoPrngPort();
  const realtime = deps?.realtime ?? new RealtimePublisher(createForgeRealtimeTransport(), nowMs);

  const wave = await getWaveByIssueKey(db, issueKey);
  if (!wave) {
    return { ok: true, issueKey, waveId: null, closed: false, expeditesHandedOff: 0, skippedReason: 'NO_WAVE' };
  }
  if (wave.status !== 'VERIFIED') {
    return {
      ok: true,
      issueKey,
      waveId: String(wave.wave_id),
      closed: false,
      expeditesHandedOff: 0,
      skippedReason: `WAVE_STATUS_${wave.status}`,
    };
  }

  const res = await closeVerifiedWave({ db, realtime, prng }, { waveId: String(wave.wave_id) });
  return {
    ok: true,
    issueKey,
    waveId: String(wave.wave_id),
    closed: res.closed,
    expeditesHandedOff: res.expeditesHandedOff,
  };
}

export async function closeWavePostFunction(payload: PostFunctionPayload): Promise<PostTransitionOutcome> {
  return executeCloseWavePostFunction(payload);
}

export async function onIssueUpdated(event: IssueUpdatedEventPayload): Promise<PostTransitionOutcome> {
  return executeIssueUpdatedBackstop(event);
}
