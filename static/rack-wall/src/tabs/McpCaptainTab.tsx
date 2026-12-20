/**
 * Sheet 5/5 — MCP Console & Cage Captain Tab (lazy chunk `tab-mcp`; full interactive workflows built in WP-12).
 */
import type { TabShellProps } from './WavesTab';

export default function McpCaptainTab({ hall }: TabShellProps) {
  return (
    <section class="hs-panel-surface" aria-label="MCP Console and Cage Captain Sheet">
      <div class="hs-banner">
        <div>
          <div class="hs-meta">SHEET 5/5 · 9-TOOL asUser() MCP CONSOLE &amp; CAGE CAPTAIN COPILOT</div>
          <div class="hs-mono" style={{ fontSize: '14px', fontWeight: 600 }}>
            HALL {hall} · DETERMINISTIC TOOL DISPATCH
          </div>
        </div>
        <span class="hs-chip hs-chip-opt">WP-12 WORKSPACE READY</span>
      </div>
      <p class="hs-meta">
        Live capability banner, 9-tool jitless zod MCP Console, and in-app Cage Captain mount here.
      </p>
    </section>
  );
}
