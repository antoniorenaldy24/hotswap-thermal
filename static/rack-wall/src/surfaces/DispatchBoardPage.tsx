/**
 * X4a · JSM Queue Page — Remote-Hands Dispatch Board (`jiraServiceManagement:queuePage` — `hotswap-dispatch-board`).
 *
 * Displays active JSM swap waves awaiting remote-hands serial scans alongside pending Two-Person Rule
 * AI-agent dispatch holds (`I-MCP-1`) so JSM service-desk agents can approve/reject directly from their queue.
 */
import { useCallback, useEffect, useState } from 'preact/hooks';
import type { DispatchApprovalRow, WaveSummaryRow } from '../../../shared/apiTypes';
import { invokeResolver, openHostPath } from '../../../shared/bridge';

export default function DispatchBoardPage() {
  const [waves, setWaves] = useState<WaveSummaryRow[]>([]);
  const [approvals, setApprovals] = useState<DispatchApprovalRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [wRes, aRes] = await Promise.all([
        invokeResolver<{ ok: boolean; waves: WaveSummaryRow[] }>('listWaves'),
        invokeResolver<{ ok: boolean; approvals: DispatchApprovalRow[] }>('listDispatchApprovals', {
          status: 'PENDING',
          limit: 25,
        }).catch(() => ({ ok: true, approvals: [] })),
      ]);
      setWaves(wRes.waves ?? []);
      setApprovals(aRes.approvals ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onApprove = async (approvalId: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await invokeResolver<{ ok: boolean; jiraIssueKey?: string | null }>('approveDispatchHold', {
        approvalId,
        reason: 'Approved from JSM Remote-Hands Dispatch Board (Two-Person Rule).',
      });
      setNotice(`Approved hold ${approvalId.slice(0, 10)}${res.jiraIssueKey ? ` → ${res.jiraIssueKey}` : ''}.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onReject = async (approvalId: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await invokeResolver('rejectDispatchHold', {
        approvalId,
        reason: 'Rejected from JSM Remote-Hands Dispatch Board.',
      });
      setNotice(`Rejected hold ${approvalId.slice(0, 10)}.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="hs-panel-surface hs-col-lg" aria-label="Remote-Hands Dispatch Board" data-testid="dispatch-board-page">
      <div class="hs-row-between hs-rule-bottom">
        <div class="hs-col-tight">
          <h2 class="hs-title">Remote-hands dispatch board</h2>
          <span class="hs-note">
            Active GPU swap waves and Two-Person Rule AI-agent dispatch holds awaiting human clearance.
          </span>
        </div>
        <button type="button" class="hs-btn" disabled={busy} onClick={() => void load()}>
          {busy ? 'Refreshing…' : 'Refresh board'}
        </button>
      </div>

      {notice && (
        <div class="hs-label hs-text-ok" role="status" data-testid="dispatch-board-notice">
          {notice}
        </div>
      )}
      {error && (
        <div class="hs-meta hs-text-fault" role="alert">
          {error}
        </div>
      )}

      {/* Pending Two-Person Rule Holds */}
      <div class="hs-section hs-col" data-testid="dispatch-board-holds">
        <h3 class="hs-section-title">Pending Two-Person Rule approvals ({approvals.length})</h3>
        {approvals.length === 0 ? (
          <span class="hs-note">No agent-initiated holds awaiting human approval.</span>
        ) : (
          <table class="hs-table hs-table-dense">
            <thead>
              <tr>
                <th scope="col">Approval · Wave</th>
                <th scope="col">Source</th>
                <th scope="col">Requested by</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {approvals.map((ap) => (
                <tr key={ap.approval_id}>
                  <td class="hs-id">
                    {ap.approval_id.slice(0, 10)} · {ap.wave_id.slice(0, 10)}
                  </td>
                  <td>
                    <span class="hs-chip hs-chip-warn">{ap.request_source}</span>
                  </td>
                  <td class="hs-id">{ap.requested_by.slice(0, 18)}</td>
                  <td>
                    <div class="hs-row">
                      <button
                        type="button"
                        class="hs-btn hs-btn-sm hs-btn-primary"
                        disabled={busy}
                        onClick={() => void onApprove(ap.approval_id)}
                        data-testid={`board-approve-${ap.approval_id}`}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        class="hs-btn hs-btn-sm hs-btn-danger"
                        disabled={busy}
                        onClick={() => void onReject(ap.approval_id)}
                      >
                        Reject
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Active Swap Waves */}
      <div class="hs-section hs-col" data-testid="dispatch-board-waves">
        <h3 class="hs-section-title">Swap waves ({waves.length})</h3>
        {waves.length === 0 ? (
          <span class="hs-note">No swap waves scheduled yet.</span>
        ) : (
          <table class="hs-table hs-table-dense">
            <thead>
              <tr>
                <th scope="col">Wave / Ticket</th>
                <th scope="col">Status</th>
                <th scope="col">Verified</th>
                <th scope="col">Certificate</th>
              </tr>
            </thead>
            <tbody>
              {waves.slice(0, 20).map((w) => (
                <tr key={w.wave_id}>
                  <td class="hs-id">
                    {w.jira_issue_key ? (
                      <button
                        type="button"
                        class="hs-btn hs-btn-quiet hs-btn-sm hs-id"
                        onClick={() => void openHostPath(`/browse/${w.jira_issue_key}`)}
                      >
                        {w.jira_issue_key}
                      </button>
                    ) : (
                      w.wave_id.slice(0, 12)
                    )}
                  </td>
                  <td>
                    <span class={`hs-chip ${w.status === 'VERIFIED' || w.status === 'CLOSED' ? 'hs-chip-ok' : ''}`}>
                      {w.status}
                    </span>
                  </td>
                  <td class="hs-mono">
                    {w.verified_count ?? 0}/{w.total_count ?? w.fault_count}
                  </td>
                  <td>
                    <span class={`hs-chip ${w.cert_verified ? 'hs-chip-opt' : 'hs-chip-fault'}`}>
                      {w.cert_verified ? 'Certified ✓' : 'Unverified'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
