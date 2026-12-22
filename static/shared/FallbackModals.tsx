/**
 * Iframe-Sandbox-Safe Clipboard & JSON Export Helpers (`05` v2.2 UI-D8, UI-V2-02).
 * Zero JSX `style={{}}` props; sentence case copy; accessible dismiss controls.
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
    <span class="hs-col-tight">
      <button
        type="button"
        class={`hs-btn ${compact ? 'hs-btn-sm' : ''} ${state === 'COPIED' ? 'hs-btn-verified' : ''}`}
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
          <span class="hs-note">⌘C / Ctrl+C</span>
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
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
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
        <div class="hs-col-tight">
          <div id="hs-json-export-title" class="hs-section-title">
            {title}
          </div>
          <div class="hs-id hs-ink-2">{filename}</div>
        </div>
        <div class="hs-row">
          <button
            type="button"
            class="hs-btn"
            onClick={() => {
              textareaRef.current?.focus();
              textareaRef.current?.select();
            }}
          >
            Select all
          </button>
          <CopyButton value={jsonText} label="Copy JSON" />
          <button type="button" class="hs-btn hs-btn-quiet" aria-label="Dismiss" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
      <div class="hs-dialog-body hs-col">
        <p class="hs-label hs-m-0">
          Copy the JSON, or select all and save it as <span class="hs-id">{filename}</span>.
        </p>
        <textarea
          ref={textareaRef}
          readOnly
          value={jsonText}
          rows={18}
          aria-label={`${title} JSON content`}
          class="hs-textarea"
        />
      </div>
    </dialog>
  );
}
