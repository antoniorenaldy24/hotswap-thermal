/**
 * Nightly `JSDCLOUD-6988` Detective Sweep & Integrity Auditor (`nightly-detective`, `06` §7.3,
 * `T-WF-05..08`, `T-CUS-16..17`, F-17).
 *
 * Also invoked synchronously by the Admin "Run detective sweep now" button.
 * Executes all 7 integrity audits:
 *   1. Bounded JQL validator bypass detection (JSM approvals, Automation rules, bulk changes, admin `hotswap-override`).
 *      NEVER auto-reopens Jira issues; posts `asApp` comment + raises `VALIDATOR_BYPASS` / `OVERRIDE_USED`.
 *   2. `hotswap_dcim` property tamper detection (`PROPERTY_TAMPER`) + automatic repair via `publishPropertiesForIssue`.
 *   3. Seam-anchored per-cage chain verification (`C2-P5`, hashing `LP(channel)`) -> `CHAIN_BREAK` / `SIG_INVALID`.
 *   4. Per-serial global walk continuity (`INV-09c`, `C1-P5`) across ALL shards -> `CHAIN_BREAK{kind:'WALK'}`.
 *   5. Projection drift (`topo_slot.installed_sn` vs ledger `serial_unit`, `PROJECTION_DRIFT`) + auto-repair from ledger.
 *   6. Job-domain overlap (`DOMAIN_OVERLAP`).
 *   7. Nightly `EPOCH` seal generation per cage (`createEpochSealForCage`).
 */
import type { CustodyLegV1 } from '../contracts/custody';
import type { HotswapDcimHeaderV1, NetboxDeltaV1 } from '../contracts/netbox';
import {
  verifyCageChain,
  verifyGlobalWalkContinuity,
} from '../core/custodyCrypto';
import { rebuildProjectionsFromLedger } from '../core/projectionRebuilder';
import { canonicalizeJson } from '../core/jcs';
import { compareAscii, sha256Hex } from '../core/ports';
import { generateUlid, type PrngPort } from '../core/ulid';
import {
  HEADER_PROP_KEY,
  partitionDeltasIntoBoundedParts,
  publishPropertiesForIssue,
} from '../app/bridge/bridgeService';
import { createEpochSealForCage } from '../app/custody/custodyQueryService';
import { emitUiHint } from '../app/shared/hintEmitter';
import { closeVerifiedWave } from '../app/waves/waveCommitService';
import { DbClient } from '../db/client';
import {
  getCageLedgerHead,
  getCustodySeal,
  listAllCanonicalLegsForCage,
  listSigningKeys,
} from '../db/custodyRepo';
import { getAppConfig, openIntegrityFinding, setAppConfig } from '../db/securityRepo';
import { listSpareCages } from '../db/topoRepo';
import { getWaveByIssueKey, queryLatestOpenAssignments } from '../db/waveRepo';
import { createCryptoPrngPort, verifyEd25519 } from '../platform/crypto';
import { createAsAppJiraPort, type AsAppJiraPort } from '../platform/jira/asAppPort';
import { JiraRestClient } from '../platform/jira/routes';
import {
  createForgeKvsPort,
  createKvsSigner,
  type KvsPort,
  type KvsSignerPort,
} from '../platform/kvs';
import {
  createForgeRealtimeTransport,
  RealtimePublisher,
  type RealtimePublisherPort,
} from '../platform/realtime';

export interface DetectiveSweepDeps {
  db?: DbClient;
  jiraAsApp?: AsAppJiraPort;
  kvs?: KvsPort;
  signer?: KvsSignerPort;
  realtime?: RealtimePublisherPort;
  prng?: PrngPort;
  nowMs?: () => number;
  /** Weekly full sweep drops `AND updated >= "-26h"` while keeping `labels = "hotswap-wave"` bounded (S0-G12). */
  fullSweep?: boolean;
  /** Skip nightly EPOCH sealing when running an audit-only test. */
  skipEpochSeals?: boolean;
}

export const DETECTIVE_HEARTBEAT_CFG_KEY = 'detective.lastSuccessAt';
export const DETECTIVE_STALE_ALARM_MS = 26 * 3_600_000; // 26 h staleness alarm (`ARM-9`)

export interface DetectiveHealthStatus {
  lastSuccessAt: number | null;
  ageMs: number | null;
  stale: boolean;
  alarmMessage: string | null;
}

