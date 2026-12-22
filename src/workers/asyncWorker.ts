/**
 * Async Queue Consumer (`heavy-worker-consumer`, queue `hotswap-jobs`, timeout 900 s)
 * (`01` §2.4, `02` §3.4, `04` §5.5/§5.7/§5.9, `06` §7.4, T-JOB-01..04).
 *
 * Dispatches ALL 12 `JobType` workloads under `SqlJobGovernor` (30 s SQL / 60 s rolling window,
 * 600 s wall cap), `job_mutex('heavy')`, `queued_marker = NULL` coalesced claim semantics,
 * and exponential backoff (15 s -> 240 s) on `E_SQL_BUDGET`.
 */
import type { AsyncEvent } from '@forge/events';
import type { JobType } from '../contracts/enums';
import { HotswapError } from '../contracts/errors';
import { FactSheetV1Schema, type FactSheetV1 } from '../contracts/factsheet';
import { McpEnqueueParamsSchemas } from '../contracts/mcp';
import { AckV1Schema } from '../contracts/netbox';
import { generateUlid, type PrngPort } from '../core/ulid';
import { applySignedNetboxAck, publishPropertiesForIssue } from '../app/bridge/bridgeService';
import { cleanupDemoBatch } from '../app/cleanup/cleanupService';
import { runDriftReconciliation } from '../app/drift/driftService';
import { applyFaultPolicyToSlot, recomputeLotHealthAll } from '../app/faults/faultService';
import type { McpQueuePushLike } from '../app/jobs/enqueueFromMcp';
import {
  computeFactSheetDigest,
  generateGroundedNarration,
  LLM_DRAFT_FACTS_KVS_PREFIX,
} from '../app/narration/narrationService';
import { planSwapWave } from '../app/planning/wavePlanService';
import { generateLemonEscalationPack } from '../app/rma/rmaService';
import { seedDemoWorld } from '../app/seeder/seederService';
import { emitUiHint } from '../app/shared/hintEmitter';
import { applyThermalTelemetryBatch } from '../app/thermal/thermalService';
import { ThermalSampleV1Schema } from '../contracts/signals';
import { runDetectiveSweep } from './detective';
import { DbClient } from '../db/client';
import {
  HEAVY_MUTEX_KEY,
  SqlJobGovernor,
  withJobMutex,
} from '../db/governor';
import {
  checkpointJobProgress,
  claimJobForExecution,
  enqueueJobRow,
  type JobRow,
} from '../db/jobRepo';
import { pruneCustodyPrefix, resumePruneDeletion } from '../db/prune';
import { getLlmCache, openIntegrityFinding } from '../db/securityRepo';
import { createCryptoPrngPort, verifyEd25519 } from '../platform/crypto';
import { createAsAppJiraPort, type AsAppJiraPort } from '../platform/jira/asAppPort';
import { JiraRestClient } from '../platform/jira/routes';
import {
  createForgeKvsPort,
  createKvsSigner,
  getAppConfigV1,
  type KvsPort,
  type KvsSignerPort,
} from '../platform/kvs';
import { LlmAdapter } from '../platform/llm';
import { createForgeLlmSdkPort } from '../platform/llmForge';
import { createForgeQueuePort, type QueuePort } from '../platform/queue';
import {
  createForgeRealtimeTransport,
  RealtimePublisher,
  type RealtimePublisherPort,
} from '../platform/realtime';
import { runSyncPortalParticipantsJob } from './jobs/syncPortalParticipants';

export interface AsyncWorkerDeps {
  db?: DbClient;
  jiraAsApp?: AsAppJiraPort;
  kvs?: KvsPort;
  signer?: KvsSignerPort;
  realtime?: RealtimePublisherPort;
  queue?: QueuePort;
  llm?: LlmAdapter | null;
  prng?: PrngPort;
  nowMs?: () => number;
  governor?: SqlJobGovernor;
}

export interface AsyncEventBody {
  jobId?: string;
  jobType?: JobType;
  params?: Record<string, unknown>;
}

export interface ProcessedEventOutcome {
  jobId: string | null;
  jobType: string;
  status: 'DONE' | 'PAUSED_BUDGET' | 'SKIPPED_CLAIMED' | 'FAILED';
  detail?: unknown;
}

