/**
 * `rack-wall-ui` Multi-Surface Code-Split Entrypoint (`UI-D8`).
 *
 * Branches cleanly on `view.getContext().moduleKey` so:
 * - `wave-custody-panel` loads ONLY the lightweight `issue-panel` chunk (`<= 60 KiB` gzipped)
 * - `hotswap-admin` loads `admin-page`
 * - `rack-wall-page` loads the full 60fps `GlobalPage`
 */
import { render, type ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import '../../shared/styles/fonts.css';
import '../../shared/styles/tokens.css';
import './styles/rack-wall.css';
import {
  attachCspViolationMonitor,
  initForgeEnvironment,
  type CspViolationRecord,
  type ForgeEnvironment,
} from '../../shared/bridge';

interface SurfaceBagProps {
  history: ForgeEnvironment['history'];
  extension: Record<string, unknown>;
  cspViolations: readonly CspViolationRecord[];
}

function AppRouter() {
  const [env, setEnv] = useState<ForgeEnvironment | null>(null);
  const [Surface, setSurface] = useState<ComponentType<SurfaceBagProps> | null>(null);
  const [cspViolations, setCspViolations] = useState<CspViolationRecord[]>([]);
  const [bootError, setBootError] = useState<string | null>(null);

  useEffect(() => {
    return attachCspViolationMonitor((v: CspViolationRecord) => {
      setCspViolations((prev) => [...prev.slice(-19), v]);
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      try {
        // Peek context first so globalPage stays strictly dark ("Drawing Set" dark sheet)
        // while issuePanel & adminPage respect host light/dark theme (`05` §6.1).
        const initialEnv = await initForgeEnvironment({ forceDark: false });
        if (cancelled) return;
        const isGlobal = initialEnv.moduleKey === 'rack-wall-page';
        if (isGlobal && typeof document !== 'undefined') {
          document.documentElement.dataset.hsTheme = 'dark';
        }
        setEnv(initialEnv);

        if (initialEnv.moduleKey === 'wave-custody-panel') {
          const mod = await import('./surfaces/IssuePanel');
          const Comp = mod.default;
          if (!cancelled) {
            setSurface(() => (p: SurfaceBagProps) => <Comp extension={p.extension} />);
          }
        } else if (initialEnv.moduleKey === 'hotswap-admin') {
          const mod = await import('./surfaces/AdminPage');
          const Comp = mod.default;
          if (!cancelled) {
            setSurface(() => () => <Comp />);
          }
        } else if (initialEnv.moduleKey === 'hotswap-proof-card') {
          const mod = await import('./surfaces/ConfluenceProofCard');
          const Comp = mod.default;
          if (!cancelled) {
            setSurface(() => (p: SurfaceBagProps) => <Comp extension={p.extension} />);
          }
        } else if (initialEnv.moduleKey === 'hotswap-postmortem-act') {
          const mod = await import('./surfaces/ConfluencePostmortemAction');
          const Comp = mod.default;
          if (!cancelled) {
            setSurface(() => () => <Comp />);
          }
        } else if (initialEnv.moduleKey === 'hotswap-noc-widget') {
          const mod = await import('./surfaces/NocWidget');
          const Comp = mod.default;
          if (!cancelled) {
            setSurface(() => () => <Comp />);
          }
        } else if (initialEnv.moduleKey === 'hotswap-dispatch-board') {
          const mod = await import('./surfaces/DispatchBoardPage');
          const Comp = mod.default;
          if (!cancelled) {
            setSurface(() => () => <Comp />);
          }
        } else {
          const mod = await import('./surfaces/GlobalPage');
          const Comp = mod.default;
          if (!cancelled) {
            setSurface(() => (p: SurfaceBagProps) => (
              <Comp history={p.history} cspViolations={p.cspViolations} />
            ));
          }
        }
      } catch (err) {
        if (!cancelled) setBootError(err instanceof Error ? err.message : String(err));
      }
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, []);

  if (bootError) {
    return (
      <div class="hs-panel-surface" role="alert">
        <span class="hs-label hs-text-fault">
          HOTSWAP-THERMAL boot error: {bootError}
        </span>
      </div>
    );
  }

  if (!env || !Surface) {
    return (
      <div class="hs-panel-surface">
        <span class="hs-meta">Loading HOTSWAP-THERMAL surface…</span>
      </div>
    );
  }

  const ActiveSurface = Surface;
  return (
    <ActiveSurface
      history={env.history}
      extension={env.extension}
      cspViolations={cspViolations}
    />
  );
}

const root = document.getElementById('app');
if (root) {
  render(<AppRouter />, root);
}