export async function getDetectiveHealthStatus(
  db: DbClient,
  nowMs?: number,
): Promise<DetectiveHealthStatus> {
  const now = nowMs ?? (await db.nowDbMs());
  const raw = await getAppConfig(db, DETECTIVE_HEARTBEAT_CFG_KEY);
  const lastSuccessAt = raw ? Number(raw) : null;
  if (!lastSuccessAt || !Number.isFinite(lastSuccessAt) || lastSuccessAt <= 0) {
    return {
      lastSuccessAt: null,
      ageMs: null,
      stale: true,
      alarmMessage: 'Detective sweep has never completed on this site.',
    };
  }
  const ageMs = Math.max(0, now - lastSuccessAt);
  const stale = ageMs > DETECTIVE_STALE_ALARM_MS;
  return {
    lastSuccessAt,
    ageMs,
    stale,
    alarmMessage: stale
      ? `Last successful detective sweep was ${Math.round(ageMs / 3_600_000)}h ago (> 26h threshold).`
      : null,
  };
}

export interface DetectiveSweepReport {
  ok: true;
  jqlIssuesChecked: number;
  wavesClosed: number;
  validatorBypasses: number;
  overridesRecorded: number;
  propertyTampersRepaired: number;
  cagesVerified: number;
  chainBreaks: number;
  sigInvalids: number;
  walkBreaks: number;
  projectionDriftsRepaired: number;
  ledgerRebuiltDriftsDetected: number;
  pendingRmasReconciled: number;
  domainOverlaps: number;
  epochSealsCreated: number;
}

async function computeExpectedBridgeHeaderSummary(
  db: DbClient,
  issueKey: string,
  nowDb: number,
  bridgeKeyId: string,
): Promise<{
  ackState: HotswapDcimHeaderV1['ackState'];
  pendingCount: number;
  deltaSeq: number;
  cageId: string;
  bundleParts: number;
  bundleSha256: string;
  onlyFreshUnpublishedPending: boolean;
} | null> {
  // Keyset-page ALL non-superseded deltas (matching bridgeService.ts so >2,000 deltas never truncate, M8)
  const rows: Array<{
    cage_id: string;
    slot_path: string;
    custody_seq: number;
    order_key: string;
    patch_json: string;
    ack_state: string;
    published_at: number;
    created_at: number;
  }> = [];
  let orderCursor: string | null = null;
  for (;;) {
    const page: typeof rows =
      orderCursor === null
        ? await db.queryLimited(
            "SELECT cage_id, slot_path, custody_seq, order_key, patch_json, ack_state, published_at, created_at FROM netbox_delta WHERE jira_issue_key = ? AND ack_state <> 'SUPERSEDED' ORDER BY order_key DESC LIMIT ?",
            [issueKey],
            1000,
          )
        : await db.queryLimited(
            "SELECT cage_id, slot_path, custody_seq, order_key, patch_json, ack_state, published_at, created_at FROM netbox_delta WHERE jira_issue_key = ? AND ack_state <> 'SUPERSEDED' AND order_key < ? ORDER BY order_key DESC LIMIT ?",
            [issueKey, orderCursor],
            1000,
          );
    rows.push(...page);
    if (page.length < 1000) break;
    orderCursor = String(page[page.length - 1]!.order_key);
  }
  if (rows.length === 0) return null;

  const liveBySlot = new Map<string, (typeof rows)[number]>();
  let hasRejected = false;
  let hasPendingOrPublished = false;
  let hasAcked = false;
  let maxSeq = 0;
  let primaryCage = 'SPC-Z';
  let primaryCageSet = false;
  let hasPublishedOrOldPending = false;

  for (const r of rows) {
    if (Number(r.custody_seq) > maxSeq) maxSeq = Number(r.custody_seq);
    if (!primaryCageSet) {
      primaryCage = String(r.cage_id);
      primaryCageSet = true;
    }
    if (r.ack_state === 'REJECTED') {
      hasRejected = true;
      hasPublishedOrOldPending = true;
    } else if (r.ack_state === 'PENDING' || r.ack_state === 'PUBLISHED') {
      hasPendingOrPublished = true;
      if (Number(r.published_at) > 0 || nowDb - Number(r.created_at) >= 60_000) {
        hasPublishedOrOldPending = true;
      }
      if (!liveBySlot.has(String(r.slot_path))) {
        liveBySlot.set(String(r.slot_path), r);
      }
    } else if (r.ack_state === 'ACKED') {
      hasAcked = true;
      hasPublishedOrOldPending = true;
    }
  }

  const liveRows = [...liveBySlot.values()].sort(
    (a, b) => Number(a.custody_seq) - Number(b.custody_seq) || compareAscii(String(a.order_key), String(b.order_key)),
  );
  const parsedDeltas: NetboxDeltaV1[] = liveRows.map((r) => JSON.parse(String(r.patch_json)) as NetboxDeltaV1);
  const { includedDeltas, partsOfDeltas } = partitionDeltasIntoBoundedParts({
    issueKey,
    cageId: primaryCage,
    deltas: parsedDeltas,
    keyId: bridgeKeyId,
  });
  const bundleSha256 = sha256Hex(canonicalizeJson(includedDeltas));

  const ackState: HotswapDcimHeaderV1['ackState'] = hasRejected
    ? 'REJECTED'
    : hasPendingOrPublished
      ? 'PENDING'
      : hasAcked
        ? 'ACKED'
        : 'NONE';

  return {
    ackState,
    pendingCount: liveBySlot.size,
    deltaSeq: maxSeq,
    cageId: primaryCage,
    bundleParts: partsOfDeltas.length,
    bundleSha256,
    onlyFreshUnpublishedPending: hasPendingOrPublished && !hasPublishedOrOldPending,
  };
}

