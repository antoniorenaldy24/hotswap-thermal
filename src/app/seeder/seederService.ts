/**
 * Deterministic Demo World Seeder Service (`02` §3.6 S1–S13, INV-12, T-DEMO-01..06).
 *
 * Writes the pure `generateSeedWorld` output into SQL in bounded chunks (`<= 512 KiB` per statement):
 * - Enforces collision & single-active-batch guard (`assertDemoSeedSafe` -> `E_SEED_COLLISION`/`E_SEED_ACTIVE`).
 * - Initializes seeded `serial_unit.version = 1` at S5/S6 so first post-seed moves write `serialVersion = 2`
 *   matching S6 genesis legs (`serialVersion = 1`) for `INV-09c` `verifyGlobalWalkContinuity`.
 * - Optionally creates demo Jira artifacts (`hotswap-demo-<batch>`) when `jiraAsApp` is provided.
 */
import { HotswapError } from '../../contracts/errors';
import type { BlockMoveSpec } from '../../core/custodyCrypto';
import { shardOf } from '../../core/custody/shardRouter';
import { computeFaultDedupeHash } from '../../core/logParser';
import { compareAscii, sha256Hex } from '../../core/ports';
import { createXoshiro128StarStar } from '../../core/prng';
import { canonicalizeJson } from '../../core/jcs';
import {
  generateSeedWorld,
  HERO_LEMON_LINEAGE_ID,
  type SeedProfile,
} from '../../core/seederModel';
import { generateUlid, type PrngPort } from '../../core/ulid';
import {
  appendCustodyBlock,
  ASYNC_LEASE_MS,
  ensureCageLedgerHead,
  type CustodyRootSignerPort,
} from '../../db/append';
import { buildInPlaceholders, type DbClient } from '../../db/client';
import { insertSnapshot, insertSnapshotRowsBatch } from '../../db/driftRepo';
import { insertFaultEventIgnore } from '../../db/faultRepo';
import { insertSerialUnitsBatch, upsertLotHealth } from '../../db/inventoryRepo';
import { insertBurnInResult, insertRmaCase, upsertLineage } from '../../db/rmaRepo';
import { assertDemoSeedSafe } from '../../db/securityRepo';
import {
  insertCageEtasBatch,
  insertDomainMembersBatch,
  insertHostAliasesBatch,
  insertJobDomainsBatch,
  insertNodePciMapsBatch,
  insertTopoSlotsBatch,
  upsertChassisProfile,
  upsertSkuProfile,
  upsertSpareCage,
} from '../../db/topoRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import { JiraRestClient, type JiraRestPort } from '../../platform/jira/routes';
import type { RealtimePublisherPort } from '../../platform/realtime';
import { emitUiHint } from '../shared/hintEmitter';

export interface SeederServiceDeps {
  db: DbClient;
  signer?: CustodyRootSignerPort;
  jiraForArtifacts?: JiraRestPort;
  realtime?: RealtimePublisherPort;
  prng?: PrngPort;
  onProgress?: (progressPpm: number) => Promise<void>;
}

export interface SeedDemoResult {
  batchId: string;
  seed: number;
  profile: SeedProfile;
  worldDigest: string;
  slotsSeeded: number;
  serialsSeeded: number;
  cagesSeeded: number;
  faultsSeeded: number;
  jiraArtifactsCreated: string[];
  netboxSnapshotId: string;
  telemetrySnapshotId: string;
}

/**
 * ARM-12: Derives a deterministic 26-char Crockford Base32 ULID `batchId = H(seed, siteId)`
 * so interrupted seed retries reuse the exact same batch identifier cleanly.
 */
export function deriveDeterministicBatchId(seed: number, siteId: string): string {
  const digest = sha256Hex(`HOTSWAP-DEMO-BATCH-v1|${seed}|${siteId}`);
  const prngSeed = parseInt(digest.slice(0, 8), 16) >>> 0;
  const detPrng = createXoshiro128StarStar(prngSeed || 1);
  const stableTs = 1_700_000_000_000 + (parseInt(digest.slice(8, 16), 16) % 100_000_000);
  return generateUlid({ nowMs: () => stableTs }, detPrng);
}

