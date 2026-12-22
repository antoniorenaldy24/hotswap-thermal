/**
 * X3 · Confluence Live Self-Verifying Proof Card Macro (`macro` — `hotswap-proof-card`, `I-DOSSIER-1..2`).
 *
 * - Reads immutable target IDs (`waveId` or `serial` + `cageId`) from macro config (NEVER stale proof bytes!).
 * - Re-verifies live on every page open (`resolveProofCard`) + lets reader run in-browser dual-certificate verification.
 * - Flags superseded waves (`supersededByWaveId`) and displays active + retired signing `keyHistory` (`I-DOSSIER-2`).
 * - ZERO JSX `style={{}}` props, ZERO external egress, respects Confluence host light/dark theme!
 */
import '../../../shared/zodJitless';
import { useCallback, useEffect, useState } from 'preact/hooks';
import type { DualCertificateV1 } from '../../../../src/contracts/certificate';
import { verifyDualCertificate } from '../../../../src/core/dualCertificate';
import type { LiveProofCardResponse } from '../../../shared/apiTypes';
import { invokeResolver } from '../../../shared/bridge';
import { GuillocheSeal } from '../../../shared/GuillocheSeal';

export interface ConfluenceProofCardProps {
  extension: Record<string, unknown>;
}

export default function ConfluenceProofCard({ extension }: ConfluenceProofCardProps) {
  const cfg = (extension.config as Record<string, unknown> | undefined) ?? {};
  const initWaveId = typeof cfg.waveId === 'string' ? cfg.waveId : '';
  const initSerial = typeof cfg.serial === 'string' ? cfg.serial : '';
  const initCageId = typeof cfg.cageId === 'string' ? cfg.cageId : '';

  const [waveInput, setWaveInput] = useState(initWaveId);
  const [serialInput, setSerialInput] = useState(initSerial);
  const [card, setCard] = useState<LiveProofCardResponse['card'] | null>(null);
  const [loading, setLoading] = useState(Boolean(initWaveId || initSerial));
  const [error, setError] = useState<string | null>(null);
  const [browserVerifyMsg, setBrowserVerifyMsg] = useState<string | null>(null);

  const loadCard = useCallback(
    async (waveId?: string, serial?: string) => {
      if (!waveId && !serial) return;
      setLoading(true);
      setError(null);
      setBrowserVerifyMsg(null);
      try {
        const res = await invokeResolver<LiveProofCardResponse>('resolveProofCard', {
          ...(waveId ? { waveId } : {}),
          ...(serial ? { serial } : {}),
          ...(initCageId ? { cageId: initCageId } : {}),
        });
        setCard(res.card);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [initCageId],
  );

  useEffect(() => {
    if (initWaveId || initSerial) {
      void loadCard(initWaveId || undefined, initSerial || undefined);
    }
  }, [initWaveId, initSerial, loadCard]);

  const onVerifyInBrowser = () => {
    if (card?.waveCard?.certificate) {
      const res = verifyDualCertificate(card.waveCard.certificate as unknown as DualCertificateV1);
      setBrowserVerifyMsg(
        res.verified
          ? `Browser re-verified ✓ · 0 violations across ${res.residualArcsChecked} residual arcs (sha8 ${res.certSha256.slice(0, 8)}).`
          : `Browser check FAILED · maxViolation=${res.maxViolation}.`,
      );
    } else if (card?.serialCard) {
      setBrowserVerifyMsg(
        card.serialCard.allProofsVerified
          ? `Selective disclosure Merkle root verified ✓ (${card.serialCard.disclosedLegCount} legs disclosed, ${card.serialCard.omittedOtherSerialLegs} unrelated serials hidden).`
          : 'Merkle proof verification failed.',
      );
    }
  };

  return (
    <section class="hs-panel-surface hs-col" aria-label="HOTSWAP live proof card" data-testid="confluence-proof-card">
      <div class="hs-row-between hs-row-wrap hs-rule-bottom">
        <div class="hs-col-tight">
          <h2 class="hs-section-title">HOTSWAP-THERMAL · Live proof card</h2>
          <span class="hs-note">
            Self-verifying cryptographic proof re-fetched live from Forge SQL (never stale embedded JSON — I-DOSSIER-1).
          </span>
        </div>
        {card && (
          <span class={`hs-chip ${card.liveVerified ? 'hs-chip-opt' : 'hs-chip-fault'}`}>
            {card.liveVerified ? 'Live verified ✓' : 'Verification failed'}
          </span>
        )}
      </div>

      {!initWaveId && !initSerial && (
        <div class="hs-row-wrap">
          <input
            type="text"
            class="hs-input hs-id"
            placeholder="Wave ULID"
            value={waveInput}
            onInput={(e) => setWaveInput((e.currentTarget as HTMLInputElement).value)}
            data-testid="proof-card-wave-input"
          />
          <input
            type="text"
            class="hs-input hs-id"
            placeholder="or GPU Serial"
            value={serialInput}
            onInput={(e) => setSerialInput((e.currentTarget as HTMLInputElement).value)}
            data-testid="proof-card-serial-input"
          />
          <button
            type="button"
            class="hs-btn hs-btn-primary hs-btn-sm"
            disabled={loading}
            onClick={() => void loadCard(waveInput.trim() || undefined, serialInput.trim() || undefined)}
            data-testid="btn-proof-card-load"
          >
            {loading ? 'Verifying…' : 'Load live proof'}
          </button>
        </div>
      )}

      {error && (
        <div class="hs-meta hs-text-fault" role="alert">
          {error}
        </div>
      )}

      {loading && <span class="hs-note">Resolving and verifying live cryptographic state…</span>}

      {card?.supersededWarning && (
        <div class="hs-portal-banner hs-portal-banner-warn" role="status" data-testid="proof-card-superseded">
          {card.supersededWarning}
        </div>
      )}

      {card?.waveCard && (
        <div class="hs-row-between hs-row-start hs-row-wrap" data-testid="proof-card-wave-body">
          <div class="hs-col-tight hs-flex-1">
            <span class="hs-label hs-ink-1">
              Swap wave {card.waveCard.jiraIssueKey ?? card.waveCard.waveId} ({card.waveCard.status})
            </span>
            <span class="hs-note">
              Dual certificate: {card.waveCard.maxViolation} violations in{' '}
              {card.waveCard.residualArcsChecked.toLocaleString()} residual arcs · Modeled savings{' '}
              {card.waveCard.optimalSavingsDisplay}
            </span>
            <span class="hs-id">sha256 {card.waveCard.certSha256}</span>
            <div class="hs-row hs-mt-1">
              <button
                type="button"
                class="hs-btn hs-btn-cert hs-btn-sm"
                onClick={onVerifyInBrowser}
                data-testid="btn-proof-card-verify-browser"
              >
                Re-verify in my browser
              </button>
            </div>
          </div>
          <GuillocheSeal
            certSha256={card.waveCard.certSha256}
            status={card.liveVerified ? 'VERIFIED' : 'FRACTURED'}
            size="compact"
          />
        </div>
      )}

      {card?.serialCard && (
        <div class="hs-col-tight" data-testid="proof-card-serial-body">
          <span class="hs-label hs-ink-1">
            Selective Disclosure via Merkle Inclusion Proof · {card.serialCard.serial} ({card.serialCard.cageId})
          </span>
          <span class="hs-note">
            Disclosed {card.serialCard.disclosedLegCount}/{card.serialCard.totalCageLegsInRange} legs · Omitted{' '}
            {card.serialCard.omittedOtherSerialLegs} unrelated serials · Anchor {card.serialCard.anchorKind} (
            {card.serialCard.anchorSignatureStatus})
          </span>
          <span class="hs-id">merkleRoot {card.serialCard.merkleRoot}</span>
          {card.serialCard.keyHistory.length > 0 && (
            <div class="hs-scroll-x hs-mt-1">
              <table class="hs-table hs-table-dense">
                <thead>
                  <tr>
                    <th scope="col">Signing key ID</th>
                    <th scope="col">Status</th>
                    <th scope="col">Public SPKI prefix</th>
                  </tr>
                </thead>
                <tbody>
                  {card.serialCard.keyHistory.map((k) => (
                    <tr key={k.keyId}>
                      <td class="hs-id">{k.keyId}</td>
                      <td>
                        <span class={`hs-chip ${k.status === 'ACTIVE' ? 'hs-chip-ok' : ''}`}>{k.status}</span>
                      </td>
                      <td class="hs-id">{k.publicKeySpkiB64Url.slice(0, 20)}…</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div class="hs-row hs-mt-1">
            <button
              type="button"
              class="hs-btn hs-btn-cert hs-btn-sm"
              onClick={onVerifyInBrowser}
              data-testid="btn-proof-card-verify-browser"
            >
              Verify Merkle disclosure
            </button>
          </div>
        </div>
      )}

      {browserVerifyMsg && (
        <div class="hs-label hs-cert-accent" role="status" data-testid="proof-card-browser-result">
          {browserVerifyMsg}
        </div>
      )}
    </section>
  );
}
