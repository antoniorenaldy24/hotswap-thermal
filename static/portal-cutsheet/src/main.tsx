/**
 * `portal-ui` Mobile-First Remote-Hands Cut-Sheet Entrypoint (`jiraServiceManagement:portalRequestDetail`).
 *
 * Uses Drawing Set external CSS + local IBM Plex woff2, zero `vh` units, `>= 320 px` column-safe,
 * shared `ChassisCutaway` & `GuillocheSeal` (`UI-D5`, `UI-D7`, `UI-D8`). Full scan/DOA loop built in WP-13.
 */
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import '../../shared/styles/fonts.css';
import '../../shared/styles/tokens.css';
import { initForgeEnvironment, invokeResolver } from '../../shared/bridge';
import { GuillocheSeal } from '../../shared/GuillocheSeal';

interface PortalCutSheetStub {
  ok: boolean;
  waveId?: string;
  jiraIssueKey?: string;
  status?: string;
  certSha256?: string;
  assignments?: Array<{ slot_path: string; assigned_serial: string | null; scan_state: string }>;
}

function PortalCutSheetApp() {
  const [sheet, setSheet] = useState<PortalCutSheetStub | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void initForgeEnvironment({ forceDark: false }).then(async () => {
      try {
        const res = await invokeResolver<PortalCutSheetStub>('getCutSheet');
        if (!cancelled) setSheet(res);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main class="hs-panel-surface" style={{ padding: '12px' }} aria-label="Remote Hands Cut-Sheet">
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          padding: '10px',
          background: 'var(--hs-bg-1)',
          border: '1px solid var(--hs-line-strong)',
        }}
      >
        <div>
          <div class="hs-meta">REMOTE HANDS CUT-SHEET</div>
          <div class="hs-mono" style={{ fontSize: '13px', fontWeight: 600 }}>
            {sheet?.jiraIssueKey ?? 'Portal Request'} · {sheet?.status ?? 'LOADING'}
          </div>
        </div>
        <GuillocheSeal
          certSha256={sheet?.certSha256 ?? '0'.repeat(64)}
          status={sheet?.ok ? 'VERIFIED' : 'IDLE'}
          size="mini"
        />
      </div>

      {error && (
        <div
          role="alert"
          style={{
            padding: '10px',
            border: '1px solid var(--hs-fault)',
            background: 'var(--hs-bg-1)',
            color: 'var(--hs-fault)',
            fontSize: '12px',
          }}
        >
          {error}
        </div>
      )}

      {sheet?.assignments && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {sheet.assignments.map((a) => (
            <div
              key={a.slot_path}
              style={{
                padding: '10px',
                border: '1px solid var(--hs-line)',
                background: 'var(--hs-bg-1)',
              }}
            >
              <div class="hs-mono" style={{ fontSize: '12px', fontWeight: 600, color: 'var(--hs-optimal)' }}>
                {a.slot_path}
              </div>
              <div class="hs-meta">
                ASSIGNED {a.assigned_serial ?? 'EXPEDITE'} · {a.scan_state}
              </div>
            </div>
          ))}
        </div>
      )}
    </main>
  );
}

const root = document.getElementById('app');
if (root) {
  render(<PortalCutSheetApp />, root);
}
