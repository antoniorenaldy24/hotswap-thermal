/**
 * Jira Issue Panel (`jira:issuePanel` — `wave-custody-panel`, `05` §6.2, `UI-D7`, `UI-D8`, `T-UX-25..27`).
 *
 * Strictly code-split into `issue-panel-*.js` (`<= 60 KiB` gzipped), ZERO `vh` units,
 * light-safe theme via `view.theme.enable()`:
 * - On Wave issues: Wave summary, compact Guilloche Certificate Badge, assignment scan states,
 *   and Custody Mini-Timeline distinguishing hashed `PORTAL` vs `NOC_SIMULATED` channel badges.
 * - On RMA issues: RMA Lineage Concentric Rings SVG (`LineageRingsSvg`), clickable segment evidence,
 *   RMA cases table, and Lemon Escalation Pack sha256 + JSON export viewer.
 */
import { useEffect, useState } from 'preact/hooks';
import type { IssuePanelResponse } from '../../../shared/apiTypes';
import { invokeResolver } from '../../../shared/bridge';
import { CopyButton, JsonExportDialog } from '../../../shared/FallbackModals';
import { GuillocheSeal } from '../../../shared/GuillocheSeal';
import {
  LineageRingsSvg,
  type LineageRmaSummary,
  type LineageRingSegment,
  type LineageUnitSummary,
} from '../../../shared/LineageRingsSvg';

export interface IssuePanelProps {
  extension: Record<string, unknown>;
}

function extractIssueKey(extension: Record<string, unknown>): string | null {
  const issue = extension.issue as { key?: string } | undefined;
  return typeof issue?.key === 'string' && issue.key.length > 0 ? issue.key : null;
}

