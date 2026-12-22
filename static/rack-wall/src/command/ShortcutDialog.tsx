/**
 * Keyboard Shortcut Sheet Dialog (`?` key, `05` v2.2 §6.3, UI-V2-02, UI-V2-12).
 * Uses native `<dialog>.showModal()`, sentence case, zero cyan, zero JSX `style={{}}`.
 */
import { useEffect, useRef } from 'preact/hooks';

export interface ShortcutDialogProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS: ReadonlyArray<{ key: string; desc: string }> = [
  { key: 'Arrows', desc: 'Move GPU slot selection across the rack wall' },
  { key: 'Enter', desc: 'Open slot inspector drawer for the selected GPU' },
  { key: 'Esc', desc: 'Close the active drawer, dialog, or exit tilt view' },
  { key: '/', desc: 'Focus slot or serial search (400 ms fly-to)' },
  { key: 's', desc: 'Plan swaps (min-cost flow with dual certificate)' },
  { key: 'g', desc: 'Cycle Greedy / Certified / Both assignment arcs' },
  { key: 't', desc: 'Toggle Hall Tilt read-only 3D lens and parabolic arcs' },
  { key: 'c', desc: 'Open certificate drawer and browser verifier' },
  { key: 'Shift + Click / Drag', desc: 'Multi-select or lasso GPUs for scoped swap planning' },
  { key: 'Wheel / Space + Drag', desc: 'Zoom 1×–6× around pointer and pan rack wall' },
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
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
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
        <div class="hs-col-tight">
          <h2 id="hs-shortcuts-title" class="hs-section-title">
            Keyboard shortcuts
          </h2>
          <span class="hs-note">Click inside the rack wall first so Jira gives focus to the stage.</span>
        </div>
        <button type="button" class="hs-btn" onClick={onClose}>
          Close <kbd>Esc</kbd>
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
                <td class="hs-nowrap">
                  <kbd>{s.key}</kbd>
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
