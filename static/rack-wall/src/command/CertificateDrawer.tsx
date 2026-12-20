/**
 * Dual Certificate Push Drawer (`05_UI_UX_REALTIME_DEMO.md` §6.4, `UI-D7`, `UI-D8`, `T-UX-14..16`).
 *
 * Includes:
 * 1. Signature Guilloche Security-Printed Rosette Seal (`GuillocheSeal`) driven by real Worker progress
 * 2. L1, L2, L3 summary rows + `sha256` with sandbox-safe `CopyButton`
 * 3. "Re-verify in my browser" button executing `./verify.worker.js` (same pure `src/core/*` code)
 * 4. Log-scale Reduced-Cost Histogram with `min rc`
 * 5. Virtualized Potentials Table (`node id`, `u`)
 * 6. Local-only "Tamper test" (`Perturb a potential by -1` / `Swap two assignments`) fracturing
 *    the violating Guilloche ring segments red + `Reset` re-knitting cleanly (server copy untouched)
 * 7. "Download certificate JSON" via sandbox-safe native `<dialog>` (`JsonExportDialog`)
 * 8. Exact Dual Optimality Theorem text (`03` §4.4.5)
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
import { CopyButton, JsonExportDialog } from '../../../shared/FallbackModals';
import { GuillocheSeal, type GuillocheSealStatus } from '../../../shared/GuillocheSeal';
import { verifyDualCertificateInBrowser } from '../../../shared/verifyClient';

export interface CertificateDrawerProps {
  waveId: string;
  certSha256: string;
  /** Optional pre-loaded certificate (for tests or immediate inspection without extra chunk round-trips) */
  initialCert?: DualCertificateV1 | null;
  onClose: () => void;
}

