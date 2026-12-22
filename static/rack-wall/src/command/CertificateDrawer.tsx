/**
 * Dual Certificate Push Drawer (`05` v2.2 §6.4, `UI-D7`, `UI-D8`, `UI-V2-07` §5.4, `T-UX-14..16`).
 *
 * Carbon Sheet upgrades:
 * - Unboxed 220px security-printed Guilloche rosette seal at top with `Verify in my browser` and
 *   `Tamper test` (`Perturb a potential by −1`, `Swap two assignments`, `Reset copy`) directly underneath
 *   above the fold!
 * - Clear tamper failure prose: `maxViolation N on K arcs. The certificate no longer holds.`
 * - Zero JSX `style={{}}` props (histogram bar widths & virtualized potentials positioning via `setCssVars`).
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { DualCertificateV1 } from '../../../../src/contracts/certificate';
import type { CertChunkResponse } from '../../../shared/apiTypes';
import { invokeResolver } from '../../../shared/bridge';
import {
  tamperCertificateCopy,
  type DetailedCertReport,
  type TamperKind,
} from '../../../shared/certVerifyCore';
import { setCssVars, useCssVars } from '../../../shared/domStyle';
import { CopyButton, JsonExportDialog } from '../../../shared/FallbackModals';
import { GuillocheSeal, type GuillocheSealStatus } from '../../../shared/GuillocheSeal';
import { verifyDualCertificateInBrowser } from '../../../shared/verifyClient';

export interface CertificateDrawerProps {
  waveId: string;
  certSha256: string;
  initialCert?: DualCertificateV1 | null;
  onClose: () => void;
}

const ROW_HEIGHT = 28;
const VIEW_HEIGHT = 196;

export function CertificateDrawer({ waveId, certSha256, initialCert = null, onClose }: CertificateDrawerProps) {
  const [originalCert, setOriginalCert] = useState<DualCertificateV1 | null>(initialCert);
  const [activeCert, setActiveCert] = useState<DualCertificateV1 | null>(initialCert);
  const [loadingChunks, setLoadingChunks] = useState(false);
  const [chunkProgress, setChunkProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [verifying, setVerifying] = useState(false);
  const [workerProgress, setWorkerProgress] = useState(1);
  const [liveArcsChecked, setLiveArcsChecked] = useState(0);
  const [report, setReport] = useState<DetailedCertReport | null>(null);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [ranInWorker, setRanInWorker] = useState<boolean>(false);
  const [tamperNote, setTamperNote] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);

  const mountedRef = useRef(true);
  const virtSpacerRef = useRef<HTMLDivElement>(null);
  const virtSliceRef = useRef<HTMLTableElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runVerify = async (certToCheck: DualCertificateV1) => {
    setVerifying(true);
    setWorkerProgress(0);
    setLiveArcsChecked(0);
    setError(null);
    try {
      const res = await verifyDualCertificateInBrowser(certToCheck, (p) => {
        if (!mountedRef.current) return;
        setWorkerProgress(p.progress);
        setLiveArcsChecked(p.checkedArcs);
      });
      if (!mountedRef.current) return;
      setReport(res.report);
      setElapsedMs(res.elapsedMs);
      setRanInWorker(res.ranInWorker);
      setWorkerProgress(1);
      setLiveArcsChecked(res.report.verification.residualArcsChecked);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setVerifying(false);
    }
  };

  useEffect(() => {
    if (initialCert) {
      setOriginalCert(initialCert);
      setActiveCert(initialCert);
      void runVerify(initialCert);
      return;
    }

    let cancelled = false;
    const loadChunks = async () => {
      setLoadingChunks(true);
      setError(null);
      try {
        const first = await invokeResolver<CertChunkResponse>('getCertChunk', { waveId, n: 0 });
        if (cancelled) return;
        const bodies: string[] = [first.body];
        const total = Math.max(1, first.totalChunks);
        setChunkProgress(`1 / ${total} chunks`);
        for (let i = 1; i < total; i++) {
          const next = await invokeResolver<CertChunkResponse>('getCertChunk', { waveId, n: i });
          if (cancelled) return;
          bodies.push(next.body);
          setChunkProgress(`${i + 1} / ${total} chunks`);
        }
        const parsed = JSON.parse(bodies.join('')) as DualCertificateV1;
        setOriginalCert(parsed);
        setActiveCert(parsed);
        setLoadingChunks(false);
        await runVerify(parsed);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoadingChunks(false);
        }
      }
    };
    void loadChunks();
    return () => {
      cancelled = true;
    };
  }, [waveId, initialCert]);

  const onTamper = (kind: TamperKind) => {
    if (!originalCert) return;
    const { tampered, description } = tamperCertificateCopy(originalCert, kind);
    setActiveCert(tampered);
    setTamperNote(description);
    void runVerify(tampered);
  };

  const onResetTamper = () => {
    if (!originalCert) return;
    setActiveCert(originalCert);
    setTamperNote(null);
    void runVerify(originalCert);
  };

  const violatingBucketSet = useMemo(() => new Set<number>(report?.violatingBuckets ?? []), [report]);

  const sealStatus: GuillocheSealStatus = verifying
    ? 'VERIFYING'
    : report
      ? report.verification.verified
        ? 'VERIFIED'
        : 'FRACTURED'
      : 'IDLE';

  const maxHistCount = useMemo(() => {
    if (!report) return 1;
    return Math.max(1, ...report.histogram.map((b) => b.count));
  }, [report]);

  const totalNodes = activeCert?.nodes.length ?? 0;
  const startRow = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 2);
  const visibleCount = Math.ceil(VIEW_HEIGHT / ROW_HEIGHT) + 5;
  const endRow = Math.min(totalNodes, startRow + visibleCount);

  useCssVars(virtSpacerRef, { '--hs-virt-total-h': `${totalNodes * ROW_HEIGHT}px` });
  useCssVars(virtSliceRef, { '--hs-virt-top': `${startRow * ROW_HEIGHT}px` });

  return (
    <aside class="hs-drawer" aria-label="Dual optimality certificate verifier" data-testid="certificate-drawer">
      <div class="hs-drawer-head">
        <div class="hs-col-tight">
          <div class="hs-section-title">Certificate</div>
          <div
            class={`hs-label ${
              sealStatus === 'FRACTURED'
                ? 'hs-text-fault'
                : sealStatus === 'VERIFIED'
                  ? 'hs-cert-accent'
                  : 'hs-ink-2'
            }`}
          >
            {sealStatus === 'FRACTURED'
              ? 'Tamper detected — proof failed'
              : sealStatus === 'VERIFIED'
                ? 'Optimal ✓ Dual certificate verified'
                : sealStatus === 'VERIFYING'
                  ? 'Verifying dual certificate…'
                  : 'Dual certificate ready'}
          </div>
        </div>
        <button type="button" class="hs-btn hs-btn-quiet hs-btn-icon" aria-label="Dismiss" onClick={onClose}>
          ×
        </button>
      </div>

      <div class="hs-drawer-body">
        {/* 1. Unboxed 220px Security-Printed Guilloche Seal + Verify & Tamper Test above the fold (§5.4) */}
        <div class="hs-col hs-drawer-section">
          <GuillocheSeal
            certSha256={report?.verification.certSha256 ?? certSha256}
            status={sealStatus}
            progress={workerProgress}
            violatingBuckets={violatingBucketSet}
            residualArcsChecked={verifying ? liveArcsChecked : (report?.verification.residualArcsChecked ?? 0)}
            maxViolation={report?.verification.maxViolation ?? 0}
            elapsedMs={elapsedMs}
            size="full"
          />

          <div class="hs-row-wrap">
            <button
              type="button"
              class="hs-btn hs-btn-cert"
              disabled={!activeCert || verifying || loadingChunks}
              onClick={() => activeCert && void runVerify(activeCert)}
              data-testid="btn-reverify-browser"
            >
              {verifying ? 'Verifying in browser…' : 'Verify in my browser'}
            </button>
            <button type="button" class="hs-btn" disabled={!activeCert} onClick={() => setExportOpen(true)}>
              Download certificate
            </button>
          </div>

          {loadingChunks && <div class="hs-note">Downloading certificate chunks ({chunkProgress ?? '…'})</div>}
          {error && <div class="hs-label hs-text-fault">{error}</div>}
        </div>

        {/* 2. Local-Only Tamper Test directly below the seal (§5.4) */}
        <div class="hs-drawer-section">
          <h3 class="hs-section-title">Tamper test</h3>
          <p class="hs-note hs-m-0">
            Change a copy of the certificate and verify again. The seal breaks where the math fails. The server copy is
            not changed.
          </p>
          <div class="hs-row-wrap">
            <button
              type="button"
              class="hs-btn hs-btn-danger"
              disabled={!originalCert || verifying}
              onClick={() => onTamper('PERTURB_POTENTIAL')}
              data-testid="btn-tamper-potential"
            >
              Perturb a potential by −1
            </button>
            <button
              type="button"
              class="hs-btn hs-btn-danger"
              disabled={!originalCert || verifying}
              onClick={() => onTamper('SWAP_ASSIGNMENTS')}
              data-testid="btn-tamper-swap"
            >
              Swap two assignments
            </button>
            {tamperNote && (
              <button
                type="button"
                class="hs-btn hs-btn-verified"
                onClick={onResetTamper}
                data-testid="btn-tamper-reset"
              >
                Reset copy
              </button>
            )}
          </div>
          {tamperNote && (
            <div class="hs-label hs-text-fault" role="status" data-testid="tamper-status">
              maxViolation {report?.verification.maxViolation ?? 0} on {report?.violatingArcs.length ?? 0} arcs. The
              certificate no longer holds. ({tamperNote})
            </div>
          )}
        </div>

        {/* 3. L1 / L2 / L3 Proof Summary */}
        <div class="hs-drawer-section">
          <h3 class="hs-section-title">Verification levels</h3>
          <dl class="hs-explain-kv">
            <dt>L1 · Primal feasibility and flow conservation</dt>
            <dd class={report?.verification.conservationOk ? 'hs-text-ok' : 'hs-text-fault'}>
              {report ? (report.verification.conservationOk ? 'Pass' : 'Fail') : '—'}
            </dd>
            <dt>L1 · Dual complementary slackness</dt>
            <dd class={report?.verification.maxViolation === 0 ? 'hs-text-ok' : 'hs-text-fault'}>
              {report
                ? `maxViolation ${report.verification.maxViolation} (${report.verification.residualArcsChecked.toLocaleString()} arcs)`
                : '—'}
            </dd>
            <dt>L1 · Exact integer objective (cost60)</dt>
            <dd class={report?.verification.objectiveOk ? 'hs-text-ok' : 'hs-text-fault'}>
              {report ? (report.verification.objectiveOk ? `${activeCert?.objective60.toLocaleString()} pass` : 'Mismatch') : '—'}
            </dd>
            <dt>L2 · Network re-derivation from inputs</dt>
            <dd class={report?.verification.networkOk ? 'hs-text-ok' : 'hs-text-fault'}>
              {report ? (report.verification.networkOk ? 'Exact match' : 'Diverged') : '—'}
            </dd>
            <dt>L3 · Execution environment</dt>
            <dd>
              {elapsedMs !== null
                ? `${ranInWorker ? 'Web Worker (pure core)' : 'Main thread (pure core)'} · ${elapsedMs} ms`
                : 'Pending'}
            </dd>
          </dl>

          <div class="hs-row-between">
            <span class="hs-id hs-ink-2 hs-break-all">sha256 {report?.verification.certSha256 ?? certSha256}</span>
            <CopyButton value={report?.verification.certSha256 ?? certSha256} label="Copy SHA" compact />
          </div>
        </div>

        {/* 4. Log-Scale Reduced-Cost Histogram (`min rc` with clean gap, P1-4) */}
        {report && (
          <div class="hs-drawer-section">
            <div class="hs-row-between">
              <h3 class="hs-section-title">Reduced-cost histogram</h3>
              <span class={`hs-id ${report.minReducedCost < 0 ? 'hs-text-fault' : 'hs-text-ok'}`}>
                min rc = {report.minReducedCost}
              </span>
            </div>
            <div class="hs-col-tight">
              {report.histogram.map((bin) => {
                const pct =
                  bin.count > 0
                    ? Math.max(4, Math.round((Math.log10(bin.count + 1) / Math.log10(maxHistCount + 1)) * 100))
                    : 0;
                return (
                  <div key={bin.label} class="hs-hist-row">
                    <span class={bin.isViolation ? 'hs-text-fault' : 'hs-ink-2'}>{bin.label}</span>
                    <div class="hs-hist-track">
                      <div
                        class="hs-hist-fill"
                        data-viol={bin.isViolation ? 'true' : 'false'}
                        ref={(el) => setCssVars(el, { '--hs-hist-pct': `${pct}%` })}
                      />
                    </div>
                    <span class="hs-num hs-ink-2">{bin.count.toLocaleString()}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 5. Virtualized Dual Potentials Table */}
        {activeCert && (
          <div class="hs-drawer-section">
            <h3 class="hs-section-title">Dual potentials ({totalNodes.toLocaleString()} nodes)</h3>
            <div
              class="hs-virt-potentials"
              onScroll={(e) => setScrollTop((e.currentTarget as HTMLDivElement).scrollTop)}
            >
              <div ref={virtSpacerRef} class="hs-virt-spacer">
                <table ref={virtSliceRef} class="hs-table hs-table-dense hs-virt-slice">
                  <thead>
                    <tr>
                      <th scope="col">Idx</th>
                      <th scope="col">Node ID</th>
                      <th scope="col" class="hs-num">
                        Potential u
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeCert.nodes.slice(startRow, endRow).map((nodeName, offset) => {
                      const idx = startRow + offset;
                      return (
                        <tr key={idx}>
                          <td class="hs-id">{idx}</td>
                          <td class="hs-id">{nodeName}</td>
                          <td class="hs-num">{activeCert.potentials[idx]?.toLocaleString() ?? 0}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* 6. Exact Dual Optimality Theorem (`03` §4.4.5) */}
        <div class="hs-drawer-section">
          <h3 class="hs-section-title">Dual optimality theorem</h3>
          <p class="hs-note hs-m-0">
            By Linear Programming Strong Duality for Minimum-Cost Network Flow, a feasible integer flow{' '}
            <code class="hs-id">f</code> with node potentials <code class="hs-id">u</code> is globally optimal if and
            only if every residual arc <code class="hs-id">(a, b)</code> satisfies{' '}
            <code class="hs-id">c(a,b) + u[a] − u[b] ≥ 0</code> (exact integer arithmetic in{' '}
            <code class="hs-id">cost60 = 1/60 cent</code> units, zero floating-point rounding).
          </p>
        </div>
      </div>

      <JsonExportDialog
        open={exportOpen}
        title="Dual optimality certificate JSON"
        filename={`hotswap-cert-${waveId.slice(0, 12)}-${certSha256.slice(0, 8)}.json`}
        jsonText={activeCert ? JSON.stringify(activeCert, null, 2) : ''}
        onClose={() => setExportOpen(false)}
      />
    </aside>
  );
}