/**
 * Executes the full S1–S13 deterministic seeder pipeline (`02` §3.6, T-DEMO-01..06).
 */
export async function seedDemoWorld(
  deps: SeederServiceDeps,
  params: {
    seed: number;
    profile: SeedProfile;
    opsProjectKey: string;
    actorAaid: string;
    siteId?: string;
    remoteHandsAaids?: readonly string[];
    nowDbMs?: number;
  },
): Promise<SeedDemoResult> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const halls = params.profile === 'L' ? ['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8'] : ['H1'];

  const batchId = params.siteId
    ? deriveDeterministicBatchId(params.seed, params.siteId)
    : generateUlid({ nowMs: () => nowDb }, prng);
  const world = generateSeedWorld({
    seed: params.seed,
    profile: params.profile,
    demoBatchId: batchId,
    nowMs: nowDb,
    opsProjectKey: params.opsProjectKey,
  });

  // Collision guard & single active batch guard across topo_slot, spare_cage, chassis_profile, sku_profile (`02` §3.6, INV-12, B14)
  await assertDemoSeedSafe(db, halls, {
    cageIds: world.cages.map((c) => c.cageId),
    chassisTypes: world.chassisProfiles.map((p) => p.chassisType),
    skuClasses: world.skuProfiles.map((p) => p.skuClass),
  });

  await db.execute(
    "INSERT INTO demo_batch (batch_id, seed, profile, status, created_by, created_at, cleaned_at, counts_json) VALUES (?, ?, ?, 'SEEDING', ?, ?, 0, ?)",
    [
      batchId,
      params.seed,
      params.profile,
      params.actorAaid,
      nowDb,
      JSON.stringify({ worldDigest: world.worldDigest, slots: world.slots.length, serials: world.serialUnits.length }),
    ],
  );

  const report = async (ppm: number) => {
    if (deps.onProgress) await deps.onProgress(ppm);
  };

  try {
    await report(100_000);
    // S1: Profiles, Cages & ETAs
  for (const cp of world.chassisProfiles) {
    await upsertChassisProfile(db, {
      chassis_type: cp.chassisType,
      gpus_per_node: cp.gpusPerNode,
      fru_blast_gpus: cp.fruBlastGpus,
      swap_min: cp.swapMin,
      cooling_class: cp.coolingClass,
      demo_batch_id: batchId,
    });
  }
  for (const sp of world.skuProfiles) {
    await upsertSkuProfile(db, {
      sku_class: sp.skuClass,
      lead_time_days: sp.leadTimeDays,
      expedite_cents: sp.expediteCents,
      expedite_eta_min: sp.expediteEtaMin,
      lambda_prior_fail: sp.lambdaPriorFail,
      lambda_prior_gpu_days: sp.lambdaPriorGpuDays,
      demo_batch_id: batchId,
    });
  }
  const rhJson = JSON.stringify(params.remoteHandsAaids ?? []);
  for (const cg of world.cages) {
    await upsertSpareCage(db, {
      cage_id: cg.cageId,
      site_code: cg.siteCode,
      hall: cg.hall,
      project_key: cg.projectKey,
      tech_cap_swaps: cg.techCapSwaps,
      labor_cents: cg.laborCents,
      remote_hands_aaids: rhJson,
      bridge_issue_key: null,
      demo_batch_id: batchId,
    });
  }
  await insertCageEtasBatch(
    db,
    world.etas.map((e) => ({
      cage_id: e.cageId,
      rack_path: e.rackPath,
      eta_min: e.etaMin,
      demo_batch_id: batchId,
    })),
  );

  await emitUiHint(db, deps.realtime, 'SEED_PROGRESS', { hall: 'H1' }, { nowDbMs: nowDb, batchKey: `seed:${batchId}`, prng });
  await report(200_000);

  // S2: Slots (512-row chunks)
  const slotHomeCages: Record<string, string> = {};
  const slotRows = world.slots.map((s) => {
    slotHomeCages[s.slotPath] = s.homeCageId;
    return {
      slot_id: generateUlid({ nowMs: () => nowDb }, prng),
      slot_path: s.slotPath,
      node_path: s.nodePath,
      rack_path: s.rackPath,
      hall: s.hall,
      row_code: s.rowCode,
      gpu_index: s.gpuIndex,
      chassis_type: s.chassisType,
      cooling_class: s.coolingClass,
      required_sku: s.requiredSku,
      compat_bits: s.compatBits,
      min_vbios_int: s.minVbiosInt,
      home_cage_id: s.homeCageId,
      installed_sn: s.installedSn,
      claim_wave_id: null,
      slot_state: s.slotState,
      bay_state: s.bayState,
      bay_cleared_at: s.bayClearedAt,
      bay_reason: s.bayReason,
      warn_until: 0,
      assets_object_id: null,
      version: 0,
      updated_at: nowDb,
      demo_batch_id: batchId,
    };
  });
  for (let i = 0; i < slotRows.length; i += 512) {
    await insertTopoSlotsBatch(db, slotRows.slice(i, i + 512));
  }

  // S3: PCI maps & host aliases
  await insertNodePciMapsBatch(
    db,
    world.pciMaps.map((p) => ({
      node_path: p.nodePath,
      pci_bus_id: p.pciBusId,
      gpu_index: p.gpuIndex,
      slot_path: p.slotPath,
      demo_batch_id: batchId,
    })),
  );
  await insertHostAliasesBatch(
    db,
    world.hostAliases.map((a) => ({
      hostname: a.hostname,
      node_path: a.nodePath,
      demo_batch_id: batchId,
    })),
  );

  // S4: Job domains & members
  await insertJobDomainsBatch(
    db,
    world.domains.map((d) => ({
      domain_id: d.domainId,
      domain_kind: d.domainKind,
      name: d.name,
      gpu_count: d.gpuCount,
      replica_gpus: d.replicaGpus,
      rate_cents_gpu_hr: d.rateCentsGpuHr,
      ckpt_interval_min: d.ckptIntervalMin,
      restart_min: d.restartMin,
      demo_batch_id: batchId,
    })),
  );
  await insertDomainMembersBatch(
    db,
    world.domainMembers.map((m) => ({
      domain_id: m.domainId,
      slot_path: m.slotPath,
      job_marker: m.jobMarker,
      demo_batch_id: batchId,
    })),
  );
  await report(400_000);

  // S5: Serial units (IMPORTANT: version = 1 matches S6 genesis legs serialVersion = 1 so first post-seed move writes serialVersion = 2 for INV-09c!)
  const serialShardMap = new Map<string, string>();
  const serialMovesByCage = new Map<string, BlockMoveSpec[]>();
  const serialNamesByCage = new Map<string, string[]>();

  const fallbackCage = world.cages.find((c) => c.cageId.endsWith('SPC-Z'))?.cageId ?? world.cages[0]?.cageId ?? 'SPC-Z';
  for (const u of world.serialUnits) {
    const move: BlockMoveSpec = {
      serial: u.serial,
      fromLoc: 'external:genesis',
      toLoc: u.locationRef,
      eventType: 'GENESIS',
      serialVersion: 1,
    };
    const cageId = shardOf([move], {
      homeCageOfSlot: (p) => slotHomeCages[p],
      lastCustodyRefOfSerial: () => `${fallbackCage}:0`,
    });
    serialShardMap.set(u.serial, cageId);
    const list = serialMovesByCage.get(cageId) ?? [];
    list.push(move);
    serialMovesByCage.set(cageId, list);
    const names = serialNamesByCage.get(cageId) ?? [];
    names.push(u.serial);
    serialNamesByCage.set(cageId, names);
  }

  await insertSerialUnitsBatch(
    db,
    world.serialUnits.map((u) => ({
      serial: u.serial,
      gpu_uuid: u.gpuUuid,
      sku_class: u.skuClass,
      lot_id: u.lotId,
      vbios_int: u.vbiosInt,
      cooling_class: u.coolingClass,
      compat_bits: u.compatBits,
      location_ref: u.locationRef,
      state: u.state,
      lineage_id: u.lineageId,
      generation: u.generation,
      ntf_count: u.ntfCount,
      card_suspect: 0,
      first_install_at: u.firstInstallAt,
      burn_in_started_at: 0,
      pending_intent: null,
      last_custody_ref: `${serialShardMap.get(u.serial) ?? 'SPC-Z'}:1`,
      assets_object_id: null,
      version: 1,
      updated_at: nowDb,
      demo_batch_id: batchId,
    })),
  );
  await report(580_000);

  // S6: Genesis blocks per cage (chunked A4 under async lease, one A5 per cage)
  for (const cageId of [...serialMovesByCage.keys()].sort(compareAscii)) {
    await ensureCageLedgerHead(db, cageId, batchId, nowDb);
    const moves = serialMovesByCage.get(cageId)!.sort((a, b) => compareAscii(a.serial, b.serial));
    const res = await appendCustodyBlock(
      db,
      {
        cageId,
        intentId: generateUlid({ nowMs: () => nowDb }, prng),
        channel: 'SEEDER',
        actorAaid: params.actorAaid,
        issueKey: null,
        waveId: null,
        moves,
        demoBatchId: batchId,
      },
      {
        signer: deps.signer,
        leaseMs: ASYNC_LEASE_MS,
        nowDbMs: nowDb,
        // Anchor S6 genesis legs to day -15 (after day -19 Hero Bad-Bay Serial A fault, before live dmesg drops!)
        blockCreatedAtMs: Math.max(1000, nowDb - 15 * 86_400_000),
      },
    );
    // Keep last_custody_ref exact if cage had prior seq
    if (res.seq !== 1) {
      const names = serialNamesByCage.get(cageId)!;
      for (let i = 0; i < names.length; i += 200) {
        const slice = names.slice(i, i + 200);
        await db.execute(
          `UPDATE serial_unit SET last_custody_ref = ? WHERE serial IN ${buildInPlaceholders(slice.length)}`,
          [`${cageId}:${res.seq}`, ...slice],
        );
      }
    }
  }
  await report(760_000);

  // S7: Fault history
  for (const f of world.faultEvents) {
    const dedupeHash = computeFaultDedupeHash({
      slotPath: f.slotPath,
      serial: f.serial,
      signalCode: f.signalCode,
      observedAtMs: f.observedAtMs,
    });
    await insertFaultEventIgnore(db, {
      dedupe_hash: dedupeHash,
      event_id: generateUlid({ nowMs: () => nowDb }, prng),
      slot_path: f.slotPath,
      serial: f.serial,
      gpu_uuid: null,
      signal_code: f.signalCode,
      xid_code: f.xidCode,
      fault_axis: f.axis,
      policy: f.policy,
      observed_at: f.observedAtMs,
      observed_src: 'ABSOLUTE',
      ingest_channel: 'SEEDER',
      raw_excerpt: f.rawExcerpt.slice(0, 255),
      reporter: params.actorAaid,
      applied_at: nowDb,
      demo_batch_id: batchId,
    });
  }

  // S8: Lot health posteriors (including quarantined LOT-H200-2609B)
  for (const lh of world.lotHealths) {
    await upsertLotHealth(db, {
      sku_class: lh.skuClass,
      lot_id: lh.lotId,
      n_eff: lh.nEff,
      k_fail: lh.kFail,
      p_mean_ppm: lh.pMeanPpm,
      p_lo_ppm: lh.pLoPpm,
      p_hi_ppm: lh.pHiPpm,
      status: lh.status,
      computed_at: nowDb,
      override_by: null,
      override_reason: null,
      demo_batch_id: batchId,
    });
  }

  // S9: Lineage, RMA cases & pre-staged bench FAIL for hero Lemon x2
  const lineageById = new Map<string, { rootSerial: string; maxGen: number; rmaCount: number }>();
  for (const u of world.serialUnits) {
    const cur = lineageById.get(u.lineageId);
    if (!cur) {
      lineageById.set(u.lineageId, { rootSerial: u.serial, maxGen: u.generation, rmaCount: 0 });
    } else {
      if (u.generation === 0) cur.rootSerial = u.serial;
      if (u.generation > cur.maxGen) cur.maxGen = u.generation;
    }
  }
  for (const rma of world.rmaCases) {
    const cur = lineageById.get(rma.lineageId);
    if (cur) cur.rmaCount++;
    await insertRmaCase(db, {
      rma_id: rma.rmaId,
      serial: rma.serial,
      lineage_id: rma.lineageId,
      state: rma.state,
      trigger_event_id: null,
      fault_axis: rma.faultAxis,
      oem_rma_ref: rma.oemRmaRef,
      jira_issue_key: null,
      replacement_serial: rma.replacementSerial,
      opened_at: rma.openedAtMs,
      updated_at: nowDb,
      closed_at: rma.closedAtMs,
      demo_batch_id: batchId,
    });
    if (rma.lineageId === HERO_LEMON_LINEAGE_ID && rma.state === 'OPEN_BENCH') {
      await insertBurnInResult(db, {
        result_id: generateUlid({ nowMs: () => nowDb }, prng),
        serial: rma.serial,
        rma_id: rma.rmaId,
        source: 'DCGMI_DIAG',
        level: 3,
        verdict: 'FAIL',
        details_json: JSON.stringify({ reason: 'Pre-staged XID 95 uncontained memory error' }),
        started_at: nowDb - 3_600_000,
        finished_at: nowDb,
        recorded_by: params.actorAaid,
        demo_batch_id: batchId,
      });
    }
  }
  for (const [lid, info] of lineageById) {
    if (info.rmaCount > 0 || lid === HERO_LEMON_LINEAGE_ID) {
      await upsertLineage(db, {
        lineage_id: lid,
        root_serial: info.rootSerial,
        generations: info.maxGen + 1,
        rma_count_365d: info.rmaCount,
        lemon_level: info.rmaCount >= 3 ? 3 : info.rmaCount >= 2 ? 2 : 0,
        escalation_pack_id: null,
        updated_at: nowDb,
        demo_batch_id: batchId,
      });
    }
  }

  // S10: NetBox & Telemetry snapshots
  const netboxSnapshotId = generateUlid({ nowMs: () => nowDb }, prng);
  await insertSnapshot(db, {
    snapshot_id: netboxSnapshotId,
    kind: 'NETBOX',
    source: 'SEEDER',
    status: 'READY',
    expected_chunks: 1,
    received_chunks: 1,
    row_count: world.netboxSnapshot.length,
    content_sha: sha256Hex(canonicalizeJson(world.netboxSnapshot)),
    coverage_json: null,
    created_at: nowDb,
    created_by: params.actorAaid,
    demo_batch_id: batchId,
  });
  await insertSnapshotRowsBatch(
    db,
    world.netboxSnapshot.map((r) => ({
      snapshot_id: netboxSnapshotId,
      slot_path: r.slotPath,
      serial: r.serial,
      ext_id: r.extId ?? null,
      ext_selector: r.extSelector ?? null,
      demo_batch_id: batchId,
    })),
  );

  const telemetrySnapshotId = generateUlid({ nowMs: () => nowDb }, prng);
  await insertSnapshot(db, {
    snapshot_id: telemetrySnapshotId,
    kind: 'TELEMETRY',
    source: 'SEEDER',
    status: 'READY',
    expected_chunks: 1,
    received_chunks: 1,
    row_count: world.telemetrySnapshot.length,
    content_sha: sha256Hex(canonicalizeJson(world.telemetrySnapshot)),
    coverage_json: JSON.stringify(world.telemetryCoveredNodes),
    created_at: nowDb,
    created_by: params.actorAaid,
    demo_batch_id: batchId,
  });
  await insertSnapshotRowsBatch(
    db,
    world.telemetrySnapshot.map((r) => ({
      snapshot_id: telemetrySnapshotId,
      slot_path: r.slotPath,
      serial: r.serial,
      ext_id: null,
      ext_selector: null,
      demo_batch_id: batchId,
    })),
  );
  await report(900_000);

  // S11: Optional Jira demo artifacts (5 bridge issues, 2 closed historical waves, 1 RMA issue)
  const jiraArtifactsCreated: string[] = [];
  if (deps.jiraForArtifacts) {
    const jira = new JiraRestClient(deps.jiraForArtifacts, { maxCalls: 25 });
    const demoLabel = `hotswap-demo-${batchId}`;
    const createDemoIssue = async (kind: string, summary: string, extraLabel: string): Promise<string | null> => {
      const res = await jira
        .createJiraIssue({
          projectKey: params.opsProjectKey,
          summary,
          labels: [demoLabel, extraLabel],
        })
        .catch(() => ({ ok: false as const, issueKey: undefined }));
      if (!res.ok || !res.issueKey) return null;
      await db.execute(
        'INSERT IGNORE INTO demo_artifact (batch_id, kind, ref) VALUES (?, ?, ?)',
        [batchId, kind, res.issueKey],
      );
      jiraArtifactsCreated.push(res.issueKey);
      return res.issueKey;
    };

    for (const cg of world.cages.slice(0, 5)) {
      const key = await createDemoIssue('BRIDGE_ISSUE', `HOTSWAP NetBox bridge — ${cg.cageId}`, 'hotswap-bridge');
      if (key) {
        await db.execute('UPDATE spare_cage SET bridge_issue_key = ?, version = version + 1 WHERE cage_id = ?', [
          key,
          cg.cageId,
        ]);
      }
    }
    await createDemoIssue('WAVE_ISSUE', 'HOTSWAP Historical Wave #1 (Demo)', 'hotswap-wave');
    await createDemoIssue('WAVE_ISSUE', 'HOTSWAP Historical Wave #2 (Demo)', 'hotswap-wave');
    await createDemoIssue('RMA_ISSUE', `HOTSWAP Lemon Lineage ${HERO_LEMON_LINEAGE_ID} RMA (Demo)`, 'hotswap-rma');
  }

  // S12–S13: Mark demo_batch ACTIVE (enforced by assertDemoSeedSafe!) and emit SEED_DONE
  await db.execute("UPDATE demo_batch SET status = 'ACTIVE' WHERE batch_id = ?", [batchId]);
  await emitUiHint(db, deps.realtime, 'SEED_DONE', { hall: 'H1' }, { nowDbMs: nowDb, prng });

  return {
    batchId,
    seed: params.seed,
    profile: params.profile,
    worldDigest: world.worldDigest,
    slotsSeeded: world.slots.length,
    serialsSeeded: world.serialUnits.length,
    cagesSeeded: world.cages.length,
    faultsSeeded: world.faultEvents.length,
    jiraArtifactsCreated,
    netboxSnapshotId,
    telemetrySnapshotId,
  };
  } catch (err) {
    await db
      .execute("UPDATE demo_batch SET status = 'FAILED' WHERE batch_id = ? AND status = 'SEEDING'", [batchId])
      .catch(() => undefined);
    throw err;
  }
}

export { HotswapError };
