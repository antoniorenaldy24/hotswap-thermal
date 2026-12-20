/**
 * Iframe-Sandbox-Safe Clipboard & JSON Export Helpers (`05` §6.0 UI-D8).
 *
 * Forge Custom UI iframes may restrict `navigator.clipboard` or `<a download>` / `blob:` URIs.
 * - `CopyButton`: tries Clipboard API; on rejection exposes a pre-selected read-only input with `⌘C / Ctrl+C`.
 * - `JsonExportDialog`: uses native `<dialog>.showModal()` with Select-All + CopyButton (zero `blob:` URIs).
 */
import { useEffect, useRef, useState } from 'preact/hooks';

export interface CopyButtonProps {
  value: string;
  label?: string;
  copiedLabel?: string;
  compact?: boolean;
}

export function CopyButton({ value, label = 'Copy', copiedLabel = 'Copied', compact = false }: CopyButtonProps) {
  const [state, setState] = useState<'IDLE' | 'COPIED' | 'FALLBACK'>('IDLE');
  const fallbackRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (state === 'FALLBACK' && fallbackRef.current) {
      fallbackRef.current.focus();
      fallbackRef.current.select();
    }
  }, [state]);

  const onCopy = async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        setState('COPIED');
        window.setTimeout(() => setState('IDLE'), 1800);
        return;
      }
      setState('FALLBACK');
    } catch {
      setState('FALLBACK');
    }
  };

  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', gap: '4px' }}>
      <button
        type="button"
        class={`hs-btn ${compact ? 'hs-btn-icon' : ''} ${state === 'COPIED' ? 'hs-btn-verified' : ''}`}
        onClick={() => void onCopy()}
      >
        {state === 'COPIED' ? copiedLabel : label}
      </button>
      {state === 'FALLBACK' && (
        <span class="hs-copy-fallback-box">
          <input
            ref={fallbackRef}
            type="text"
            readOnly
            value={value}
            class="hs-copy-fallback-input"
            aria-label="Press Cmd+C or Ctrl+C to copy"
            onFocus={(e) => (e.currentTarget as HTMLInputElement).select()}
          />
          <span class="hs-meta">⌘C / Ctrl+C</span>
        </span>
      )}
    </span>
  );
}

export interface JsonExportDialogProps {
  open: boolean;
  title: string;
  filename: string;
  jsonText: string;
  onClose: () => void;
}

export function JsonExportDialog({ open, title, filename, jsonText, onClose }: JsonExportDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      if (typeof dlg.showModal === 'function') {
        dlg.showModal();
      } else {
        dlg.setAttribute('open', '');
      }
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      class="hs-dialog"
      aria-labelledby="hs-json-export-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div class="hs-dialog-head">
        <div>
          <div id="hs-json-export-title" class="hs-meta" style={{ color: 'var(--hs-text-1)' }}>
            {title}
          </div>
          <div class="hs-meta">{filename}</div>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <button
            type="button"
            class="hs-btn"
            onClick={() => {
              textareaRef.current?.focus();
              textareaRef.current?.select();
            }}
          >
            Select All
          </button>
          <CopyButton value={jsonText} label="Copy JSON" />
          <button type="button" class="hs-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
      <div class="hs-dialog-body">
        <p class="hs-meta" style={{ margin: '0 0 8px' }}>
          Sandbox-safe export (zero blob: URI). Copy or save directly as {filename}.
        </p>
        <textarea
          ref={textareaRef}
          readOnly
          value={jsonText}
          rows={18}
          aria-label={`${title} JSON content`}
          class="hs-input"
          style={{ width: '100%', resize: 'vertical', lineHeight: 1.4 }}
        />
      </div>
    </dialog>
  );
}
