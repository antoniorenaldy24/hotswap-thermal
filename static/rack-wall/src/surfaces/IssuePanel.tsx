/**
 * Jira Issue Panel (`jira:issuePanel` — `wave-custody-panel`, `05` v2.2 §6.2, `UI-V2-11`, `UI-D7`, `UI-D8`, `T-UX-25..27`).
 *
 * Carbon Sheet Light upgrades:
 * - Ground `#FFFFFF` matching Jira issue view; zero outer boxes, spacing + 1px rules only.
 * - Strictly code-split (`<= 60 KiB` gzipped), ZERO `vh` units, ZERO JSX `style={{}}` props.
 * - Wave view: 56 px `GuillocheSeal size="compact"`, `Swap wave {issueKey}`, visible progress track,
 *   certified `Optimal ✓ Dual certificate verified` line, `nowrap` slot with cage on second line,
 *   clear `Showing {min} of {total} legs`, and quiet NetBox bridge status.
 * - RMA view: unboxed `LineageRingsSvg`, segment evidence, escalation pack, RMA table.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { IssuePanelResponse, PublishDossierResponse } from '../../../shared/apiTypes';
import { invokeResolver } from '../../../shared/bridge';
import { useCssVars } from '../../../shared/domStyle';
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

function formatStatusLabel(status: string): string {
  switch (status) {
    case 'ACTIVE':
      return 'Active';
    case 'PLANNED':
      return 'Planned';
    case 'COMMITTING':
      return 'Committing';
    case 'VERIFIED':
      return 'Verified';
    case 'CLOSED':
      return 'Closed';
    case 'CANCELLED':
      return 'Cancelled';
    default:
      return status;
  }
}

export default function IssuePanel({ extension }: IssuePanelProps) {
  const issueKey = extractIssueKey(extension);
  const [data, setData] = useState<IssuePanelResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedSeg, setSelectedSeg] = useState<LineageRingSegment | null>(null);
  const [packExport, setPackExport] = useState<{ title: string; filename: string; jsonText: string } | null>(null);
  const [loadingPack, setLoadingPack] = useState(false);
  const [publishingDossier, setPublishingDossier] = useState(false);
  const [dossierNotice, setDossierNotice] = useState<string | null>(null);
  const progressFillRef = useRef<HTMLDivElement>(null);

  const onPublishWaveDossier = async (waveId: string) => {
    setPublishingDossier(true);
    setDossierNotice(null);
    try {
      const probe = await invokeResolver<{ ok: boolean; available: boolean; spaces: Array<{ id: string }> }>(
        'probeConfluenceSpaces',
      ).catch(() => ({ ok: false, available: false, spaces: [] as Array<{ id: string }> }));
      const spaceId = probe.available ? probe.spaces[0]?.id : undefined;
      const res = await invokeResolver<PublishDossierResponse>('publishEvidenceDossier', {
        kind: 'POSTMORTEM_DOSSIER',
        waveId,
        ...(spaceId ? { spaceId, dryPreviewOnly: false } : { dryPreviewOnly: true }),
      });
      setDossierNotice(
        res.mode === 'PUBLISHED_CONFLUENCE'
          ? `Published Confluence evidence dossier (page ${res.pageId}, narration ${res.narrationSource}).`
          : `Confluence unavailable — generated grounded dossier preview (${res.narrationSource}).`,
      );
    } catch (err) {
      setDossierNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setPublishingDossier(false);
    }
  };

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

  const wave = data?.kind === 'WAVE' ? (data.wave ?? {}) : null;
  const assignments = data?.kind === 'WAVE' ? (data.assignments ?? []) : [];
  const latestBySlot = new Map<string, Record<string, unknown>>();
  for (const a of assignments) {
    latestBySlot.set(String(a.slot_path ?? ''), a);
  }
  const latestAssignments = [...latestBySlot.values()];
  const verifiedCount = latestAssignments.filter((a) => String(a.scan_state) === 'VERIFIED').length;
  const totalCount = latestAssignments.length;
  const progressPct = totalCount > 0 ? Math.round((verifiedCount / totalCount) * 1000) / 10 : 0;

  useCssVars(progressFillRef, { '--hs-pct': `${progressPct}%` });

  const onViewEscalationPack = async (lineageId: string) => {
    setLoadingPack(true);
    try {
      const res = await invokeResolver<{
        sha256: string;
        bundleJson: string;
        lineageId: string;
      }>('getEscalationPack', { lineageId });
      setPackExport({
        title: `Lemon escalation pack — ${res.lineageId} (sha256 ${res.sha256.slice(0, 12)}…)`,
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
        <span class="hs-meta">No Jira issue context detected.</span>
      </div>
    );
  }

  if (error) {
    return (
      <div class="hs-panel-surface" role="alert">
        <span class="hs-meta hs-text-fault">{error}</span>
      </div>
    );
  }

  if (!data) {
    return (
      <div class="hs-panel-surface">
        <span class="hs-meta">Loading GPU swap wave and custody state for {issueKey}…</span>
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
      <section class="hs-panel-surface" aria-label="GPU RMA lineage" data-testid="issue-panel-rma">
        <div class="hs-row-between hs-rule-bottom">
          <div class="hs-col-tight">
            <h2 class="hs-section-title">RMA lineage · {issueKey}</h2>
            <span class="hs-meta">
              {lineageId || 'Lineage'} · {cases.length} RMA case{cases.length === 1 ? '' : 's'}
              {lemonLevel >= 2 ? ` · Lemon ×${lemonLevel}` : ''}
            </span>
          </div>
          <span class={`hs-chip ${lemonLevel >= 2 ? 'hs-chip-fault' : ''}`}>
            {lemonLevel >= 2 ? `Lemon ×${lemonLevel}` : 'Custody tracked'}
          </span>
        </div>

        {lineageId && units.length > 0 && (
          <div class="hs-row-start hs-row-wrap">
            <LineageRingsSvg
              lineageId={lineageId}
              lemonLevel={lemonLevel}
              units={units}
              rmaCases={cases}
              selectedSegmentId={selectedSeg?.id ?? null}
              onSelectSegment={(seg) => setSelectedSeg(seg)}
              size={184}
            />
            <div class="hs-col hs-flex-1">
              {selectedSeg && (
                <div class="hs-col-tight hs-rule-bottom" data-testid="issue-panel-seg-evidence">
                  <span class="hs-label">
                    Gen {selectedSeg.generation} · {selectedSeg.phase}
                  </span>
                  <span class="hs-id">{selectedSeg.evidence}</span>
                </div>
              )}

              {(pack || lemonLevel >= 2) && (
                <div class="hs-col-tight" data-testid="issue-panel-escalation-pack">
                  <span class="hs-label">Escalation pack</span>
                  {pack ? (
                    <span class="hs-id hs-break-all">sha256 {String(pack.sha256 ?? '')}</span>
                  ) : (
                    <span class="hs-note">Lemon ×{lemonLevel} threshold reached — ready to generate pack.</span>
                  )}
                  <div class="hs-row-wrap hs-mt-1">
                    {pack && <CopyButton value={String(pack.sha256 ?? '')} label="Copy SHA" compact />}
                    <button
                      type="button"
                      class="hs-btn hs-btn-compact hs-btn-primary"
                      disabled={loadingPack}
                      onClick={() => void onViewEscalationPack(lineageId)}
                    >
                      {loadingPack ? 'Loading…' : pack ? 'View escalation pack' : 'Generate escalation pack'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        <div class="hs-scroll-x">
          <table class="hs-table hs-table-dense">
            <thead>
              <tr>
                <th scope="col">Serial</th>
                <th scope="col">Lineage</th>
                <th scope="col">State</th>
                <th scope="col">OEM ref</th>
              </tr>
            </thead>
            <tbody>
              {(data.rmaCases ?? []).map((c, i) => (
                <tr key={i}>
                  <td class="hs-id hs-nowrap">{String(c.serial ?? '')}</td>
                  <td class="hs-id hs-nowrap">{String(c.lineage_id ?? '')}</td>
                  <td class="hs-id hs-nowrap">{String(c.state ?? '')}</td>
                  <td class="hs-id">{String(c.oem_rma_ref ?? '—')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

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

  const legs = data.custodyLegs ?? [];
  const bridge = data.bridgeState;
  const sha = String(wave?.cert_sha256 ?? '0'.repeat(64));
  const certVerified = Number(wave?.cert_verified) === 1;
  const maxViol = Number(wave?.max_violation ?? 0);
  const shownLegs = legs.slice(0, 12);

  return (
    <section class="hs-panel-surface" aria-label="GPU swap wave and custody" data-testid="issue-panel-wave">
      <div class="hs-row-between hs-row-start hs-rule-bottom">
        <div class="hs-col-tight hs-flex-1">
          <h2 class="hs-section-title">Swap wave {issueKey}</h2>
          <span class="hs-meta">
            {formatStatusLabel(String(wave?.status ?? 'ACTIVE'))}. {verifiedCount} of {totalCount} swaps verified.
          </span>
          <span class={`hs-note ${certVerified ? 'hs-cert-accent' : ''}`}>
            {certVerified
              ? `Optimal ✓ Dual certificate verified, ${maxViol} violations · sha8 ${sha.slice(0, 8)}`
              : `Certificate pending · sha8 ${sha.slice(0, 8)}`}
          </span>
          <div
            class="hs-progress-track hs-mt-1"
            role="progressbar"
            aria-label="Wave verification progress"
            aria-valuemin={0}
            aria-valuemax={Math.max(1, totalCount)}
            aria-valuenow={verifiedCount}
          >
            <div ref={progressFillRef} class="hs-progress-fill" data-pct={progressPct} />
          </div>
        </div>
        <GuillocheSeal certSha256={sha} status={certVerified ? 'VERIFIED' : 'IDLE'} size="compact" />
      </div>

      <div class="hs-scroll-x">
        <table class="hs-table hs-table-dense">
          <thead>
            <tr>
              <th scope="col">Slot</th>
              <th scope="col">Assigned spare</th>
              <th scope="col">State</th>
            </tr>
          </thead>
          <tbody>
            {assignments.map((a, i) => {
              const st = String(a.scan_state ?? '');
              return (
                <tr key={i}>
                  <td class="hs-nowrap">
                    <span class="hs-id">{String(a.slot_path ?? '')}</span>
                    <span class="hs-table-sub">Cage {String(a.source_cage_id ?? 'OEM')}</span>
                  </td>
                  <td class="hs-id hs-nowrap">{String(a.assigned_serial ?? 'Expedite')}</td>
                  <td class="hs-nowrap">
                    <span
                      class={`hs-chip ${
                        st === 'VERIFIED'
                          ? 'hs-chip-ok'
                          : st === 'FAILED_DOA' || st === 'EXCEPTION'
                            ? 'hs-chip-fault'
                            : st === 'INSTALLED_SCANNED'
                              ? 'hs-chip-warn'
                              : ''
                      }`}
                    >
                      {st}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div class="hs-col-tight hs-rule-top">
        <div class="hs-row-between">
          <h3 class="hs-label hs-ink-1 hs-m-0">Custody</h3>
          <span class="hs-note">
            Showing {shownLegs.length} of {legs.length} legs
          </span>
        </div>
        {legs.length === 0 ? (
          <span class="hs-note">No custody blocks recorded yet.</span>
        ) : (
          <div class="hs-scroll-x">
            <table class="hs-table hs-table-dense">
              <thead>
                <tr>
                  <th scope="col">Cage · seq</th>
                  <th scope="col">Event</th>
                  <th scope="col">Serial · Δ</th>
                  <th scope="col">Channel</th>
                </tr>
              </thead>
              <tbody>
                {shownLegs.map((leg, idx) => {
                  const ch = String(leg.channel ?? 'UI');
                  const delta = Number(leg.delta ?? 0);
                  return (
                    <tr key={idx}>
                      <td class="hs-id hs-nowrap">
                        {String(leg.cage_id ?? '')} #{String(leg.seq ?? '')}
                      </td>
                      <td class="hs-id hs-nowrap">{String(leg.event_type ?? '')}</td>
                      <td class="hs-id hs-nowrap">
                        {String(leg.serial ?? '')} ({delta >= 0 ? `+${delta}` : delta})
                      </td>
                      <td class="hs-nowrap">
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
          </div>
        )}
      </div>

      {bridge && (
        <div class="hs-row-between hs-row-wrap hs-rule-top" data-testid="issue-panel-bridge-state">
          <span class="hs-label hs-ink-1">NetBox bridge</span>
          {bridge.totalCount === 0 ? (
            <span class="hs-note">Nothing pending.</span>
          ) : (
            <div class="hs-row-wrap">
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
              <span class="hs-note hs-mono">
                {bridge.pendingCount + bridge.publishedCount} pending · {bridge.ackedCount} acked ·{' '}
                {bridge.rejectedCount} rejected
              </span>
            </div>
          )}
        </div>
      )}

      {/* X3 · Publish Self-Verifying Confluence Evidence Dossier */}
      {wave?.wave_id && (
        <div class="hs-col-tight hs-rule-top" data-testid="issue-panel-dossier">
          <div class="hs-row-between hs-row-wrap">
            <span class="hs-label hs-ink-1">Confluence evidence room</span>
            <button
              type="button"
              class="hs-btn hs-btn-sm"
              disabled={publishingDossier}
              onClick={() => void onPublishWaveDossier(String(wave.wave_id))}
              data-testid="btn-issue-publish-dossier"
            >
              {publishingDossier ? 'Publishing…' : 'Publish evidence dossier'}
            </button>
          </div>
          {dossierNotice && (
            <span class="hs-note hs-text-ok" role="status" data-testid="issue-dossier-notice">
              {dossierNotice}
            </span>
          )}
        </div>
      )}
    </section>
  );
}
