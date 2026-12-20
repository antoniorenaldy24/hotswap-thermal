/**
 * Keyboard Shortcut Sheet Dialog (`?` key, `05_UI_UX_REALTIME_DEMO.md` §6.3).
 * Uses native `<dialog>.showModal()` for automatic focus trapping & Escape handling (Modern Web Guidance).
 */
import { useEffect, useRef } from 'preact/hooks';

export interface ShortcutDialogProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS: ReadonlyArray<{ key: string; desc: string }> = [
  { key: 'Arrows', desc: 'Move GPU slot selection across the Rack Wall' },
  { key: 'Enter', desc: 'Open Slot Inspector drawer for selected GPU' },
  { key: 'Esc', desc: 'Close active drawer, dialog, or exit Hall Tilt' },
  { key: '/', desc: 'Focus serial / slot path search (400 ms fly-to)' },
  { key: 's', desc: 'Solve optimal swap wave (MCF + Dual Certificate)' },
  { key: 'g', desc: 'Cycle Greedy / Optimal / Both assignment arrows' },
  { key: 't', desc: 'Toggle Hall Tilt read-only 3D lens & parabolic arcs' },
  { key: 'c', desc: 'Open Dual Certificate drawer & Guilloche verifier' },
  { key: 'Shift + Click / Drag', desc: 'Multi-select or lasso GPUs for scoped Solve' },
  { key: 'Wheel / Space + Drag', desc: 'Zoom 1×–6× around pointer & pan Rack Wall' },
  { key: '?', desc: 'Toggle this keyboard shortcut sheet' },
];

export function ShortcutDialog({ open, onClose }: ShortcutDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      if (typeof dlg.showModal === 'function') dlg.showModal();
      else dlg.setAttribute('open', '');
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={ref}
      class="hs-dialog"
      aria-labelledby="hs-shortcuts-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div class="hs-dialog-head">
        <h2 id="hs-shortcuts-title" class="hs-meta" style={{ margin: 0, color: 'var(--hs-text-1)' }}>
          KEYBOARD MAP · HOTSWAP-THERMAL (CLICK INSIDE STAGE FOR IFRAME FOCUS)
        </h2>
        <button type="button" class="hs-btn" onClick={onClose}>
          Close (Esc)
        </button>
      </div>
      <div class="hs-dialog-body">
        <table class="hs-table">
          <thead>
            <tr>
              <th scope="col">Key</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {SHORTCUTS.map((s) => (
              <tr key={s.key}>
                <td class="hs-mono" style={{ color: 'var(--hs-optimal)', fontWeight: 600 }}>
                  {s.key}
                </td>
                <td>{s.desc}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </dialog>
  );
}
