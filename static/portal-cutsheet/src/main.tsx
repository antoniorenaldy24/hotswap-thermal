/**
 * `portal-ui` Mobile-First Free JSM Portal Remote-Hands Cut-Sheet Entrypoint (`jiraServiceManagement:portalRequestDetail`).
 *
 * Implements `05_UI_UX_REALTIME_DEMO.md` §6.9 (`T-UX-30..36`, `T-PORTAL-01..12`, `UI-D5`, `UI-D7`, `UI-D8`):
 * - Mobile-first `>= 320 px` column-safe, ZERO `vh` units, `>= 44 px` touch targets, `16 px` inputs, `"Tap to scan"` target.
 * - Strictly request-scoped: receives ONLY the current JSM request's wave data via `portal-resolver` (zero fleet data).
 * - Full scan, power-on confirmation, DOA pull + certified retry loop, cross-cage `HELD_FOR_NOC`, exception reporting,
 *   and in-session retry queue (`clientRequestId`, 5 tries, `"Retrying…"` chip).
 */
import { render } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import type { ScanOutcomeV1 } from '../../../src/contracts/resolvers';
import '../../shared/styles/fonts.css';
import '../../shared/styles/tokens.css';
import { initForgeEnvironment, invokeResolver } from '../../shared/bridge';
import {
  PortalCutSheetView,
  type PortalCutSheetData,
} from '../../shared/PortalCutSheetView';

export interface PortalCutSheetAppProps {
  retryBaseDelayMs?: number;
}

export function PortalCutSheetApp({ retryBaseDelayMs = 400 }: PortalCutSheetAppProps) {
  const [sheet, setSheet] = useState<PortalCutSheetData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);

  const loadCutSheet = useCallback(async () => {
    try {
      const res = await invokeResolver<PortalCutSheetData & { ok: boolean }>('getCutSheet');
      setSheet(res);
      setError(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isForbidden = /E_PORTAL_FORBIDDEN|forbidden|participant/i.test(msg);
      setError({
        code: isForbidden ? 'E_PORTAL_FORBIDDEN' : 'E_LOAD',
        message: isForbidden
          ? 'Access restricted — ask NOC to add you as a participant on this request.'
          : msg,
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void initForgeEnvironment({ forceDark: false }).then(async () => {
      if (!cancelled) await loadCutSheet();
    });
    return () => {
      cancelled = true;
    };
  }, [loadCutSheet]);

  return (
    <main class="hs-panel-surface" style={{ padding: '10px' }} aria-label="Remote Hands Cut-Sheet">
      {loading && (
        <div class="hs-portal-section" role="status">
          <span class="hs-meta">Loading request cut-sheet…</span>
        </div>
      )}

      {error && (
        <div class="hs-portal-banner hs-portal-banner-fault" role="alert" data-testid="portal-error-panel">
          <strong>{error.code === 'E_PORTAL_FORBIDDEN' ? 'Portal Access Denied' : 'Unable to Load Cut-Sheet'}</strong>
          <span>{error.message}</span>
          {error.code !== 'E_PORTAL_FORBIDDEN' && (
            <button type="button" class="hs-portal-btn" onClick={() => void loadCutSheet()}>
              Retry
            </button>
          )}
        </div>
      )}

      {sheet && (
        <>
          {sheet.isLicensedAgentPreview && (
            <div class="hs-portal-banner" role="status" style={{ marginBottom: '8px' }}>
              <span class="hs-meta">LICENSED AGENT PREVIEW · SCANS RECORDED WITH PORTAL CHANNEL</span>
            </div>
          )}
          <PortalCutSheetView
            sheet={sheet}
            retryBaseDelayMs={retryBaseDelayMs}
            actions={{
              submitScan: async (payload) =>
                invokeResolver<ScanOutcomeV1 & { ok?: boolean }>('submitScan', payload),
              confirmPowerOn: async (payload) =>
                invokeResolver<{ verified: boolean; waveVerified: boolean }>('confirmPowerOn', payload),
              reportDoa: async (payload) =>
                invokeResolver<{
                  rmaId?: string;
                  bayQuarantined?: boolean;
                  retryPlan?: { serial?: string | null; sourceCageId?: string | null; kind?: string } | null;
                }>('reportDoa', payload),
              reportException: async (payload) => invokeResolver('reportException', payload),
              onRefresh: loadCutSheet,
            }}
          />
        </>
      )}
    </main>
  );
}

const root = typeof document !== 'undefined' ? document.getElementById('app') : null;
if (root) {
  render(<PortalCutSheetApp />, root);
}
