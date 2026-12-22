/**
 * X3 · Confluence Content Action (`confluence:contentAction` — `hotswap-postmortem-act`).
 *
 * Generates a strictly grounded HOTSWAP Shift Handover / Postmortem or OEM RMA Selective-Disclosure
 * dossier and publishes it to Confluence `asUser` with a live `hotswap-proof-card` macro embedded.
 */
import { useEffect, useState } from 'preact/hooks';
import type { PublishDossierResponse } from '../../../shared/apiTypes';
import { invokeResolver } from '../../../shared/bridge';
import { CopyButton } from '../../../shared/FallbackModals';

export default function ConfluencePostmortemAction() {
  const [spaces, setSpaces] = useState<Array<{ id: string; key: string; name: string }>>([]);
  const [spaceId, setSpaceId] = useState('');
  const [kind, setKind] = useState<'POSTMORTEM_DOSSIER' | 'OEM_RMA_DOSSIER'>('POSTMORTEM_DOSSIER');
  const [waveId, setWaveId] = useState('');
  const [serial, setSerial] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PublishDossierResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void invokeResolver<{ ok: boolean; spaces: Array<{ id: string; key: string; name: string }> }>('probeConfluenceSpaces')
      .then((res) => {
        setSpaces(res.spaces ?? []);
        if (res.spaces?.[0]?.id) setSpaceId(res.spaces[0].id);
      })
      .catch(() => undefined);
  }, []);

  const onPublish = async (dryPreviewOnly: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await invokeResolver<PublishDossierResponse>('publishEvidenceDossier', {
        kind,
        ...(spaceId ? { spaceId } : {}),
        ...(kind === 'POSTMORTEM_DOSSIER' && waveId.trim() ? { waveId: waveId.trim() } : {}),
        ...(kind === 'OEM_RMA_DOSSIER' && serial.trim() ? { serial: serial.trim() } : {}),
        dryPreviewOnly,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="hs-panel-surface hs-col" aria-label="Generate HOTSWAP postmortem dossier" data-testid="confluence-postmortem-act">
      <div class="hs-col-tight hs-rule-bottom">
        <h2 class="hs-section-title">Generate HOTSWAP postmortem / shift handover</h2>
        <span class="hs-note">
          Publishes a grounded evidence dossier with an embedded live self-verifying hotswap-proof-card macro.
        </span>
      </div>

      <div class="hs-row-wrap">
        <div class="hs-seg" role="group" aria-label="Dossier kind">
          <button
            type="button"
            class="hs-seg-btn"
            aria-pressed={kind === 'POSTMORTEM_DOSSIER' ? 'true' : 'false'}
            onClick={() => setKind('POSTMORTEM_DOSSIER')}
          >
            Wave postmortem
          </button>
          <button
            type="button"
            class="hs-seg-btn"
            aria-pressed={kind === 'OEM_RMA_DOSSIER' ? 'true' : 'false'}
            onClick={() => setKind('OEM_RMA_DOSSIER')}
          >
            OEM RMA disclosure
          </button>
        </div>

        {kind === 'POSTMORTEM_DOSSIER' ? (
          <input
            type="text"
            class="hs-input hs-id"
            placeholder="Wave ULID"
            value={waveId}
            onInput={(e) => setWaveId((e.currentTarget as HTMLInputElement).value)}
          />
        ) : (
          <input
            type="text"
            class="hs-input hs-id"
            placeholder="GPU Serial"
            value={serial}
            onInput={(e) => setSerial((e.currentTarget as HTMLInputElement).value)}
          />
        )}

        {spaces.length > 0 && (
          <select
            class="hs-select"
            value={spaceId}
            onChange={(e) => setSpaceId((e.currentTarget as HTMLSelectElement).value)}
            aria-label="Target Confluence space"
          >
            {spaces.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.key})
              </option>
            ))}
          </select>
        )}
      </div>

      <div class="hs-row-wrap">
        <button
          type="button"
          class="hs-btn hs-btn-primary"
          disabled={busy || !spaceId}
          onClick={() => void onPublish(false)}
          data-testid="btn-act-publish"
        >
          {busy ? 'Publishing…' : 'Publish dossier to Confluence'}
        </button>
        <button type="button" class="hs-btn" disabled={busy} onClick={() => void onPublish(true)}>
          Preview grounded markdown
        </button>
      </div>

      {error && (
        <div class="hs-meta hs-text-fault" role="alert">
          {error}
        </div>
      )}

      {result && (
        <div class="hs-col-tight hs-rule-top" data-testid="postmortem-act-result">
          <div class="hs-row-between">
            <span class="hs-label hs-text-ok">
              {result.mode === 'PUBLISHED_CONFLUENCE'
                ? `Published page ${result.pageId}`
                : 'Preview ready'}
            </span>
            <CopyButton value={result.storageXhtml} label="Copy XHTML" compact />
          </div>
          <pre class="hs-code-block hs-scroll-y-md">{result.markdown}</pre>
        </div>
      )}
    </section>
  );
}
