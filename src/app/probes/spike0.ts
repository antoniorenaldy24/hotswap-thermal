import { migrationRunner, sql, type UpdateQueryResponse } from '@forge/sql';
import { kvs } from '@forge/kvs';
import { publish } from '@forge/realtime';
import { webTrigger } from '@forge/api';
import { REALTIME_CHANNEL_FLEET } from '../../contracts';
import { route, type AsUserJiraPort } from '../../platform/jira/asUserPort';

export interface SpikeGateStatus {
  gate: string;
  ok: boolean;
  ms: number;
  details: Record<string, unknown>;
  error?: string;
}

async function runProbe(
  gate: string,
  fn: () => Promise<Record<string, unknown>>,
): Promise<SpikeGateStatus> {
  const t0 = Date.now();
  try {
    const details = await fn();
    return { gate, ok: true, ms: Math.max(0, Date.now() - t0), details };
  } catch (err) {
    return {
      gate,
      ok: false,
      ms: Math.max(0, Date.now() - t0),
      details: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Live Spike-0 diagnostic harness (`06` §9.2: S0-G02, S0-G06, S0-G08, S0-G10, S0-G12, S0-G13).
 * Invoked via `main-resolver.probeSpike0` from the browser UI using `@forge/bridge`.
 */
export async function runSpike0Probes(
  jiraAsUser: AsUserJiraPort,
  probeId: string,
): Promise<SpikeGateStatus[]> {
  const results: SpikeGateStatus[] = [];

  // S0-G02: Forge SQL NOW(3), INSERT IGNORE dup check, affectedRows, TiDB tuple-IN (B9), DELETE LIMIT, migrationRunner
  results.push(
    await runProbe('S0-G02:sql', async () => {
      const nowRes = await sql
        .prepare<{ nowDb: number }>('SELECT CAST(UNIX_TIMESTAMP(NOW(3))*1000 AS SIGNED) AS nowDb')
        .execute();
      await sql.executeDDL(
        'CREATE TABLE IF NOT EXISTS _s0_probe (k VARCHAR(64) PRIMARY KEY, v INT NOT NULL)',
      );
      const k1 = `p1_${probeId.slice(0, 12)}`;
      const k2 = `p2_${probeId.slice(0, 12)}`;
      const ins1 = await sql
        .prepare<UpdateQueryResponse>('INSERT IGNORE INTO _s0_probe (k, v) VALUES (?, ?), (?, ?)')
        .bindParams(k1, 1, k2, 1)
        .execute();
      const insDup = await sql
        .prepare<UpdateQueryResponse>('INSERT IGNORE INTO _s0_probe (k, v) VALUES (?, ?)')
        .bindParams(k1, 1)
        .execute();
      const tupleUpd = await sql
        .prepare<UpdateQueryResponse>(
          'UPDATE _s0_probe SET v = v + 1 WHERE (k, v) IN ((?, ?), (?, ?))',
        )
        .bindParams(k1, 1, k2, 1)
        .execute();
      const del = await sql
        .prepare<UpdateQueryResponse>('DELETE FROM _s0_probe WHERE k IN (?, ?) LIMIT 10')
        .bindParams(k1, k2)
        .execute();

      let migrationsApplied: string[];
      try {
        const list = await migrationRunner.list();
        migrationsApplied = list.map((m) => m.name);
      } catch {
        migrationsApplied = [];
      }

      const okSql =
        typeof nowRes.rows[0]?.nowDb === 'number' &&
        ins1.rows.affectedRows === 2 &&
        insDup.rows.affectedRows === 0 &&
        tupleUpd.rows.affectedRows === 2 &&
        del.rows.affectedRows === 2;

      if (!okSql) {
        throw new Error(
          `Unexpected SQL probe counts: ins1=${ins1.rows.affectedRows}, insDup=${insDup.rows.affectedRows}, tupleUpd=${tupleUpd.rows.affectedRows}, del=${del.rows.affectedRows}`,
        );
      }
      return {
        nowDb: nowRes.rows[0]?.nowDb ?? null,
        insertAffectedRows: ins1.rows.affectedRows,
        duplicateIgnoreAffectedRows: insDup.rows.affectedRows,
        tidbTupleInAffectedRows: tupleUpd.rows.affectedRows,
        deleteLimitAffectedRows: del.rows.affectedRows,
        migrationsApplied,
      };
    }),
  );

  // S0-G06: Static webtrigger URLs via webTrigger.getUrl
  results.push(
    await runProbe('S0-G06:webtriggers', async () => {
      const ingestUrl = await webTrigger.getUrl('telemetry-ingest-wt');
      const ackUrl = await webTrigger.getUrl('netbox-ack-wt');
      return {
        ingestUrlReady: ingestUrl.startsWith('https://'),
        ackUrlReady: ackUrl.startsWith('https://'),
        ingestHost: new URL(ingestUrl).host,
      };
    }),
  );

  // S0-G08: @forge/realtime publish (browser subscriber listens for matching probeId)
  results.push(
    await runProbe('S0-G08:realtime', async () => {
      const sentAt = Date.now();
      const res = await publish(REALTIME_CHANNEL_FLEET, {
        v: 1,
        type: 'JOB_PROGRESS',
        probeId,
        at: sentAt,
      });
      if (res.errors) {
        throw new Error(`Realtime publish error: ${JSON.stringify(res.errors)}`);
      }
      return {
        channel: REALTIME_CHANNEL_FLEET,
        probeId,
        eventId: res.eventId ?? null,
        sentAt,
      };
    }),
  );

  // S0-G10: @forge/llm list() + 1-line deterministic chat() verification
  results.push(
    await runProbe('S0-G10:llm', async () => {
      const { chat, list: listLlmModels } = await import(/* webpackMode: "eager" */ '@forge/llm');
      const modelList = await listLlmModels();
      const models = modelList.models ?? [];
      const active = models.filter((m) => m.status === 'active');
      const pref = ['sonnet', 'haiku', 'opus'] as const;
      const chosen =
        pref.map((cls) => active.find((m) => m.class === cls)).find(Boolean) ?? active[0];

      let chatOk = false;
      let finishReason: string | null = null;
      let sampleReply: string | null = null;
      if (chosen) {
        const resp = await chat({
          model: chosen.model,
          temperature: 0,
          max_completion_tokens: 32,
          messages: [
            { role: 'system', content: 'Reply with exactly: HOTSWAP_LLM_OK' },
            { role: 'user', content: 'Verify connectivity.' },
          ],
        });
        const first = resp.choices?.[0];
        finishReason = first?.finish_reason ?? null;
        const content = first?.message?.content;
        sampleReply =
          typeof content === 'string'
            ? content.slice(0, 64)
            : Array.isArray(content)
              ? content.map((p) => p.text).join('').slice(0, 64)
              : null;
        chatOk = Boolean(sampleReply && sampleReply.length > 0);
      }

      return {
        activeModelCount: active.length,
        activeModels: active.map((m) => ({ model: m.model, class: m.class })),
        selectedModel: chosen?.model ?? null,
        chatOk,
        finishReason,
        sampleReply,
      };
    }),
  );

  // S0-G12 & S0-G13: KVS secret + Enhanced JQL + JSM ServiceDesks & RequestTypes
  results.push(
    await runProbe('S0-G12:kvs-jql-jsm', async () => {
      const secretKey = `s0:probe:${probeId.slice(0, 12)}`;
      await kvs.setSecret(secretKey, 'verified-secret-ok');
      const readBack = await kvs.getSecret(secretKey);
      await kvs.deleteSecret(secretKey);

      const jqlRes = await jiraAsUser.requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jql: 'ORDER BY updated DESC', maxResults: 1 }),
      });

      const sdRes = await jiraAsUser.requestJira(route`/rest/servicedeskapi/servicedesk`);
      let serviceDesks: Array<{ id: string; projectKey: string; projectName: string }> = [];
      let itoRequestTypes: Array<{ id: string; name: string }> = [];

      if (sdRes.ok) {
        const sdJson = (await sdRes.json()) as {
          values?: Array<{ id: string; projectKey: string; projectName: string }>;
        };
        serviceDesks = (sdJson.values ?? []).map((d) => ({
          id: String(d.id),
          projectKey: String(d.projectKey),
          projectName: String(d.projectName),
        }));
        const target = serviceDesks.find((d) => d.projectKey === 'ITO') ?? serviceDesks[0];
        if (target) {
          const rtRes = await jiraAsUser.requestJira(
            route`/rest/servicedeskapi/servicedesk/${target.id}/requesttype`,
          );
          if (rtRes.ok) {
            const rtJson = (await rtRes.json()) as {
              values?: Array<{ id: string; name: string }>;
            };
            itoRequestTypes = (rtJson.values ?? []).slice(0, 6).map((r) => ({
              id: String(r.id),
              name: String(r.name),
            }));
          }
        }
      }

      if (readBack !== 'verified-secret-ok') {
        throw new Error('KVS secret round-trip mismatch');
      }
      return {
        kvsSecretOk: true,
        enhancedJqlStatus: jqlRes.status,
        jsmStatus: sdRes.status,
        serviceDeskCount: serviceDesks.length,
        serviceDesks: serviceDesks.slice(0, 8),
        sampleRequestTypes: itoRequestTypes,
      };
    }),
  );

  // S0-G12 (Assets coexistence discovery probe — optional, never fails core readiness)
  results.push(
    await runProbe('S0-G12:assets-discovery', async () => {
      const res = await jiraAsUser.requestJira(route`/rest/servicedeskapi/assets/workspace`);
      let workspaceCount = 0;
      if (res.ok) {
        const body = (await res.json()) as { values?: unknown[] };
        workspaceCount = Array.isArray(body.values) ? body.values.length : 0;
      }
      return {
        status: res.status,
        assetsAvailable: res.ok && workspaceCount > 0,
        workspaceCount,
      };
    }),
  );

  return results;
}