export default function IssuePanel({ extension }: IssuePanelProps) {
  const issueKey = extractIssueKey(extension);
  const [data, setData] = useState<IssuePanelResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedSeg, setSelectedSeg] = useState<LineageRingSegment | null>(null);
  const [packExport, setPackExport] = useState<{ title: string; filename: string; jsonText: string } | null>(null);
  const [loadingPack, setLoadingPack] = useState(false);

  useEffect(() => {
    if (!issueKey) return;
    let cancelled = false;
    invokeResolver<IssuePanelResponse>('getIssuePanelData', { issueKey })
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [issueKey]);

  const onViewEscalationPack = async (lineageId: string) => {
    setLoadingPack(true);
    try {
      const res = await invokeResolver<{
        sha256: string;
        bundleJson: string;
        lineageId: string;
      }>('getEscalationPack', { lineageId });
      setPackExport({
        title: `Lemon Escalation Pack — ${res.lineageId} (sha256 ${res.sha256.slice(0, 12)}…)`,
        filename: `escalation-${res.lineageId}.json`,
        jsonText: res.bundleJson,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingPack(false);
    }
  };

  if (!issueKey) {
    return (
      <div class="hs-panel-surface">
        <span class="hs-meta">HOTSWAP-THERMAL · No Jira issue context detected.</span>
      </div>
    );
  }

  if (error) {
    return (
      <div class="hs-panel-surface" role="alert">
        <span class="hs-meta" style={{ color: 'var(--hs-fault)' }}>
          {error}
        </span>
      </div>
    );
  }

  if (!data) {
    return (
      <div class="hs-panel-surface">
        <span class="hs-meta">Loading GPU swap wave &amp; custody state for {issueKey}…</span>
      </div>
    );
  }

  if (data.kind === 'NONE') {
    return (
      <div class="hs-panel-surface">
        <span class="hs-meta">{issueKey} is not bound to a HOTSWAP-THERMAL swap wave or RMA case.</span>
      </div>
    );
  }

  if (data.kind === 'RMA') {
    const cases = (data.rmaCases ?? []) as unknown as LineageRmaSummary[];
    const lineage = data.lineage ?? null;
    const units = (data.units ?? []) as unknown as LineageUnitSummary[];
    const pack = data.escalationPack ?? null;
    const lineageId = lineage
      ? String(lineage.lineage_id ?? '')
      : String((data.rmaCases?.[0] as Record<string, unknown> | undefined)?.lineage_id ?? '');
    const lemonLevel = lineage ? Number(lineage.lemon_level ?? 0) : 0;

    return (
      <section class="hs-panel-surface" aria-label="GPU RMA Lineage" data-testid="issue-panel-rma">
        <div class="hs-banner">
          <div>
            <div class="hs-meta">HOTSWAP RMA LINEAGE · {issueKey}</div>
            <div class="hs-mono" style={{ fontSize: '13px', fontWeight: 600 }}>
              {lineageId || 'Lineage'} · {cases.length} RMA Case(s)
              {lemonLevel >= 2 ? ` · LEMON ×${lemonLevel}` : ''}
            </div>
          </div>
          <span class={`hs-chip ${lemonLevel >= 2 ? 'hs-chip-fault' : 'hs-chip-opt'}`}>
            {lemonLevel >= 2 ? `LEMON ×${lemonLevel}` : 'CUSTODY TRACKED'}
          </span>
        </div>

        {lineageId && units.length > 0 && (
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <LineageRingsSvg
              lineageId={lineageId}
              lemonLevel={lemonLevel}
              units={units}
              rmaCases={cases}
              selectedSegmentId={selectedSeg?.id ?? null}
              onSelectSegment={(seg) => setSelectedSeg(seg)}
              size={190}
            />
            <div style={{ flex: 1, minInlineSize: '180px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {selectedSeg && (
                <div class="hs-portal-section" data-testid="issue-panel-seg-evidence">
                  <div class="hs-meta">
                    GEN {selectedSeg.generation} · {selectedSeg.phase}
                  </div>
                  <div class="hs-mono" style={{ fontSize: '11px' }}>
                    {selectedSeg.evidence}
                  </div>
                </div>
              )}

              {(pack || lemonLevel >= 2) && (
                <div class="hs-portal-section" data-testid="issue-panel-escalation-pack">
                  <div class="hs-meta">ESCALATION PACK</div>
                  {pack ? (
                    <div class="hs-mono" style={{ fontSize: '10px', wordBreak: 'break-all' }}>
                      sha256: {String(pack.sha256 ?? '')}
                    </div>
                  ) : (
                    <div class="hs-meta">Lemon ×{lemonLevel} threshold reached — ready to generate pack.</div>
                  )}
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    {pack && <CopyButton value={String(pack.sha256 ?? '')} label="Copy SHA" compact />}
                    <button
                      type="button"
                      class="hs-btn hs-btn-primary"
                      disabled={loadingPack}
                      onClick={() => void onViewEscalationPack(lineageId)}
                    >
                      {loadingPack ? 'Loading…' : pack ? 'View Escalation Pack' : 'Generate Escalation Pack'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        <table class="hs-table">
          <thead>
            <tr>
              <th scope="col">Serial</th>
              <th scope="col">Lineage</th>
              <th scope="col">State</th>
              <th scope="col">OEM Ref</th>
            </tr>
          </thead>
          <tbody>
            {(data.rmaCases ?? []).map((c, i) => (
              <tr key={i}>
                <td class="hs-mono">{String(c.serial ?? '')}</td>
                <td class="hs-mono">{String(c.lineage_id ?? '')}</td>
                <td class="hs-mono">{String(c.state ?? '')}</td>
                <td class="hs-mono">{String(c.oem_rma_ref ?? '—')}</td>
              </tr>
            ))}
          </tbody>
        </table>

        {packExport && (
          <JsonExportDialog
            open
            title={packExport.title}
            filename={packExport.filename}
            jsonText={packExport.jsonText}
            onClose={() => setPackExport(null)}
          />
        )}
      </section>
    );
  }

  const wave = data.wave ?? {};
  const assignments = data.assignments ?? [];
  const latestBySlot = new Map<string, Record<string, unknown>>();
  for (const a of assignments) {
    latestBySlot.set(String(a.slot_path ?? ''), a);
  }
  const latestAssignments = [...latestBySlot.values()];
  const legs = data.custodyLegs ?? [];
  const bridge = data.bridgeState;
  const sha = String(wave.cert_sha256 ?? '0'.repeat(64));
  const verifiedCount = latestAssignments.filter((a) => String(a.scan_state) === 'VERIFIED').length;

  return (
    <section class="hs-panel-surface" aria-label="GPU Swap Wave and Custody" data-testid="issue-panel-wave">
      <div class="hs-banner">
        <div>
          <div class="hs-meta">
            SWAP WAVE {String(wave.wave_id ?? '').slice(0, 12)} · {issueKey}
          </div>
          <div class="hs-mono" style={{ fontSize: '13px', fontWeight: 600 }}>
            {String(wave.status ?? 'ACTIVE')} · {verifiedCount}/{latestAssignments.length} VERIFIED
          </div>
          <div class="hs-meta">
            DUAL CERT: {Number(wave.cert_verified) === 1 ? 'VERIFIED (0 VIOLATIONS)' : 'PENDING'}
          </div>
        </div>
        <GuillocheSeal
          certSha256={sha}
          status={Number(wave.cert_verified) === 1 ? 'VERIFIED' : 'IDLE'}
          size="compact"
        />
      </div>

      {bridge && (
        <div
          class="hs-portal-section"
          style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}
          data-testid="issue-panel-bridge-state"
        >
          <span class="hs-meta">NETBOX BRIDGE STATE</span>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span
              class={`hs-chip ${
                bridge.ackState === 'ACKED'
                  ? 'hs-chip-ok'
                  : bridge.ackState === 'REJECTED'
                    ? 'hs-chip-fault'
                    : bridge.ackState === 'PENDING'
                      ? 'hs-chip-warn'
                      : ''
              }`}
            >
              {bridge.ackState}
            </span>
            <span class="hs-mono" style={{ fontSize: '11px', color: 'var(--hs-text-2)' }}>
              pending={bridge.pendingCount + bridge.publishedCount} · acked={bridge.ackedCount} · rejected=
              {bridge.rejectedCount}
            </span>
          </div>
        </div>
      )}

      <table class="hs-table">
        <thead>
          <tr>
            <th scope="col">Slot</th>
            <th scope="col">Cage</th>
            <th scope="col">Assigned Spare</th>
            <th scope="col">Scan State</th>
          </tr>
        </thead>
        <tbody>
          {assignments.map((a, i) => (
            <tr key={i}>
              <td class="hs-mono">{String(a.slot_path ?? '')}</td>
              <td class="hs-mono">{String(a.source_cage_id ?? 'OEM')}</td>
              <td class="hs-mono">{String(a.assigned_serial ?? 'EXPEDITE')}</td>
              <td>
                <span class={`hs-chip ${String(a.scan_state) === 'VERIFIED' ? 'hs-chip-ok' : ''}`}>
                  {String(a.scan_state ?? '')}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div class="hs-section">
        <div class="hs-meta" style={{ marginBottom: '6px' }}>
          CUSTODY MINI-TIMELINE ({legs.length} LEGS)
        </div>
        {legs.length === 0 ? (
          <div class="hs-meta">No custody blocks recorded yet.</div>
        ) : (
          <table class="hs-table">
            <thead>
              <tr>
                <th scope="col">Cage · Seq</th>
                <th scope="col">Event</th>
                <th scope="col">Serial · Δ</th>
                <th scope="col">Channel</th>
              </tr>
            </thead>
            <tbody>
              {legs.slice(0, 12).map((leg, idx) => {
                const ch = String(leg.channel ?? 'UI');
                const delta = Number(leg.delta ?? 0);
                return (
                  <tr key={idx}>
                    <td class="hs-mono">
                      {String(leg.cage_id ?? '')} #{String(leg.seq ?? '')}
                    </td>
                    <td class="hs-mono">{String(leg.event_type ?? '')}</td>
                    <td class="hs-mono">
                      {String(leg.serial ?? '')} ({delta >= 0 ? `+${delta}` : delta})
                    </td>
                    <td>
                      <span
                        class={`hs-chip ${
                          ch === 'NOC_SIMULATED' ? 'hs-chip-warn' : ch === 'PORTAL' ? 'hs-chip-ok' : ''
                        }`}
                      >
                        {ch}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
