/**
 * Inbound Jira Assets CMDB Topology Importer (`X4b`, `I-NS-2`).
 *
 * Allows real enterprise customers to build `topo_slot` and `spare_cage` rows directly
 * from existing Jira Service Management Assets objects via AQL (replacing Demo Seed!),
 * while preserving the hard invariant that the HOTSWAP cryptographic custody ledger remains
 * the sole source of truth for custody (`I-NS-2`). Gracefully hides/no-ops when JSM Assets
 * Premium is not available on the site.
 */
import { route } from '@forge/api';
import type { CoolingClass } from '../../contracts/enums';
import { SlotPathSchema } from '../../contracts/ids';
import { generateUlid, type PrngPort } from '../../core/ulid';
import type { DbClient } from '../../db/client';
import { insertTopoSlotsBatch, upsertSpareCage, type TopoSlotRow } from '../../db/topoRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { JiraRestPort } from '../../platform/jira/routes';
import { JiraRestClient } from '../../platform/jira/routes';

export interface AssetsObjectAttribute {
  objectTypeAttribute?: { name?: string };
  objectAttributeValues?: Array<{ value?: string; displayValue?: string }>;
}

export interface AssetsAqlObject {
  id?: string;
  objectKey?: string;
  label?: string;
  attributes?: AssetsObjectAttribute[];
}

export interface AssetsTopologyImportResult {
  ok: true;
  assetsAvailable: boolean;
  workspaceId: string | null;
  objectsScanned: number;
  slotsImported: number;
  cagesEnsured: number;
  skippedInvalid: number;
  note: string;
}

function readAttr(obj: AssetsAqlObject, names: readonly string[]): string | null {
  const lowerSet = new Set(names.map((n) => n.toLowerCase()));
  for (const attr of obj.attributes ?? []) {
    const nm = attr.objectTypeAttribute?.name?.toLowerCase();
    if (!nm || !lowerSet.has(nm)) continue;
    const val = attr.objectAttributeValues?.[0]?.value ?? attr.objectAttributeValues?.[0]?.displayValue;
    if (val && val.trim().length > 0) return val.trim();
  }
  return null;
}

/**
 * Reads GPU Server / Slot objects from Jira Assets via AQL (`POST /jsm/assets/workspace/{wid}/v1/object/aql`)
 * and idempotently builds `spare_cage` and `topo_slot` rows with `assets_object_id` populated (`X4b`).
 */
