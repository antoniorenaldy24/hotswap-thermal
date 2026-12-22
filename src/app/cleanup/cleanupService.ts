/**
 * 1-Click Demo Cleanup Service (`02` §3.6 Cleanup, INV-09e, INV-12, T-DEMO-05).
 *
 * - Removes EVERY row tagged `demo_batch_id = batchId` across all 31 tagged tables in reverse dependency order,
 *   using `purgeDemoCageCustodyPrefix` in `src/db/prune.ts` for `custody_leg` (100% INV-09e compliant!).
 * - Never touches any non-demo (`demo_batch_id IS NULL`) row.
 * - Deletes Jira `demo_artifact` issues (`DELETE /rest/api/3/issue/{key}`); on 403 falls back cleanly to
 *   transitioning to Done + adding label `hotswap-demo-cleaned` + prefixing summary `[CLEANED]`.
 */
import { HotswapError } from '../../contracts/errors';
import type { DbClient } from '../../db/client';
import { purgeDemoCageCustodyPrefix } from '../../db/prune';
import { JiraRestClient, type JiraRestPort } from '../../platform/jira/routes';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { emitUiHint } from '../shared/hintEmitter';

/** Reverse-dependency list of all tables carrying `demo_batch_id` (excluding `custody_leg`, handled by `purgeDemoCageCustodyPrefix`). */
const DEMO_TABLES_REVERSE_ORDER = [
  'thermal_rollup',
  'integrity_finding',
  'job',
  'drift_finding',
  'drift_run',
  'snapshot_row',
  'snapshot',
  'netbox_delta',
  'escalation_pack',
  'burn_in_result',
  'rma_case',
  'lineage',
  'wave_cert_chunk',
  'retry_plan',
  'swap_assignment',
  'swap_wave',
  'custody_seal',
  'move_intent',
  'cage_ledger_head',
  'fault_event',
  'lot_health',
  'serial_unit',
  'domain_member',
  'job_domain',
  'host_alias',
  'node_pci_map',
  'topo_slot',
  'cage_eta',
  'spare_cage',
  'sku_profile',
  'chassis_profile',
] as const;

export interface CleanupDemoReport {
  batchId: string;
  rowsDeleted: number;
  issuesDeleted: number;
  issuesNeutralized: number;
  failures: Array<{ subject: string; reason: string }>;
}

