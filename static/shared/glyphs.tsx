/**
 * Path-Drawn State Glyphs for Canvas 2D and SVG (`05` §6.0 UI-D3 & §6.1).
 *
 * NEVER relies on Unicode font glyphs (`⊘ ⇄ × ✓ !`) which risk tofu rendering across OS fonts.
 * Every state glyph is drawn deterministically using crisp vector paths.
 */

export type StateGlyphKind =
  | 'FAULT_X'
  | 'WARN_BANG'
  | 'BAY_SLASH'
  | 'SWAP_ARROWS'
  | 'VERIFIED_CHECK'
  | 'DRIFT_STALE'
  | 'DRIFT_UNRECORDED'
  | 'DRIFT_WALKDOWN'
  | 'DRIFT_CONFLICT'
  | 'DRIFT_UNOBSERVED';

/**
 * Draw a state glyph centered at `(cx, cy)` with bounding `size` (px) on Canvas 2D.
 */
export function drawStateGlyphCanvas(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  kind: StateGlyphKind,
  cx: number,
  cy: number,
  size: number,
  strokeColor: string,
): void {
  const r = size * 0.34;
  ctx.save();
  ctx.strokeStyle = strokeColor;
  ctx.fillStyle = strokeColor;
  ctx.lineWidth = Math.max(1.1, size * 0.13);
  ctx.lineCap = 'square';
  ctx.lineJoin = 'miter';
  ctx.beginPath();

  switch (kind) {
    case 'FAULT_X': {
      ctx.moveTo(cx - r, cy - r);
      ctx.lineTo(cx + r, cy + r);
      ctx.moveTo(cx + r, cy - r);
      ctx.lineTo(cx - r, cy + r);
      ctx.stroke();
      break;
    }
    case 'WARN_BANG': {
      ctx.moveTo(cx, cy - r * 1.05);
      ctx.lineTo(cx, cy + r * 0.25);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy + r * 0.82, Math.max(0.9, size * 0.08), 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'BAY_SLASH': {
      ctx.arc(cx, cy, r * 1.05, 0, Math.PI * 2);
      ctx.moveTo(cx - r * 0.78, cy + r * 0.78);
      ctx.lineTo(cx + r * 0.78, cy - r * 0.78);
      ctx.stroke();
      break;
    }
    case 'SWAP_ARROWS': {
      const yTop = cy - r * 0.42;
      const yBot = cy + r * 0.42;
      ctx.moveTo(cx - r, yTop);
      ctx.lineTo(cx + r, yTop);
      ctx.moveTo(cx + r * 0.45, yTop - r * 0.42);
      ctx.lineTo(cx + r, yTop);
      ctx.lineTo(cx + r * 0.45, yTop + r * 0.42);

      ctx.moveTo(cx + r, yBot);
      ctx.lineTo(cx - r, yBot);
      ctx.moveTo(cx - r * 0.45, yBot - r * 0.42);
      ctx.lineTo(cx - r, yBot);
      ctx.lineTo(cx - r * 0.45, yBot + r * 0.42);
      ctx.stroke();
      break;
    }
    case 'VERIFIED_CHECK': {
      ctx.moveTo(cx - r * 0.95, cy + r * 0.05);
      ctx.lineTo(cx - r * 0.2, cy + r * 0.8);
      ctx.lineTo(cx + r * 1.05, cy - r * 0.75);
      ctx.stroke();
      break;
    }
    case 'DRIFT_STALE': {
      // Clock / refresh notch
      ctx.arc(cx, cy, r, -Math.PI * 0.5, Math.PI * 1.15);
      ctx.moveTo(cx, cy - r * 0.55);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx + r * 0.45, cy + r * 0.25);
      ctx.stroke();
      break;
    }
    case 'DRIFT_UNRECORDED': {
      // Plus inside square corner
      ctx.moveTo(cx - r, cy);
      ctx.lineTo(cx + r, cy);
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx, cy + r);
      ctx.stroke();
      break;
    }
    case 'DRIFT_WALKDOWN': {
      // Triangle hazard outline
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx + r, cy + r * 0.85);
      ctx.lineTo(cx - r, cy + r * 0.85);
      ctx.closePath();
      ctx.stroke();
      break;
    }
    case 'DRIFT_CONFLICT': {
      // Diamond outline
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx + r, cy);
      ctx.lineTo(cx, cy + r);
      ctx.lineTo(cx - r, cy);
      ctx.closePath();
      ctx.stroke();
      break;
    }
    case 'DRIFT_UNOBSERVED': {
      // Horizontal dash
      ctx.moveTo(cx - r * 0.9, cy);
      ctx.lineTo(cx + r * 0.9, cy);
      ctx.stroke();
      break;
    }
  }
  ctx.restore();
}

/** Canonical SVG path data on a `0 0 12 12` viewBox for UI badges, legends, and cut-sheets. */
export const STATE_GLYPH_SVG_PATHS: Record<StateGlyphKind, string> = {
  FAULT_X: 'M3 3 L9 9 M9 3 L3 9',
  WARN_BANG: 'M6 2.2 L6 7.1 M6 9.1 L6 9.9',
  BAY_SLASH: 'M6 1.8 A4.2 4.2 0 1 0 6 10.2 A4.2 4.2 0 1 0 6 1.8 M3.1 8.9 L8.9 3.1',
  SWAP_ARROWS: 'M2.2 4.2 L9.8 4.2 M7.5 2.4 L9.8 4.2 L7.5 6.0 M9.8 7.8 L2.2 7.8 M4.5 6.0 L2.2 7.8 L4.5 9.6',
  VERIFIED_CHECK: 'M2.4 6.2 L5.0 8.8 L9.8 3.2',
  DRIFT_STALE: 'M6 2.2 A3.8 3.8 0 1 1 2.4 7.2 M6 3.8 L6 6.2 L7.8 7.1',
  DRIFT_UNRECORDED: 'M6 2.5 L6 9.5 M2.5 6 L9.5 6',
  DRIFT_WALKDOWN: 'M6 2.2 L9.8 9.2 L2.2 9.2 Z',
  DRIFT_CONFLICT: 'M6 2.1 L9.9 6 L6 9.9 L2.1 6 Z',
  DRIFT_UNOBSERVED: 'M2.5 6 L9.5 6',
};

export interface StateGlyphSvgProps {
  kind: StateGlyphKind;
  size?: number;
  color?: string;
  label?: string;
}

export function StateGlyphSvg({ kind, size = 12, color = 'currentColor', label }: StateGlyphSvgProps) {
  const isDecorative = !label;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      role={isDecorative ? undefined : 'img'}
      aria-hidden={isDecorative ? 'true' : undefined}
      aria-label={label}
    >
      <path
        d={STATE_GLYPH_SVG_PATHS[kind]}
        stroke={color}
        stroke-width="1.5"
        stroke-linecap="square"
        stroke-linejoin="miter"
      />
    </svg>
  );
}