export async function importTopologyFromAssets(
  deps: {
    db: DbClient;
    jira: JiraRestPort;
    prng?: PrngPort;
  },
  params: {
    opsProjectKey: string;
    aqlQuery?: string;
    workspaceId?: string;
    maxResults?: number;
    nowDbMs?: number;
  },
): Promise<AssetsTopologyImportResult> {
  const { db } = deps;
  const nowDb = params.nowDbMs ?? (await db.nowDbMs());
  const prng = deps.prng ?? createCryptoPrngPort();
  const jiraClient = new JiraRestClient(deps.jira, { maxCalls: 6 });

  let workspaceId = params.workspaceId ?? null;
  if (!workspaceId) {
    const probe = await jiraClient.probeAssetsWorkspaces().catch(() => ({
      available: false,
      workspaceIds: [] as string[],
      status: 404,
    }));
    if (!probe.available || probe.workspaceIds.length === 0) {
      return {
        ok: true,
        assetsAvailable: false,
        workspaceId: null,
        objectsScanned: 0,
        slotsImported: 0,
        cagesEnsured: 0,
        skippedInvalid: 0,
        note: 'Jira Assets Premium workspace not detected on this site; Assets CMDB import gracefully hidden.',
      };
    }
    workspaceId = probe.workspaceIds[0]!;
  }

  const aql = params.aqlQuery ?? 'objectType IN ("GPU Slot", "GPU Server", "Server")';
  const maxResults = Math.min(500, Math.max(1, params.maxResults ?? 200));

  const res = await jiraClient.request(
    route`/jsm/assets/workspace/${workspaceId}/v1/object/aql?maxResults=${maxResults}`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ qlQuery: aql }),
    },
  );
  if (!res.ok) {
    return {
      ok: true,
      assetsAvailable: false,
      workspaceId,
      objectsScanned: 0,
      slotsImported: 0,
      cagesEnsured: 0,
      skippedInvalid: 0,
      note: `Assets AQL query returned HTTP ${res.status}; verify Assets permissions or objectType schema.`,
    };
  }

  const payload = (await res.json()) as { values?: AssetsAqlObject[]; objectEntries?: AssetsAqlObject[] };
  const objects = payload.values ?? payload.objectEntries ?? [];

  const cagesToEnsure = new Map<string, { hall: string }>();
  const slotsToInsert: TopoSlotRow[] = [];
  let skippedInvalid = 0;

  for (const obj of objects) {
    const rawPath = readAttr(obj, ['slot_path', 'slotPath', 'HOTSWAP Slot Path']) ?? obj.label ?? '';
    const parsedPath = SlotPathSchema.safeParse(rawPath);
    if (!parsedPath.success) {
      skippedInvalid++;
      continue;
    }
    const slotPath = parsedPath.data;
    const parts = slotPath.split('.');
    const hall = parts[0]!;
    const rowCode = parts[1]!;
    const rackPath = `${parts[0]}.${parts[1]}.${parts[2]}`;
    const nodePath = `${rackPath}.${parts[3]}`;
    const gpuIndex = Number(parts[4]!.slice(1));
    const homeCageId = readAttr(obj, ['home_cage_id', 'cage', 'Spare Cage']) ?? `SPC-${rowCode}`;
    const requiredSku = readAttr(obj, ['sku', 'sku_class', 'GPU Model']) ?? 'H100-SXM5-80G';
    const coolingRaw = readAttr(obj, ['cooling', 'cooling_class']) ?? 'LIQUID_CDU';
    const coolingClass: CoolingClass = coolingRaw.toUpperCase() === 'AIR' ? 'AIR' : 'LIQUID_CDU';
    const chassisType =
      readAttr(obj, ['chassis_type', 'Chassis']) ??
      (coolingClass === 'LIQUID_CDU' ? 'HGX-8x-LIQUID' : 'HGX-8x-AIR');

    cagesToEnsure.set(homeCageId, { hall });
    slotsToInsert.push({
      slot_id: generateUlid({ nowMs: () => nowDb }, prng),
      slot_path: slotPath,
      node_path: nodePath,
      rack_path: rackPath,
      hall,
      row_code: rowCode,
      gpu_index: Number.isFinite(gpuIndex) ? gpuIndex : 0,
      chassis_type: chassisType,
      cooling_class: coolingClass,
      required_sku: requiredSku,
      compat_bits: 0,
      min_vbios_int: 0,
      home_cage_id: homeCageId,
      installed_sn: null, // I-NS-2: Assets NEVER overwrites ledger custody truth!
      claim_wave_id: null,
      slot_state: 'HEALTHY',
      bay_state: 'OK',
      bay_cleared_at: 0,
      bay_reason: null,
      warn_until: 0,
      assets_object_id: obj.id ? String(obj.id) : (obj.objectKey ? String(obj.objectKey) : null),
      version: 0,
      updated_at: nowDb,
      demo_batch_id: null,
    });
  }

  for (const [cageId, meta] of cagesToEnsure) {
    await upsertSpareCage(db, {
      cage_id: cageId,
      site_code: 'ASSETS-CMDB',
      hall: meta.hall,
      project_key: params.opsProjectKey,
      tech_cap_swaps: 8,
      labor_cents: 15_000,
      remote_hands_aaids: '[]',
      bridge_issue_key: null,
      demo_batch_id: null,
    });
  }

  if (slotsToInsert.length > 0) {
    await insertTopoSlotsBatch(db, slotsToInsert);
  }

  return {
    ok: true,
    assetsAvailable: true,
    workspaceId,
    objectsScanned: objects.length,
    slotsImported: slotsToInsert.length,
    cagesEnsured: cagesToEnsure.size,
    skippedInvalid,
    note: `Imported ${slotsToInsert.length} topology slot(s) across ${cagesToEnsure.size} cage(s) from Assets workspace ${workspaceId} (custody truth remains strictly ledger-owned).`,
  };
}
