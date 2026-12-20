/**
 * Sheet 3/5 — RMA & Lots Tab (lazy chunk `tab-rma`; full interactive workflows built in WP-12).
 */
import type { TabShellProps } from './WavesTab';

export default function RmaLotsTab({ hall }: TabShellProps) {
  return (
    <section class="hs-panel-surface" aria-label="RMA and Lots Sheet">
      <div class="hs-banner">
        <div>
          <div class="hs-meta">SHEET 3/5 · RMA EVIDENCE BOARD &amp; BETA-BINOMIAL LOT FOREST PLOT</div>
          <div class="hs-mono" style={{ fontSize: '14px', fontWeight: 600 }}>
            HALL {hall} · LOT RELIABILITY POSTERIOR
          </div>
        </div>
        <span class="hs-chip hs-chip-opt">WP-12 WORKSPACE READY</span>
      </div>
      <p class="hs-meta">
        Evidence-gated RMA state columns and Beta-Binomial 95% CrI forest plot mount here.
      </p>
    </section>
  );
}
