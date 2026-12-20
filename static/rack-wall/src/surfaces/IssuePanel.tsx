/**
 * Jira Issue Panel (`jira:issuePanel` — `wave-custody-panel`, `05` §6.2, `UI-D7`, `UI-D8`).
 *
 * Strictly code-split into `issue-panel-*.js` (`<= 60 KiB` gzipped), ZERO `vh` units,
 * light-safe theme via `view.theme.enable()`, renders Wave summary + Guilloche Certificate Badge +
 * assignments + custody mini-timeline (or RMA summary on RMA issues).
 */
import { useEffect, useState } from 'preact/hooks';
import type { IssuePanelResponse } from '../../../shared/apiTypes';
import { invokeResolver } from '../../../shared/bridge';
import { GuillocheSeal } from '../../../shared/GuillocheSeal';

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

  if (!issueKey) {
    return (
      <div class="hs-panel-surface">
        <span class="hs-meta">HOTSWAP-THERMAL · No Jira issue context detected.</span>
      </div>
    );
  }

  if (error) {
    return (
      <div class="hs-panel-surface">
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
    const cases = data.rmaCases ?? [];
    return (
      <section class="hs-panel-surface" aria-label="GPU RMA Lineage">
        <div class="hs-banner">
          <div>
            <div class="hs-meta">HOTSWAP RMA LINEAGE · {issueKey}</div>
            <div class="hs-mono" style={{ fontSize: '13px', fontWeight: 600 }}>
              {cases.length} RMA Case(s)
            </div>
          </div>
          <span class="hs-chip hs-chip-opt">CUSTODY TRACKED</span>
        </div>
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
            {cases.map((c, i) => (
              <tr key={i}>
                <td class="hs-mono">{String(c.serial ?? '')}</td>
                <td class="hs-mono">{String(c.lineage_id ?? '')}</td>
                <td class="hs-mono">{String(c.state ?? '')}</td>
                <td class="hs-mono">{String(c.oem_rma_ref ?? '—')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    );
  }

  const wave = data.wave ?? {};
  const assignments = data.assignments ?? [];
  const legs = data.custodyLegs ?? [];
  const sha = String(wave.cert_sha256 ?? '0'.repeat(64));
  const verifiedCount = assignments.filter((a) => String(a.scan_state) === 'VERIFIED').length;

  return (
    <section class="hs-panel-surface" aria-label="GPU Swap Wave and Custody">
      <div class="hs-banner">
        <div>
          <div class="hs-meta">
            SWAP WAVE {String(wave.wave_id ?? '').slice(0, 12)} · {issueKey}
          </div>
          <div class="hs-mono" style={{ fontSize: '13px', fontWeight: 600 }}>
            {String(wave.status ?? 'ACTIVE')} · {verifiedCount}/{assignments.length} VERIFIED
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
              <td class="hs-mono">{String(a.scan_state ?? '')}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div class="hs-meta">CUSTODY LEGS RECORDED: {legs.length}</div>
    </section>
  );
}
