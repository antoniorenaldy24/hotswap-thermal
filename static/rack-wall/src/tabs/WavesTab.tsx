/**
 * Sheet 2/5 — Waves & Custody Tab (lazy chunk `tab-waves`; full interactive workflows built in WP-12).
 */
export interface TabShellProps {
  hall: string;
  opsProjectKey: string | null;
}

export default function WavesTab({ hall, opsProjectKey }: TabShellProps) {
  return (
    <section class="hs-panel-surface" aria-label="Waves and Custody Sheet">
      <div class="hs-banner">
        <div>
          <div class="hs-meta">SHEET 2/5 · WAVES &amp; SIGNED CUSTODY LEDGER</div>
          <div class="hs-mono" style={{ fontSize: '14px', fontWeight: 600 }}>
            HALL {hall} · OPS {opsProjectKey ?? 'UNCONFIGURED'}
          </div>
        </div>
        <span class="hs-chip hs-chip-opt">WP-12 WORKSPACE READY</span>
      </div>
      <p class="hs-meta">
        Wave list, printable QR cut-sheet, Ed25519 custody timeline, NOC simulator, and RMA Lineage Concentric Rings mount here.
      </p>
    </section>
  );
}
