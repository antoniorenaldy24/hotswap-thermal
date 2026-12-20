/**
 * Sheet 4/5 — Log Drop & Drift Tab (lazy chunk `tab-logdrift`; full interactive workflows built in WP-12).
 */
import type { TabShellProps } from './WavesTab';

export default function LogDriftTab({ hall }: TabShellProps) {
  return (
    <section class="hs-panel-surface" aria-label="Log Drop and Drift Sheet">
      <div class="hs-banner">
        <div>
          <div class="hs-meta">SHEET 4/5 · LIVE LOG DROP PARSER &amp; 3-WAY NETBOX DRIFT RADAR</div>
          <div class="hs-mono" style={{ fontSize: '14px', fontWeight: 600 }}>
            HALL {hall} · BIDIRECTIONAL DCIM RECONCILIATION
          </div>
        </div>
        <span class="hs-chip hs-chip-opt">WP-12 WORKSPACE READY</span>
      </div>
      <p class="hs-meta">
        dmesg / nvidia-smi / dcgmi drop zone, FLIP beam commit animation, Drift Radar donut, and signed NetBox bridge viewer mount here.
      </p>
    </section>
  );
}