export async function runDetectiveSweep(
  deps?: DetectiveSweepDeps,
): Promise<DetectiveSweepReport> {
  const nowMs = deps?.nowMs ?? (() => Date.now());
  const prng = deps?.prng ?? createCryptoPrngPort();
  const db = deps?.db ?? new DbClient({ clock: { nowMs }, deadlineMs: 600_000 });
  const kvs = deps?.kvs ?? createForgeKvsPort();
  const jiraAsApp = deps?.jiraAsApp ?? createAsAppJiraPort();
  const signer = deps?.signer ?? createKvsSigner(kvs);
  const realtime =
    deps?.realtime ?? new RealtimePublisher(createForgeRealtimeTransport(), nowMs);
  const jira = new JiraRestClient(jiraAsApp, { maxCalls: 250 });

  const nowDb = await db.nowDbMs();
  const detectiveOwner = generateUlid({ nowMs: () => nowDb }, prng);

  const report: DetectiveSweepReport = {
    ok: true,
    jqlIssuesChecked: 0,
    wavesClosed: 0,
    validatorBypasses: 0,
    overridesRecorded: 0,
    propertyTampersRepaired: 0,
    cagesVerified: 0,
    chainBreaks: 0,
    sigInvalids: 0,
    walkBreaks: 0,
    projectionDriftsRepaired: 0,
    ledgerRebuiltDriftsDetected: 0,
    pendingRmasReconciled: 0,
    domainOverlaps: 0,
    epochSealsCreated: 0,
  };

  let emittedIntegrityHint = false;

  // 1. Bounded JQL validator bypass detection (`JSDCLOUD-6988`, `06` §7.3 steps 1–3)
  const jql = deps?.fullSweep
    ? 'labels = "hotswap-wave" AND statusCategory = Done'
    : 'labels = "hotswap-wave" AND statusCategory = Done AND updated >= "-26h"';

  let nextPageToken: string | undefined;
  for (let pageNo = 0; pageNo < 20; pageNo++) {
    const searchRes = await jira.searchIssuesJql(jql, 100, nextPageToken).catch(() => ({
      ok: false as const,
      status: 500,
      issues: [] as Array<{ key: string; labels: string[]; statusCategoryKey?: string }>,
      nextPageToken: undefined,
    }));
    if (!searchRes.ok) break;

    for (const issue of searchRes.issues) {
      report.jqlIssuesChecked++;
      const wave = await getWaveByIssueKey(db, issue.key);
      if (!wave) continue;
      if (wave.status === 'CLOSED') continue;

      const open = await queryLatestOpenAssignments(db, String(wave.wave_id));

      // Legitimate `VERIFIED -> CLOSED` handoff when detective observes Jira issue in Done (`02` §3.3.4)
      if (wave.status === 'VERIFIED' && open.length === 0) {
        const closedRes = await closeVerifiedWave(
          { db, realtime, prng },
          { waveId: String(wave.wave_id), nowDbMs: nowDb },
        );
        if (closedRes.closed) {
          report.wavesClosed++;
        }
        continue;
      }

      const hasOverride = issue.labels.includes('hotswap-override');

      if (hasOverride) {
        const res = await openIntegrityFinding(db, {
          findingId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'OVERRIDE_USED',
          subjectRef: issue.key,
          severity: 'MEDIUM',
          detailsJson: JSON.stringify({
            waveId: wave.wave_id,
            waveStatus: wave.status,
            openSlots: open.map((o) => `${o.slot_path}:${o.scan_state}`),
          }),
          demoBatchId: wave.demo_batch_id,
          nowDbMs: nowDb,
        });
        if (res.opened) {
          report.overridesRecorded++;
          emittedIntegrityHint = true;
        }
      } else {
        const res = await openIntegrityFinding(db, {
          findingId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'VALIDATOR_BYPASS',
          subjectRef: issue.key,
          severity: 'HIGH',
          detailsJson: JSON.stringify({
            waveId: wave.wave_id,
            waveStatus: wave.status,
            openSlots: open.map((o) => ({
              slotPath: o.slot_path,
              attempt: o.attempt,
              scanState: o.scan_state,
            })),
          }),
          demoBatchId: wave.demo_batch_id,
          nowDbMs: nowDb,
        });
        if (res.opened) {
          report.validatorBypasses++;
          emittedIntegrityHint = true;
          const summaryList =
            open.length > 0
              ? open.map((o) => `${o.slot_path} (${o.scan_state})`).join(', ')
              : `wave status is ${wave.status}`;
          // Post asApp comment without auto-reopening (`06` §7.3 step 2)
          await jira
            .addComment(
              issue.key,
              `HOTSWAP Detective Audit: This wave issue moved to Done while wave ${wave.wave_id} remained ${wave.status}. Unverified assignments: ${summaryList}. The wave remains ACTIVE in HOTSWAP and can still complete scans late.`,
            )
            .catch(() => undefined);
        }
      }
    }

    if (!searchRes.nextPageToken) break;
    nextPageToken = searchRes.nextPageToken;
  }

  // 2. `hotswap_dcim` property tamper check & repair (`06` §7.3 step 4a)
  const bridgeIssuesToCheck = new Set<string>();
  const allCages = await listSpareCages(db, 200);
  for (const c of allCages) {
    if (c.bridge_issue_key) bridgeIssuesToCheck.add(String(c.bridge_issue_key));
  }
  const waveIssues = await db.queryLimited<{ jira_issue_key: string }>(
    "SELECT DISTINCT jira_issue_key FROM netbox_delta WHERE jira_issue_key IS NOT NULL AND ack_state IN ('PENDING', 'PUBLISHED', 'REJECTED', 'ACKED') LIMIT ?",
    [],
    200,
  );
  for (const wi of waveIssues) {
    bridgeIssuesToCheck.add(String(wi.jira_issue_key));
  }

  const probeBridgeSig = await signer.signNetboxBundle(sha256Hex('[]')).catch(() => null);
  const activeBridgeKeyId = probeBridgeSig?.keyId ?? 'brg-0000000000';

  for (const issueKey of [...bridgeIssuesToCheck].sort(compareAscii)) {
    const expected = await computeExpectedBridgeHeaderSummary(db, issueKey, nowDb, activeBridgeKeyId);
    if (!expected) continue;
    const actualProp = await jira.getIssueProperty<HotswapDcimHeaderV1>(issueKey, HEADER_PROP_KEY).catch(() => ({
      ok: false,
      status: 404,
      value: undefined,
    }));
    const actual = actualProp.ok ? actualProp.value : undefined;
    // Do not falsely flag brand-new unpublished deltas (< 60 s) awaiting coalesced PUBLISH_PROPERTIES
    if (!actual && expected.onlyFreshUnpublishedPending) continue;
    const tampered =
      !actual ||
      actual.ackState !== expected.ackState ||
      Number(actual.pendingCount) !== expected.pendingCount ||
      Number(actual.deltaSeq) !== expected.deltaSeq ||
      String(actual.cageId) !== expected.cageId ||
      Number(actual.bundleParts) !== expected.bundleParts ||
      String(actual.bundleSha256) !== expected.bundleSha256;

    if (tampered) {
      await openIntegrityFinding(db, {
        findingId: generateUlid({ nowMs: () => nowDb }, prng),
        kind: 'PROPERTY_TAMPER',
        subjectRef: issueKey,
        severity: 'HIGH',
        detailsJson: JSON.stringify({ expected, actual: actual ?? null }),
        nowDbMs: nowDb,
      });
      emittedIntegrityHint = true;
      try {
        await publishPropertiesForIssue({
          db,
          jiraPort: jiraAsApp,
          signer,
          issueKey,
          workerOwnerId: detectiveOwner,
          nowDbMs: nowDb,
        });
        report.propertyTampersRepaired++;
      } catch {
        // Best-effort repair; finding remains open for retry on next sweep
      }
    }
  }

  // 3. Seam-anchored chain verification per cage (`C2-P5`, `06` §7.3 step 4b)
  const signingKeys = await listSigningKeys(db, 'CUSTODY');
  const pubKeyMap = new Map(signingKeys.map((k) => [String(k.key_id), String(k.public_key_b64)]));

  const heads = await db.queryLimited<{ cage_id: string }>(
    'SELECT cage_id FROM cage_ledger_head ORDER BY cage_id ASC LIMIT ?',
    [],
    200,
  );

  const allRetainedCanonicalLegs: CustodyLegV1[] = [];
  const prunedCages = new Set<string>();

  for (const hRow of heads) {
    const cageId = String(hRow.cage_id);
    const head = await getCageLedgerHead(db, cageId);
    if (!head) continue;
    report.cagesVerified++;
    if (head.pruned_through_seq > 0) prunedCages.add(cageId);

    const { legs } = await listAllCanonicalLegsForCage(db, cageId, head.pruned_through_seq, head.seq);
    allRetainedCanonicalLegs.push(...legs);

    const anchorSeal = head.pruned_seal_id ? await getCustodySeal(db, head.pruned_seal_id) : null;
    const vRes = verifyCageChain({
      head: {
        cageId: head.cage_id,
        seq: head.seq,
        headHash: head.head_hash,
        headIntentId: head.head_intent_id,
        prunedThroughSeq: head.pruned_through_seq,
        prunedAnchorHash: head.pruned_anchor_hash,
        prunedSealId: head.pruned_seal_id,
        signedRootB64: head.signed_root_b64,
        sigKeyId: head.sig_key_id,
      },
      legs,
      prunedSeal: anchorSeal,
      publicKeysById: pubKeyMap,
      verifyPort: { ed25519Verify: verifyEd25519 },
    });

    if (!vRes.ok) {
      const onlySigInvalid =
        vRes.issues.length > 0 && vRes.issues.every((iss) => iss.kind === 'SIG_INVALID');
      if (onlySigInvalid) {
        report.sigInvalids++;
        emittedIntegrityHint = true;
        await openIntegrityFinding(db, {
          findingId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'SIG_INVALID',
          subjectRef: cageId,
          severity: 'CRITICAL',
          detailsJson: JSON.stringify({
            cageId,
            seq: head.seq,
            sigKeyId: head.sig_key_id,
            seam: vRes.issues.some((i) => i.seam),
            reason: vRes.issues[0]?.reason ?? 'Ed25519 signature invalid',
          }),
          nowDbMs: nowDb,
        });
      } else {
        const primary = vRes.issues.find((i) => i.kind !== 'SIG_INVALID') ?? vRes.issues[0];
        report.chainBreaks++;
        emittedIntegrityHint = true;
        await openIntegrityFinding(db, {
          findingId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'CHAIN_BREAK',
          subjectRef: cageId,
          severity: 'CRITICAL',
          detailsJson: JSON.stringify({
            cageId,
            seam: vRes.issues.some((i) => i.seam),
            brokenAtSeq: primary?.seq ?? null,
            brokenAtLeg: primary?.leg ?? null,
            reason: primary?.reason ?? 'chain verification failed',
          }),
          nowDbMs: nowDb,
        });
      }
    } else if (vRes.rootSignatureStatus === 'INVALID') {
      report.sigInvalids++;
      emittedIntegrityHint = true;
      await openIntegrityFinding(db, {
        findingId: generateUlid({ nowMs: () => nowDb }, prng),
        kind: 'SIG_INVALID',
        subjectRef: cageId,
        severity: 'CRITICAL',
        detailsJson: JSON.stringify({
          cageId,
          seq: head.seq,
          sigKeyId: head.sig_key_id,
          reason: 'Ed25519 root signature invalid',
        }),
        nowDbMs: nowDb,
      });
    }
  }

  // 4. Per-serial global walk continuity across ALL shards (`INV-09c`, `C1-P5`, `06` §7.3 step 4c)
  const serialLocMap = new Map<string, string>();
  let uCursor: string | null = null;
  for (;;) {
    const page: Array<{ serial: string; location_ref: string }> =
      uCursor === null
        ? await db.queryLimited(
            'SELECT serial, location_ref FROM serial_unit ORDER BY serial ASC LIMIT ?',
            [],
            5000,
          )
        : await db.queryLimited(
            'SELECT serial, location_ref FROM serial_unit WHERE serial > ? ORDER BY serial ASC LIMIT ?',
            [uCursor],
            5000,
          );
    for (const u of page) serialLocMap.set(String(u.serial), String(u.location_ref));
    if (page.length < 5000) break;
    uCursor = String(page[page.length - 1]!.serial);
  }

  if (allRetainedCanonicalLegs.length > 0) {
    const walkRes = verifyGlobalWalkContinuity(allRetainedCanonicalLegs, serialLocMap);
    if (!walkRes.ok) {
      for (const brk of walkRes.violations) {
        report.walkBreaks++;
        emittedIntegrityHint = true;
        await openIntegrityFinding(db, {
          findingId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'CHAIN_BREAK',
          subjectRef: `walk:${brk.serial}`,
          severity: 'CRITICAL',
          detailsJson: JSON.stringify({
            kind: 'WALK',
            prunedCages: [...prunedCages],
            ...brk,
          }),
          nowDbMs: nowDb,
        });
      }
    }
  }

  // 5. Projection drift (`topo_slot.installed_sn` vs ledger `serial_unit` + ARM-6 rebuilt ledger cross-check,
  //    ARM-9: NEVER overwrite in-flight slots with `claim_wave_id IS NOT NULL` or `slot_state = 'SWAP_IN_PROGRESS'`!)
  const rebuilt =
    allRetainedCanonicalLegs.length > 0 && prunedCages.size === 0
      ? rebuildProjectionsFromLedger(allRetainedCanonicalLegs)
      : null;

  if (rebuilt) {
    for (const [sn, proj] of rebuilt.serials) {
      const liveLoc = serialLocMap.get(sn) ?? null;
      if (liveLoc !== null && liveLoc !== proj.locationRef) {
        report.ledgerRebuiltDriftsDetected++;
        emittedIntegrityHint = true;
        await openIntegrityFinding(db, {
          findingId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'PROJECTION_DRIFT',
          subjectRef: `serial:${sn}`,
          severity: 'HIGH',
          detailsJson: JSON.stringify({
            serial: sn,
            rebuiltLoc: proj.locationRef,
            liveLoc,
            lastIntentId: proj.lastIntentId,
          }),
          nowDbMs: nowDb,
        });
      }
    }
  }

  // ARM-6: Reconcile any RMA case interrupted in `pending_target_state` after custody append committed
  const pendingRmas = await db.queryLimited<{
    rma_id: string;
    serial: string;
    state: string;
    pending_target_state: string;
    version: number;
  }>(
    'SELECT rma_id, serial, state, pending_target_state, version FROM rma_case WHERE pending_target_state IS NOT NULL LIMIT ?',
    [],
    100,
  );
  for (const pr of pendingRmas) {
    const liveLoc = serialLocMap.get(String(pr.serial)) ?? '';
    const target = String(pr.pending_target_state);
    const ledgerMatchesTarget =
      (target === 'SHIPPED' && liveLoc.startsWith('oem:')) ||
      (target === 'CLOSED_NTF' && liveLoc.startsWith('burnin:')) ||
      (target === 'CLOSED_RESTOCKED' && liveLoc.startsWith('cage:')) ||
      ((target === 'CLOSED_CREDIT' || target === 'CLOSED_SCRAPPED') && liveLoc === 'external:archive');
    if (ledgerMatchesTarget) {
      const isClosing = target.startsWith('CLOSED_');
      const rec = await db.execute(
        'UPDATE rma_case SET state = ?, pending_target_state = NULL, closed_at = COALESCE(?, closed_at), version = version + 1, updated_at = ? WHERE rma_id = ? AND version = ?',
        [target, isClosing ? nowDb : null, nowDb, String(pr.rma_id), Number(pr.version)],
      );
      if (rec.affectedRows === 1) report.pendingRmasReconciled++;
    }
  }

  const installedBySlot = new Map<string, string>();
  for (const [sn, loc] of serialLocMap) {
    if (loc.startsWith('slot:')) {
      installedBySlot.set(loc.slice(5), sn);
    }
  }
  let sCursor: string | null = null;
  for (;;) {
    const page: Array<{
      slot_path: string;
      installed_sn: string | null;
      slot_state: string;
      claim_wave_id: string | null;
      version: number;
    }> =
      sCursor === null
        ? await db.queryLimited(
            'SELECT slot_path, installed_sn, slot_state, claim_wave_id, version FROM topo_slot ORDER BY slot_path ASC LIMIT ?',
            [],
            5000,
          )
        : await db.queryLimited(
            'SELECT slot_path, installed_sn, slot_state, claim_wave_id, version FROM topo_slot WHERE slot_path > ? ORDER BY slot_path ASC LIMIT ?',
            [sCursor],
            5000,
          );
    for (const slot of page) {
      // ARM-9: NEVER overwrite in-flight swap slots or active wave claims!
      if (slot.slot_state === 'SWAP_IN_PROGRESS' || slot.claim_wave_id !== null) {
        continue;
      }
      const sp = String(slot.slot_path);
      const projected = slot.installed_sn ? String(slot.installed_sn) : null;
      const ledgerSn = installedBySlot.get(sp) ?? null;
      if (projected !== ledgerSn) {
        await openIntegrityFinding(db, {
          findingId: generateUlid({ nowMs: () => nowDb }, prng),
          kind: 'PROJECTION_DRIFT',
          subjectRef: sp,
          severity: 'HIGH',
          detailsJson: JSON.stringify({ slotPath: sp, projectedSn: projected, ledgerSn }),
          nowDbMs: nowDb,
        });
        await db.execute(
          "UPDATE topo_slot SET installed_sn = ?, version = version + 1, updated_at = ? WHERE slot_path = ? AND version = ? AND claim_wave_id IS NULL AND slot_state <> 'SWAP_IN_PROGRESS'",
          [ledgerSn, nowDb, sp, Number(slot.version)],
        );
        report.projectionDriftsRepaired++;
        emittedIntegrityHint = true;
      }
    }
    if (page.length < 5000) break;
    sCursor = String(page[page.length - 1]!.slot_path);
  }

  // 6. Job-domain overlap check (`DOMAIN_OVERLAP`, `06` §7.3 step 4e)
  const overlaps = await db.queryLimited<{ slot_path: string; cnt: number | string }>(
    'SELECT slot_path, COUNT(*) AS cnt FROM domain_member WHERE job_marker = 1 GROUP BY slot_path HAVING COUNT(*) > 1 LIMIT ?',
    [],
    200,
  );
  for (const ov of overlaps) {
    report.domainOverlaps++;
    emittedIntegrityHint = true;
    await openIntegrityFinding(db, {
      findingId: generateUlid({ nowMs: () => nowDb }, prng),
      kind: 'DOMAIN_OVERLAP',
      subjectRef: String(ov.slot_path),
      severity: 'MEDIUM',
      detailsJson: JSON.stringify({ slotPath: ov.slot_path, domainCount: Number(ov.cnt) }),
      nowDbMs: nowDb,
    });
  }

  // 7. Nightly `EPOCH` seals per cage (`06` §7.3 step 4f)
  if (!deps?.skipEpochSeals) {
    for (const hRow of heads) {
      const seal = await createEpochSealForCage(db, signer, {
        cageId: String(hRow.cage_id),
        prng,
        nowDbMs: nowDb,
      }).catch(() => null);
      if (seal) report.epochSealsCreated++;
    }
  }

  // Record detective heartbeat for 26 h freshness monitoring (`ARM-9`)
  await setAppConfig(db, DETECTIVE_HEARTBEAT_CFG_KEY, String(nowDb), 'system:detective', nowDb).catch(() => undefined);

  if (emittedIntegrityHint) {
    await emitUiHint(db, realtime, 'INTEGRITY_FINDING', {}, { nowDbMs: nowDb, prng });
  }

  return report;
}

/** Forge `nightly-detective` entrypoint (`manifest.yml`: `workers/detective.run`). */
export async function run(): Promise<DetectiveSweepReport> {
  return runDetectiveSweep();
}

/** Forge `weekly-detective` entrypoint (`ARM-9`, `manifest.yml`: `workers/detective.runWeeklyFull`). */
export async function runWeeklyFull(): Promise<DetectiveSweepReport> {
  return runDetectiveSweep({ fullSweep: true });
}
