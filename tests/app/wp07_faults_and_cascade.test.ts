import { describe, expect, it } from 'vitest';
import {
  ingestSignals,
  overrideLotQuarantine,
  parseLogDryRun,
  recomputeLotHealthAll,
  transitionBayHuman,
} from '../../src/app/faults/faultService';
import { runRandomCascadeAndPlan, verifyWaveCertificateFromDb } from '../../src/app/planning/wavePlanService';
import { seedDemoWorld } from '../../src/app/seeder/seederService';
import { HERO_BAD_BAY_SLOT, HERO_BAD_LOT_ID } from '../../src/core/seederModel';
import { DbClient } from '../../src/db/client';
import { getLotHealth } from '../../src/db/inventoryRepo';
import { getSlotByPath } from '../../src/db/topoRepo';
import { createTidbTestHarness } from '../db/tidbSqliteHarness';

describe('WP-07 Fault Ingest (P-FAULT), Bad-Bay, Lot Override, Dry-Run Redaction & Random Cascade', () => {
  it('ingests real dmesg (XID 79 + XID 13), triggers Hero Bad-Bay quarantine, keeps XID 13 inert, enforces human-only bay/lot clearance & runs unscripted cascade', async () => {
    const harness = createTidbTestHarness();
    const db = new DbClient({ driver: harness.driver });
    const nowDb = await db.nowDbMs();

    const seeded = await seedDemoWorld(
      { db },
      { seed: 20261222, profile: 'S', opsProjectKey: 'ITO', actorAaid: 'acc-admin', nowDbMs: nowDb },
    );

    // 1. Dry-run log parse with Stage-B cage redaction (SPC-B NOT in permittedCages -> slotPath redacted!)
    const ts1 = new Date(nowDb - 60_000).toISOString();
    const ts2 = new Date(nowDb - 55_000).toISOString();
    const heroDmesg = [
      `${ts1} h1-r12-n03 kernel: NVRM: Xid (PCI:0000:7b:00): 79, GPU has fallen off the bus.`,
      `${ts2} h1-r12-n03 kernel: NVRM: Xid (PCI:0000:7b:00): 13, Graphics Exception: ESR 0x405840=0x82040800`,
    ].join('\n');

    const redacted = await parseLogDryRun(db, {
      rawLog: heroDmesg,
      permittedCages: new Set(['SPC-A']),
      nowDbMs: nowDb,
    });
    expect(redacted.signals.length).toBe(2);
    expect(redacted.signals.every((s) => s.resolution.slotPath === undefined)).toBe(true);

    const visible = await parseLogDryRun(db, {
      rawLog: heroDmesg,
      permittedCages: new Set(['SPC-B']),
      nowDbMs: nowDb,
    });
    expect(visible.signals[0]?.resolution.slotPath).toBe(HERO_BAD_BAY_SLOT);

    // 2. P-FAULT ingestion on Hero Bad-Bay (day -19 serial A + today serial B -> D=2 -> bay QUARANTINED + headline!)
    const ingested = await ingestSignals(
      { db },
      {
        ingestChannel: 'LOG_DROP',
        reporter: 'acc-sre-1',
        rawLog: heroDmesg,
        demoBatchId: seeded.batchId,
        nowDbMs: nowDb,
      },
    );
    expect(ingested.persisted.length).toBe(2);
    expect(ingested.persisted.every((p) => p.dedupe === 'NEW')).toBe(true);
    expect(ingested.headlines.some((h) => h.includes("It's the slot, not the card"))).toBe(true);

    const slotAfter = await getSlotByPath(db, HERO_BAD_BAY_SLOT);
    expect(slotAfter?.slot_state).toBe('FAULTED');
    expect(slotAfter?.bay_state).toBe('QUARANTINED');

    // Duplicate replay deduplicates cleanly (P-FAULT idempotence)
    const replay = await ingestSignals(
      { db },
      {
        ingestChannel: 'LOG_DROP',
        reporter: 'acc-sre-1',
        rawLog: heroDmesg,
        demoBatchId: seeded.batchId,
        nowDbMs: nowDb,
      },
    );
    expect(replay.persisted.every((p) => p.dedupe === 'DUPLICATE')).toBe(true);

    // 3. Human bay lifecycle: QUARANTINED -> INSPECTION -> OK (requires checklist + >=20 char reason)
    await expect(
      transitionBayHuman(
        { db },
        {
          slotPath: HERO_BAD_BAY_SLOT,
          to: 'OK',
          actorAaid: 'acc-noc',
          hasEditIssues: true,
          hasAdminister: false,
          reason: 'attempt bypass without admin',
          nowDbMs: nowDb,
        },
      ),
    ).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });

    const toInsp = await transitionBayHuman(
      { db },
      {
        slotPath: HERO_BAD_BAY_SLOT,
        to: 'INSPECTION',
        actorAaid: 'acc-noc',
        hasEditIssues: true,
        hasAdminister: false,
        reason: 'Dispatching rack technician to inspect PCIe riser and power rail.',
        nowDbMs: nowDb,
      },
    );
    expect(toInsp).toEqual({ from: 'QUARANTINED', to: 'INSPECTION' });

    const toOk = await transitionBayHuman(
      { db },
      {
        slotPath: HERO_BAD_BAY_SLOT,
        to: 'OK',
        actorAaid: 'acc-noc',
        hasEditIssues: true,
        hasAdminister: false,
        checklist: { riserChecked: true, powerChecked: true, coolingChecked: true },
        reason: 'Replaced damaged PCIe riser cable and verified thermal airflow tolerances.',
        nowDbMs: nowDb,
      },
    );
    expect(toOk).toEqual({ from: 'INSPECTION', to: 'OK' });

    // 4. Sticky lot quarantine survives recomputeLotHealthAll, only ADMINISTER override releases it
    await recomputeLotHealthAll({ db }, { nowDbMs: nowDb, demoBatchId: seeded.batchId });
    const badLot = await getLotHealth(db, 'H200-SXM5-141G', HERO_BAD_LOT_ID);
    expect(badLot?.status).toBe('QUARANTINED');

    await expect(
      overrideLotQuarantine(
        { db },
        {
          skuClass: 'H200-SXM5-141G',
          lotId: HERO_BAD_LOT_ID,
          actorAaid: 'acc-noc',
          hasAdminister: false,
          reason: 'Not admin',
          nowDbMs: nowDb,
        },
      ),
    ).rejects.toMatchObject({ code: 'E_AUTHZ_FORBIDDEN' });

    const ov = await overrideLotQuarantine(
      { db },
      {
        skuClass: 'H200-SXM5-141G',
        lotId: HERO_BAD_LOT_ID,
        actorAaid: 'acc-admin',
        hasAdminister: true,
        reason: 'OEM verified reworked batch firmware and cleared lot for production spares.',
        nowDbMs: nowDb,
      },
    );
    expect(ov.status).toBe('RELEASED_OVERRIDE');

    // 5. Unscripted Random Cascade + auto-solve + independent L1/L2/L3 certificate verification
    const cascadeRun = await runRandomCascadeAndPlan(
      { db },
      { seed: 424242, count: 12, actorAaid: 'acc-noc', demoBatchId: seeded.batchId, nowDbMs: nowDb },
    );
    expect(cascadeRun.cascade.signals.length).toBe(12);
    expect(cascadeRun.plan.certificate.verified).toBe(true);

    const verified = await verifyWaveCertificateFromDb(db, cascadeRun.plan.waveId, nowDb);
    expect(verified.verified).toBe(true);
    expect(verified.l1).toBe(true);
    expect(verified.l2).toBe(true);
    expect(verified.l3).toBe(true);
    expect(verified.maxViolation).toBe(0);

    harness.close();
  });
});