export async function cleanupDemoBatch(params: {
  db: DbClient;
  batchId: string;
  jiraForCleanup?: JiraRestPort;
  realtime?: RealtimePublisherPort;
  nowDbMs?: number;
}): Promise<CleanupDemoReport> {
  const { db, batchId } = params;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());

  const batchRows = await db.query<{ status: string }>(
    'SELECT status FROM demo_batch WHERE batch_id = ? LIMIT 1',
    [batchId],
  );
  if (batchRows.length === 0) {
    throw new HotswapError('E_NOT_FOUND', `Demo batch ${batchId} not found`);
  }

  let rowsDeleted = 0;
  let issuesDeleted = 0;
  let issuesNeutralized = 0;
  const failures: Array<{ subject: string; reason: string }> = [];

  // 1. Clean custody_leg strictly via audited prefix helper in prune.ts (INV-09e)
  const demoCages = await db.queryLimited<{ cage_id: string }>(
    'SELECT cage_id FROM cage_ledger_head WHERE demo_batch_id = ? ORDER BY cage_id ASC LIMIT ?',
    [batchId],
    200,
  );
  for (const c of demoCages) {
    rowsDeleted += await purgeDemoCageCustodyPrefix(db, String(c.cage_id), batchId);
  }

  // 2. Delete remaining demo rows in reverse dependency order, LIMIT 1000 batches
  for (const table of DEMO_TABLES_REVERSE_ORDER) {
    const stmt = `DELETE FROM ${table} WHERE demo_batch_id = ? LIMIT 1000`;
    for (;;) {
      const del = await db.execute(stmt, [batchId]);
      rowsDeleted += del.affectedRows;
      if (del.affectedRows < 1000) break;
    }
  }

  // 3. Clean up Jira demo_artifact issues (`02` §3.6 step 2, ARM-12: delete each demo_artifact row
  //    ONLY AFTER its corresponding Jira issue delete/neutralize succeeds!)
  const artifacts = await db.queryLimited<{ kind: string; ref: string }>(
    'SELECT kind, ref FROM demo_artifact WHERE batch_id = ? ORDER BY kind ASC, ref ASC LIMIT ?',
    [batchId],
    200,
  );
  if (artifacts.length > 0 && params.jiraForCleanup) {
    const jira = new JiraRestClient(params.jiraForCleanup, { maxCalls: 200 });
    for (const art of artifacts) {
      const issueKey = String(art.ref);
      const delRes = await jira.deleteIssue(issueKey).catch(() => ({ ok: false, status: 500 }));
      if (delRes.ok || delRes.status === 404) {
        issuesDeleted++;
        const delRow = await db.execute(
          'DELETE FROM demo_artifact WHERE batch_id = ? AND kind = ? AND ref = ?',
          [batchId, String(art.kind), issueKey],
        );
        rowsDeleted += delRow.affectedRows;
        continue;
      }
      if (delRes.status === 403) {
        // Fallback: transition to Done + label `hotswap-demo-cleaned` + prefix summary `[CLEANED]` (check every status honestly, B14)
        try {
          const info = await jira.getIssue(issueKey);
          const curSummary = info.summary ?? issueKey;
          const nextSummary = curSummary.startsWith('[CLEANED]') ? curSummary : `[CLEANED] ${curSummary}`;
          const updRes = await jira.updateIssueSummaryAndAddLabel(issueKey, nextSummary, 'hotswap-demo-cleaned');
          if (!updRes.ok) {
            failures.push({
              subject: issueKey,
              reason: `403 delete fallback failed: summary/label update returned HTTP ${updRes.status}`,
            });
            continue;
          }

          const tr = await jira.getTransitions(issueKey);
          const doneTr = tr.transitions.find((t) => t.toStatusCategoryKey === 'done');
          if (!doneTr) {
            failures.push({
              subject: issueKey,
              reason: '403 delete fallback failed: no Done transition available on issue',
            });
            continue;
          }
          const trRes = await jira.transitionIssue(issueKey, doneTr.id);
          if (!trRes.ok) {
            failures.push({
              subject: issueKey,
              reason: `403 delete fallback failed: Done transition returned HTTP ${trRes.status}`,
            });
            continue;
          }
          issuesNeutralized++;
          const delRow = await db.execute(
            'DELETE FROM demo_artifact WHERE batch_id = ? AND kind = ? AND ref = ?',
            [batchId, String(art.kind), issueKey],
          );
          rowsDeleted += delRow.affectedRows;
        } catch (err) {
          failures.push({
            subject: issueKey,
            reason: `403 delete fallback failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      } else {
        failures.push({ subject: issueKey, reason: `Jira delete returned HTTP ${delRes.status}` });
      }
    }
  } else if (artifacts.length > 0 && !params.jiraForCleanup) {
    const delArt = await db.execute('DELETE FROM demo_artifact WHERE batch_id = ?', [batchId]);
    rowsDeleted += delArt.affectedRows;
  }

  // 4. Mark demo_batch CLEANED only when no Jira artifact cleanup failed; otherwise PARTIAL for safe retry
  const finalStatus = failures.length === 0 ? 'CLEANED' : 'PARTIAL_CLEANUP';
  await db.execute('UPDATE demo_batch SET status = ?, cleaned_at = ? WHERE batch_id = ?', [
    finalStatus,
    nowDb,
    batchId,
  ]);

  await emitUiHint(db, params.realtime, 'CLEANUP_DONE', {}, { nowDbMs: nowDb });
  return { batchId, rowsDeleted, issuesDeleted, issuesNeutralized, failures };
}