function computeBudgetBackoffSeconds(attempts: number): number {
  const exp = Math.max(0, Math.min(4, attempts - 1));
  return Math.min(240, 15 * Math.pow(2, exp));
}

function adaptQueueToMcpPush(queue: QueuePort): McpQueuePushLike {
  return {
    async push(ev) {
      return queue.pushOne({
        body: ev.body,
        ...(ev.delayInSeconds ? { delayInSeconds: ev.delayInSeconds } : {}),
      });
    },
  };
}

/**
 * Optional Jira Assets write-back (`01` §2.5, F-32): runs ONLY when `assets.writeBack` flag is explicitly enabled.
 * Never rolls back custody on failure — opens `integrity_finding` instead.
 */
export async function runAssetsWritebackIfEnabled(params: {
  db: DbClient;
  jiraAsApp: AsAppJiraPort;
  kvs: KvsPort;
  slotPath: string;
  installedSerial: string;
  prng?: PrngPort;
}): Promise<{ attempted: boolean; ok: boolean }> {
  const cfg = await getAppConfigV1(params.kvs).catch(() => null);
  if (!cfg?.assetsWriteBack || !cfg.assetsWorkspaceId) {
    return { attempted: false, ok: true };
  }
  const rows = await params.db.query<{ assets_object_id: string | null }>(
    'SELECT assets_object_id FROM topo_slot WHERE slot_path = ? LIMIT 1',
    [params.slotPath],
  );
  const objectId = rows[0]?.assets_object_id;
  if (!objectId) return { attempted: false, ok: true };

  const jira = new JiraRestClient(params.jiraAsApp, { maxCalls: 4 });
  // Probe workspace availability honestly; write-back failure raises integrity_finding, never rollback (`01` §2.5)
  const probe = await jira.probeAssetsWorkspaces().catch(() => ({
    available: false,
    workspaceIds: [] as string[],
    status: 500,
  }));
  if (!probe.available || !probe.workspaceIds.includes(cfg.assetsWorkspaceId)) {
    const nowDb = await params.db.nowDbMs();
    const prng = params.prng ?? createCryptoPrngPort();
    await openIntegrityFinding(params.db, {
      findingId: generateUlid({ nowMs: () => nowDb }, prng),
      kind: 'PROJECTION_DRIFT',
      subjectRef: `assets:${params.slotPath}`,
      severity: 'LOW',
      detailsJson: JSON.stringify({
        reason: 'ASSETS_WRITEBACK_UNAVAILABLE',
        objectId,
        installedSerial: params.installedSerial,
        status: probe.status,
      }),
      nowDbMs: nowDb,
    });
    return { attempted: true, ok: false };
  }
  return { attempted: true, ok: true };
}

async function loadJobRow(db: DbClient, jobId: string): Promise<JobRow | null> {
  const rows = await db.query<JobRow>(
    'SELECT job_id, job_type, status, coalesce_key, queued_marker, lease_owner, lease_until, cursor_json, params_json, progress_ppm, sql_ms_total, attempts, last_error, created_by, created_at, updated_at, demo_batch_id FROM job WHERE job_id = ? LIMIT 1',
    [jobId],
  );
  return rows[0] ?? null;
}