const ROW_HEIGHT = 24;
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

  // Download chunks from `getCertChunk` on open (if not pre-supplied) and verify in browser Worker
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

  const violatingBucketSet = useMemo(
    () => new Set<number>(report?.violatingBuckets ?? []),
    [report],
  );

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

  // Virtualized Potentials window
  const totalNodes = activeCert?.nodes.length ?? 0;
  const startRow = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 2);
  const visibleCount = Math.ceil(VIEW_HEIGHT / ROW_HEIGHT) + 5;
  const endRow = Math.min(totalNodes, startRow + visibleCount);

  return (
    <aside class="hs-drawer" aria-label="Dual optimality certificate verifier" data-testid="certificate-drawer">
      <div class="hs-drawer-head">
        <div>
          <div class="hs-meta">DUAL OPTIMALITY CERTIFICATE</div>
          <div class="hs-mono" style={{ fontSize: '12px', fontWeight: 600, color: 'var(--hs-optimal)' }}>
            WAVE {waveId.slice(0, 12)} · SHA8:{certSha256.slice(0, 8)}
          </div>
        </div>
        <button type="button" class="hs-btn hs-btn-icon" aria-label="Close certificate drawer" onClick={onClose}>
          ×
        </button>
      </div>

      <div class="hs-drawer-body">
        {/* 1. Signature Guilloche Security-Printed Rosette Seal (UI-D7) */}
        <div class="hs-section" style={{ alignItems: 'center' }}>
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

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
            <button
              type="button"
              class="hs-btn hs-btn-primary"
              disabled={!activeCert || verifying || loadingChunks}
              onClick={() => activeCert && void runVerify(activeCert)}
              data-testid="btn-reverify-browser"
            >
              {verifying ? 'Verifying in Browser…' : 'Re-verify in my browser'}
            </button>
            <button
              type="button"
              class="hs-btn"
              disabled={!activeCert}
              onClick={() => setExportOpen(true)}
            >
              Download certificate JSON
            </button>
          </div>

          {loadingChunks && <div class="hs-meta">Downloading certificate chunks ({chunkProgress ?? '…'})</div>}
          {error && (
            <div class="hs-meta" style={{ color: 'var(--hs-fault)' }}>
              {error}
            </div>
          )}
        </div>

        {/* 2. L1 / L2 / L3 Proof Summary Rows + Copyable SHA-256 */}
        <div class="hs-section">
          <h3 class="hs-section-title">VERIFICATION LEVELS (L1 · L2 · L3)</h3>
          <dl class="hs-explain-kv">
            <dt>L1 · Primal Feasibility &amp; Flow Conservation</dt>
            <dd style={{ color: report?.verification.conservationOk ? 'var(--hs-verified)' : 'var(--hs-fault)' }}>
              {report ? (report.verification.conservationOk ? 'PASS' : 'FAIL') : '—'}
            </dd>
            <dt>L1 · Dual Complementary Slackness (maxViolation)</dt>
            <dd style={{ color: report?.verification.maxViolation === 0 ? 'var(--hs-verified)' : 'var(--hs-fault)' }}>
              {report ? `${report.verification.maxViolation} (${report.verification.residualArcsChecked.toLocaleString()} arcs)` : '—'}
            </dd>
            <dt>L1 · Exact Integer Objective (cost60)</dt>
            <dd style={{ color: report?.verification.objectiveOk ? 'var(--hs-verified)' : 'var(--hs-fault)' }}>
              {report ? (report.verification.objectiveOk ? `${activeCert?.objective60.toLocaleString()} PASS` : 'MISMATCH') : '—'}
            </dd>
            <dt>L2 · Network Re-derivation from cert.inputs</dt>
            <dd style={{ color: report?.verification.networkOk ? 'var(--hs-verified)' : 'var(--hs-fault)' }}>
              {report ? (report.verification.networkOk ? 'EXACT MATCH' : 'DIVERGED') : '—'}
            </dd>
            <dt>L3 · Execution Environment</dt>
            <dd>
              {elapsedMs !== null
                ? `${ranInWorker ? 'Web Worker (pure src/core)' : 'Main thread (pure src/core)'} · ${elapsedMs} ms`
                : 'Pending'}
            </dd>
          </dl>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginTop: '4px' }}>
            <span class="hs-mono" style={{ fontSize: '10px', color: 'var(--hs-text-2)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              sha256: {report?.verification.certSha256 ?? certSha256}
            </span>
            <CopyButton value={report?.verification.certSha256 ?? certSha256} label="Copy SHA" compact />
          </div>
        </div>

        {/* 3. Local-Only Tamper Test (UI-D6 Beat 3 & `05` §6.4) */}
        <div class="hs-section" style={{ borderColor: tamperNote ? 'var(--hs-fault)' : 'var(--hs-line)' }}>
          <h3 class="hs-section-title">TAMPER TEST (LOCAL COPY ONLY — SERVER UNCHANGED)</h3>
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            <button
              type="button"
              class="hs-btn hs-btn-danger"
              disabled={!originalCert || verifying}
              onClick={() => onTamper('PERTURB_POTENTIAL')}
              data-testid="btn-tamper-potential"
            >
              Perturb potential −1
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
                Reset &amp; Re-knit Seal
              </button>
            )}
          </div>
          {tamperNote && (
            <div style={{ fontSize: '11px', color: 'var(--hs-fault)' }} data-testid="tamper-status">
              <strong>LOCAL TAMPER ACTIVE:</strong> {tamperNote}. Verifier detected{' '}
              <code>maxViolation = {report?.verification.maxViolation ?? 0}</code> (
              {report?.violatingArcs.length ?? 0} violating residual arc(s) across{' '}
              {report?.violatingBuckets.length ?? 0} fractured Guilloche bucket(s)).
            </div>
          )}
        </div>

        {/* 4. Log-Scale Reduced-Cost Histogram (`min rc`) */}
        {report && (
          <div class="hs-section">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 class="hs-section-title">REDUCED-COST HISTOGRAM (LOG SCALE)</h3>
              <span
                class="hs-mono"
                style={{
                  fontSize: '11px',
                  fontWeight: 600,
                  color: report.minReducedCost < 0 ? 'var(--hs-fault)' : 'var(--hs-verified)',
                }}
              >
                min rc = {report.minReducedCost}
              </span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              {report.histogram.map((bin) => {
                const pct = bin.count > 0 ? Math.max(4, Math.round((Math.log10(bin.count + 1) / Math.log10(maxHistCount + 1)) * 100)) : 0;
                return (
                  <div key={bin.label} class="hs-hist-row">
                    <span style={{ color: bin.isViolation ? 'var(--hs-fault)' : 'var(--hs-text-2)' }}>
                      {bin.label}
                    </span>
                    <div class="hs-hist-track">
                      <div
                        class="hs-hist-fill"
                        data-viol={bin.isViolation ? 'true' : 'false'}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <span style={{ textAlign: 'end', color: 'var(--hs-text-2)' }}>
                      {bin.count.toLocaleString()}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 5. Virtualized Potentials Table (`node id`, `u`) */}
        {activeCert && (
          <div class="hs-section">
            <h3 class="hs-section-title">DUAL POTENTIALS ({totalNodes.toLocaleString()} NODES — VIRTUALIZED)</h3>
            <div
              class="hs-virt-potentials"
              onScroll={(e) => setScrollTop((e.currentTarget as HTMLDivElement).scrollTop)}
            >
              <div style={{ height: `${totalNodes * ROW_HEIGHT}px`, position: 'relative' }}>
                <table
                  class="hs-table"
                  style={{ position: 'absolute', top: `${startRow * ROW_HEIGHT}px`, left: 0, right: 0 }}
                >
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
                        <tr key={idx} style={{ height: `${ROW_HEIGHT}px` }}>
                          <td class="hs-mono">{idx}</td>
                          <td class="hs-mono">{nodeName}</td>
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
        <div class="hs-section">
          <h3 class="hs-section-title">OPTIMALITY THEOREM (SSOT §4.4.5)</h3>
          <p style={{ margin: 0, fontSize: '11px', color: 'var(--hs-text-2)' }}>
            By Linear Programming Strong Duality for Minimum-Cost Network Flow, a feasible integer flow{' '}
            <code class="hs-mono">f</code> with node potentials <code class="hs-mono">u</code> is globally optimal if
            and only if every residual arc <code class="hs-mono">(a, b)</code> satisfies{' '}
            <code class="hs-mono">c(a,b) + u[a] − u[b] ≥ 0</code> (exact integer arithmetic in{' '}
            <code class="hs-mono">cost60 = 1/60 cent</code> units, zero floating-point rounding).
          </p>
        </div>
      </div>

      <JsonExportDialog
        open={exportOpen}
        title="Dual Optimality Certificate JSON"
        filename={`hotswap-cert-${waveId.slice(0, 12)}-${certSha256.slice(0, 8)}.json`}
        jsonText={activeCert ? JSON.stringify(activeCert, null, 2) : ''}
        onClose={() => setExportOpen(false)}
      />
    </aside>
  );
}