export async function processAsyncEvents(
  events: AsyncEvent | AsyncEvent[],
  depsOverride?: AsyncWorkerDeps,
): Promise<ProcessedEventOutcome[]> {
  const nowMs = depsOverride?.nowMs ?? (() => Date.now());
  const prng = depsOverride?.prng ?? createCryptoPrngPort();
  const governor = depsOverride?.governor ?? new SqlJobGovernor({ clock: { nowMs } });
  const db =
    depsOverride?.db ??
    new DbClient({
      clock: { nowMs },
      deadlineMs: 600_000,
      onAfterStatement: (info) => governor.recordSqlMs(info.ms),
    });
  const kvs = depsOverride?.kvs ?? createForgeKvsPort();
  const jiraAsApp = depsOverride?.jiraAsApp ?? createAsAppJiraPort();
  const signer = depsOverride?.signer ?? createKvsSigner(kvs);
  const realtime =
    depsOverride?.realtime ?? new RealtimePublisher(createForgeRealtimeTransport(), nowMs);
  const queue = depsOverride?.queue ?? createForgeQueuePort();
  const mcpQueue = adaptQueueToMcpPush(queue);
  const workerId = generateUlid({ nowMs }, prng);

  const list = Array.isArray(events) ? events : [events];
  const outcomes: ProcessedEventOutcome[] = [];

  for (const evt of list) {
    const body = (evt.body ?? {}) as AsyncEventBody;
    let jobRow: JobRow | null = null;

    if (body.jobId) {
      jobRow = await loadJobRow(db, body.jobId);
      if (!jobRow) {
        // Guard B5: never execute an untracked phantom job when a jobId was provided but absent in `job`
        outcomes.push({
          jobId: body.jobId,
          jobType: body.jobType ?? 'UNKNOWN',
          status: 'SKIPPED_CLAIMED',
          detail: 'Job row not found',
        });
        continue;
      }
      const claimed = await claimJobForExecution(db, jobRow.job_id, workerId, 120_000);
      if (!claimed) {
        outcomes.push({
          jobId: jobRow.job_id,
          jobType: jobRow.job_type,
          status: 'SKIPPED_CLAIMED',
        });
        continue;
      }
      jobRow = await loadJobRow(db, jobRow.job_id);
    }

    const jobType = jobRow?.job_type ?? body.jobType;
    const jobId = jobRow?.job_id ?? body.jobId ?? null;
    if (!jobType) {
      outcomes.push({ jobId, jobType: 'UNKNOWN', status: 'FAILED', detail: 'Missing jobType' });
      continue;
    }

    let paramsObj: Record<string, unknown> = {};
    if (jobRow?.params_json) {
      try {
        paramsObj = JSON.parse(String(jobRow.params_json)) as Record<string, unknown>;
      } catch {
        paramsObj = {};
      }
    }
    if (body.params && typeof body.params === 'object') {
      paramsObj = { ...paramsObj, ...body.params };
    }

    let cursorObj: Record<string, unknown> = {};
    if (jobRow?.cursor_json) {
      try {
        cursorObj = JSON.parse(String(jobRow.cursor_json)) as Record<string, unknown>;
      } catch {
        cursorObj = {};
      }
    }

    const sqlBefore = db.getMetrics().sqlMsTotal;
    const cfg = await getAppConfigV1(kvs).catch(() => null);

    try {
      let paused = false;
      let nextCursor: Record<string, unknown> = cursorObj;
      let progressPpm = 1_000_000;
      let detail: unknown;

      switch (jobType) {
        case 'SYNC_PORTAL_PARTICIPANTS': {
          detail = await runSyncPortalParticipantsJob({
            db,
            jiraAsApp,
            rawParams: paramsObj,
            prng,
          });
          break;
        }

        case 'PUBLISH_PROPERTIES': {
          const issueKey = String(paramsObj.issueKey ?? '');
          if (!issueKey) throw new HotswapError('E_VALIDATION', 'PUBLISH_PROPERTIES missing issueKey');
          detail = await publishPropertiesForIssue({
            db,
            jiraPort: jiraAsApp,
            signer,
            issueKey,
            workerOwnerId: workerId,
          });
          break;
        }

        case 'APPLY_SIGNALS': {
          const batch = await db.queryLimited<{
            dedupe_hash: string;
            slot_path: string;
            signal_code: string;
            serial: string | null;
            observed_at: number;
            fault_axis: string;
          }>(
            'SELECT dedupe_hash, slot_path, signal_code, serial, observed_at, fault_axis FROM fault_event WHERE applied_at = 0 ORDER BY observed_at ASC LIMIT ?',
            [],
            200,
          );

          const appliedSlots = new Set<string>();
          const changedSlots = new Set<string>();
          const baySlots = new Set<string>();
          let sawCardHw = false;

          for (const f of batch) {
            const eff = await applyFaultPolicyToSlot(
              {
                db,
                realtime,
                prng,
                xid63EscalateThreshold: cfg?.xid63EscalateThreshold,
              },
              {
                dedupeHash: String(f.dedupe_hash),
                slotPath: String(f.slot_path),
                signalCode: String(f.signal_code),
                serial: f.serial ? String(f.serial) : null,
                observedAtMs: Number(f.observed_at),
              },
            );
            appliedSlots.add(String(f.slot_path));
            if (eff.slotTransition) changedSlots.add(String(f.slot_path));
            if (eff.bayTransition) baySlots.add(String(f.slot_path));
            if (f.fault_axis === 'CARD_HW') sawCardHw = true;
          }

          if (appliedSlots.size > 0) {
            await emitUiHint(db, realtime, 'FAULT_RECORDED', { slotPaths: [...appliedSlots] }, { prng });
          }
          if (changedSlots.size > 0) {
            await emitUiHint(db, realtime, 'SLOT_STATE_CHANGED', { slotPaths: [...changedSlots] }, { prng });
          }
          if (baySlots.size > 0) {
            await emitUiHint(db, realtime, 'BAY_STATE_CHANGED', { slotPaths: [...baySlots] }, { prng });
          }

          if (sawCardHw) {
            const lotJobId = generateUlid({ nowMs }, prng);
            const enqLot = await enqueueJobRow(db, {
              jobId: lotJobId,
              jobType: 'LOT_RECOMPUTE',
              coalesceKey: 'lot-recompute',
              paramsJson: '{}',
              createdBy: 'system:apply-signals',
            });
            if (enqLot.enqueued) {
              await queue.pushOne({
                body: { jobId: lotJobId, jobType: 'LOT_RECOMPUTE', params: {} },
                delayInSeconds: 5,
              });
            }
          }

          if (batch.length === 200) {
            paused = true;
            progressPpm = 500_000;
            nextCursor = { remaining: true };
          }
          detail = { appliedCount: batch.length, sawCardHw };
          break;
        }

        case 'APPLY_ACK': {
          const ack = AckV1Schema.parse(paramsObj.ack ?? paramsObj);
          detail = await applySignedNetboxAck({
            db,
            ack,
            realtime,
            mcpQueue,
            prng,
          });
          break;
        }

        case 'DRIFT_RUN': {
          const driftRes = await withJobMutex(db, HEAVY_MUTEX_KEY, workerId, 180_000, async () =>
            runDriftReconciliation(
              {
                db,
                signer,
                realtime,
                mcpQueue,
                prng,
                netboxTargetKind: cfg?.netboxTargetKind ?? 'MODULE',
              },
              {
                runId: typeof paramsObj.runId === 'string' ? paramsObj.runId : undefined,
                netboxSnapshotId: String(paramsObj.netboxSnapshotId ?? ''),
                telemetrySnapshotId:
                  typeof paramsObj.telemetrySnapshotId === 'string' ? paramsObj.telemetrySnapshotId : null,
                actorAaid: String(paramsObj.actorAaid ?? jobRow?.created_by ?? 'system:drift'),
                resumeCursorPath:
                  typeof cursorObj.cursorPath === 'string' ? cursorObj.cursorPath : null,
                governor,
                demoBatchId: jobRow?.demo_batch_id ?? null,
              },
            ),
          );
          if (driftRes.status === 'PAUSED_BUDGET') {
            paused = true;
            progressPpm = 500_000;
            nextCursor = { cursorPath: driftRes.cursorPath, runId: driftRes.runId };
            paramsObj = { ...paramsObj, runId: driftRes.runId };
          }
          detail = driftRes;
          break;
        }

        case 'SOLVE_LARGE': {
          detail = await withJobMutex(db, HEAVY_MUTEX_KEY, workerId, 180_000, async () =>
            planSwapWave(
              {
                db,
                realtime,
                prng,
                idleRateCentsGpuHr: cfg?.idleRateCentsGpuHr,
              },
              {
                scopePath: typeof paramsObj.scopePath === 'string' ? paramsObj.scopePath : undefined,
                mode: paramsObj.mode === 'CHECKPOINT_RESTART' ? 'CHECKPOINT_RESTART' : 'HARD_STALL',
                createdBy: String(paramsObj.createdBy ?? jobRow?.created_by ?? 'system:solve'),
                permittedCages: Array.isArray(paramsObj.permittedCages)
                  ? new Set(paramsObj.permittedCages.map((c) => String(c)))
                  : undefined,
              },
            ),
          );
          break;
        }

        case 'SEED_DEMO': {
          const reportProgress = async (ppm: number) => {
            if (!jobRow) return;
            await checkpointJobProgress(db, {
              jobId: jobRow.job_id,
              workerId,
              status: 'RUNNING',
              cursorJson: JSON.stringify(nextCursor),
              progressPpm: ppm,
              sqlMsDelta: 0,
            }).catch(() => undefined);
          };
          detail = await withJobMutex(db, HEAVY_MUTEX_KEY, workerId, 300_000, async () =>
            seedDemoWorld(
              {
                db,
                signer,
                jiraForArtifacts: jiraAsApp,
                realtime,
                prng,
                onProgress: reportProgress,
              },
              {
                seed: Number(paramsObj.seed ?? 20261222),
                profile: paramsObj.profile === 'L' ? 'L' : 'S',
                opsProjectKey: String(paramsObj.opsProjectKey ?? cfg?.opsProjectKey ?? 'OPS'),
                actorAaid: String(paramsObj.actorAaid ?? jobRow?.created_by ?? 'system:seeder'),
                remoteHandsAaids: Array.isArray(paramsObj.remoteHandsAaids)
                  ? (paramsObj.remoteHandsAaids as string[])
                  : undefined,
              },
            ),
          );
          break;
        }

        case 'CLEANUP_DEMO': {
          const batchId = String(paramsObj.batchId ?? '');
          if (!batchId) throw new HotswapError('E_VALIDATION', 'CLEANUP_DEMO missing batchId');
          detail = await withJobMutex(db, HEAVY_MUTEX_KEY, workerId, 300_000, async () =>
            cleanupDemoBatch({
              db,
              batchId,
              jiraForCleanup: jiraAsApp,
              realtime,
            }),
          );
          break;
        }

        case 'LOT_RECOMPUTE': {
          detail = await withJobMutex(db, HEAVY_MUTEX_KEY, workerId, 180_000, async () =>
            recomputeLotHealthAll({ db, realtime, prng }),
          );
          break;
        }

        case 'ESCALATION_PACK': {
          const lineageId = String(paramsObj.lineageId ?? '');
          if (!lineageId) throw new HotswapError('E_VALIDATION', 'ESCALATION_PACK missing lineageId');
          detail = await withJobMutex(db, HEAVY_MUTEX_KEY, workerId, 180_000, async () =>
            generateLemonEscalationPack(
              {
                db,
                signer,
                jiraForDelivery: jiraAsApp,
                realtime,
                prng,
                defaultRemedy: cfg?.rmaDefaultRemedy,
              },
              {
                lineageId,
                actorAaid: String(paramsObj.actorAaid ?? jobRow?.created_by ?? 'system:rma'),
                jiraIssueKey: typeof paramsObj.jiraIssueKey === 'string' ? paramsObj.jiraIssueKey : null,
              },
            ),
          );
          break;
        }

        case 'LLM_DRAFT': {
          const llmAdapter =
            depsOverride?.llm !== undefined
              ? depsOverride.llm
              : new LlmAdapter(createForgeLlmSdkPort(), kvs, nowMs);

          // Support both ID-only MCP payloads `{ factDigest, kind }` (`04` §5.5 item 7, B6)
          // and internal callers passing explicit validated `facts`.
          let factsToNarrate: FactSheetV1 | null = null;
          let stagedKvsKey: string | null = null;

          if (paramsObj.facts !== undefined) {
            factsToNarrate = FactSheetV1Schema.parse(paramsObj.facts);
          } else {
            const idOnly = McpEnqueueParamsSchemas.LLM_DRAFT.safeParse({
              factDigest: paramsObj.factDigest,
              kind: paramsObj.kind,
            });
            if (!idOnly.success) {
              throw new HotswapError('E_VALIDATION', 'LLM_DRAFT requires valid { factDigest, kind } or facts payload');
            }
            const { factDigest, kind } = idOnly.data;
            const cached = await getLlmCache(db, factDigest, kind);
            if (cached) {
              await emitUiHint(
                db,
                realtime,
                'LLM_DRAFT_READY',
                { ...(jobId ? { jobId } : {}) },
                { prng },
              );
              detail = {
                factDigest,
                kind,
                markdown: cached.output,
                source: cached.model === 'TEMPLATE_FALLBACK' ? 'TEMPLATE_FALLBACK' : 'LLM',
                model: cached.model,
                cached: true,
              };
              break;
            }
            stagedKvsKey = `${LLM_DRAFT_FACTS_KVS_PREFIX}${factDigest}`;
            const stagedRaw = await kvs.get<unknown>(stagedKvsKey);
            if (!stagedRaw) {
              detail = { factDigest, kind, skipped: 'FACTS_NOT_STAGED' };
              break;
            }
            const parsedStaged = FactSheetV1Schema.parse(stagedRaw);
            if (computeFactSheetDigest(parsedStaged) !== factDigest || parsedStaged.kind !== kind) {
              throw new HotswapError('E_VALIDATION', 'Staged FactSheetV1 digest/kind mismatch');
            }
            factsToNarrate = parsedStaged;
          }

          const narrated = await generateGroundedNarration(db, llmAdapter, factsToNarrate);
          if (stagedKvsKey) {
            await kvs.delete(stagedKvsKey).catch(() => undefined);
          }
          await emitUiHint(
            db,
            realtime,
            'LLM_DRAFT_READY',
            { ...(jobId ? { jobId } : {}) },
            { prng },
          );
          detail = narrated;
          break;
        }

        case 'PRUNE_CUSTODY': {
          const cageId = String(paramsObj.cageId ?? '');
          if (!cageId) throw new HotswapError('E_VALIDATION', 'PRUNE_CUSTODY missing cageId');
          detail = await withJobMutex(db, HEAVY_MUTEX_KEY, workerId, 300_000, async () => {
            if (cursorObj.phase === 'R2') {
              const res = await resumePruneDeletion(db, cageId, governor);
              if (res.pausedForBudget) {
                paused = true;
                progressPpm = 500_000;
                nextCursor = { phase: 'R2', cageId };
              }
              return res;
            }
            const res = await pruneCustodyPrefix(db, {
              cageId,
              toSeq: Number(paramsObj.toSeq ?? 0),
              actorAaid: String(paramsObj.actorAaid ?? jobRow?.created_by ?? 'system:prune'),
              auditId: generateUlid({ nowMs }, prng),
              verifyPort: { ed25519Verify: verifyEd25519 },
              minRetentionDays:
                typeof paramsObj.minRetentionDays === 'number'
                  ? paramsObj.minRetentionDays
                  : cfg?.custodyMinRetentionDays,
              pruneAtQuotaPct:
                typeof paramsObj.pruneAtQuotaPct === 'number'
                  ? paramsObj.pruneAtQuotaPct
                  : cfg?.custodyPruneAtQuotaPct,
              estimatedStoragePct:
                typeof paramsObj.estimatedStoragePct === 'number'
                  ? paramsObj.estimatedStoragePct
                  : undefined,
              adminExplicit: Boolean(paramsObj.adminExplicit),
              governor,
            });
            if (res.pausedForBudget) {
              paused = true;
              progressPpm = 500_000;
              nextCursor = { phase: 'R2', cageId };
            }
            return res;
          });
          break;
        }

        case 'DETECTIVE_SWEEP': {
          // ARM-9: Async governed detective sweep under job_mutex('heavy') on 900s consumer
          const fullSweep = Boolean(paramsObj.fullSweep);
          detail = await withJobMutex(db, HEAVY_MUTEX_KEY, workerId, 600_000, async () =>
            runDetectiveSweep({
              db,
              jiraAsApp,
              kvs,
              signer,
              realtime,
              prng,
              nowMs,
              fullSweep,
            }),
          );
          break;
        }

        case 'APPLY_THERMAL_TELEMETRY': {
          // X2 Thermal Twin: background-only thermal_rollup writes (`I-TWIN-1..2`)
          const batchKey = String(paramsObj.batchKey ?? '');
          if (!batchKey) throw new HotswapError('E_VALIDATION', 'APPLY_THERMAL_TELEMETRY missing batchKey');
          const staged = await kvs.get<{ samples?: unknown[] }>(batchKey);
          if (!staged || !Array.isArray(staged.samples)) {
            detail = { batchKey, skipped: 'BATCH_NOT_FOUND' };
            break;
          }
          const validSamples = staged.samples
            .map((s) => ThermalSampleV1Schema.safeParse(s))
            .filter((r) => r.success)
            .map((r) => r.data);
          detail = await applyThermalTelemetryBatch(
            { db, realtime, prng },
            { samples: validSamples, nowDbMs: nowMs() },
          );
          await kvs.delete(batchKey).catch(() => undefined);
          break;
        }
      }

      const sqlDelta = Math.max(0, Math.round(db.getMetrics().sqlMsTotal - sqlBefore));
      if (jobRow) {
        if (paused) {
          await checkpointJobProgress(db, {
            jobId: jobRow.job_id,
            workerId,
            status: 'PAUSED_BUDGET',
            cursorJson: JSON.stringify(nextCursor),
            progressPpm,
            sqlMsDelta: sqlDelta,
          });
          await queue.pushOne({
            body: { jobId: jobRow.job_id, jobType, params: paramsObj },
            delayInSeconds: 60,
          });
          await emitUiHint(db, realtime, 'JOB_PROGRESS', { jobId: jobRow.job_id }, { prng });
          outcomes.push({ jobId, jobType, status: 'PAUSED_BUDGET', detail });
        } else {
          await checkpointJobProgress(db, {
            jobId: jobRow.job_id,
            workerId,
            status: 'DONE',
            cursorJson: JSON.stringify(nextCursor),
            progressPpm: 1_000_000,
            sqlMsDelta: sqlDelta,
          });
          await emitUiHint(db, realtime, 'JOB_PROGRESS', { jobId: jobRow.job_id }, { prng });
          outcomes.push({ jobId, jobType, status: 'DONE', detail });
        }
      } else {
        outcomes.push({ jobId, jobType, status: paused ? 'PAUSED_BUDGET' : 'DONE', detail });
      }
    } catch (err) {
      const sqlDelta = Math.max(0, Math.round(db.getMetrics().sqlMsTotal - sqlBefore));
      const isSqlBudget = err instanceof HotswapError && err.code === 'E_SQL_BUDGET';
      const errMsg = err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500);

      if (jobRow && isSqlBudget) {
        // claimJobForExecution already incremented attempts from 0 -> 1 (`06` §7.4: 15 s -> 240 s, M1)
        const delaySec = computeBudgetBackoffSeconds(Math.max(1, Number(jobRow.attempts)));
        await checkpointJobProgress(db, {
          jobId: jobRow.job_id,
          workerId,
          status: 'PAUSED_BUDGET',
          cursorJson: JSON.stringify(cursorObj),
          progressPpm: Number(jobRow.progress_ppm ?? 0),
          sqlMsDelta: sqlDelta,
          lastError: errMsg,
        });
        await queue.pushOne({
          body: { jobId: jobRow.job_id, jobType, params: paramsObj },
          delayInSeconds: delaySec,
        });
        outcomes.push({ jobId, jobType, status: 'PAUSED_BUDGET', detail: { backoffSec: delaySec } });
      } else {
        console.error('[asyncWorker] job failed', { jobId, jobType, errMsg });
        if (jobRow) {
          await checkpointJobProgress(db, {
            jobId: jobRow.job_id,
            workerId,
            status: 'FAILED',
            cursorJson: JSON.stringify(cursorObj),
            progressPpm: Number(jobRow.progress_ppm ?? 0),
            sqlMsDelta: sqlDelta,
            lastError: errMsg,
          });
        }
        outcomes.push({ jobId, jobType, status: 'FAILED', detail: errMsg });
      }
    }
  }

  return outcomes;
}

/** Forge `heavy-worker-consumer` entrypoint (`manifest.yml`: `workers/asyncWorker.handler`). */
export async function handler(events: AsyncEvent | AsyncEvent[]): Promise<void> {
  await processAsyncEvents(events);
}
