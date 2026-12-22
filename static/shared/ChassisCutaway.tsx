/**
 * Precomputed Isometric SVG 8-GPU Node Chassis Cutaway (`05` v2.2 UI-D5, UI-V2-07 §5.2).
 *
 * Shared between the Rack Wall Slot Drawer and Mobile JSM Portal Cut-Sheet:
 * - Full-bleed drawer hero (zero outer box).
 * - Three flat shading tones per isometric face (top `--hs-raise`, lit side `--hs-surface`, far side `--hs-ground`).
 * - Three stroke weights (structure `1.2`, part `0.85`, fin/hatch `0.65`).
 * - Only the target bay carries state color (never cyan `--hs-optimal`, which is reserved for certified artifacts).
 * - Leader callout to the top margin (`GPU {n} · {state}`); honestly labeled `"Schematic"`.
 */
import type { BayState, CoolingClass, SlotState } from '../../src/contracts/enums';
import { STATE_GLYPH_SVG_PATHS, type StateGlyphKind } from './glyphs';

export interface ChassisBayCoord {
  gpuNumber: number; // 1..8 (G01..G08)
  x: number;
  y: number;
  label: string;
}

export const CHASSIS_BAY_MAPS: Record<string, readonly ChassisBayCoord[]> = {
  'HGX-H100-8GPU': [
    { gpuNumber: 1, x: 102, y: 108, label: 'G01' },
    { gpuNumber: 2, x: 140, y: 86, label: 'G02' },
    { gpuNumber: 3, x: 178, y: 64, label: 'G03' },
    { gpuNumber: 4, x: 216, y: 42, label: 'G04' },
    { gpuNumber: 5, x: 146, y: 134, label: 'G05' },
    { gpuNumber: 6, x: 184, y: 112, label: 'G06' },
    { gpuNumber: 7, x: 222, y: 90, label: 'G07' },
    { gpuNumber: 8, x: 260, y: 68, label: 'G08' },
  ],
  'HGX-H200-8GPU': [
    { gpuNumber: 1, x: 102, y: 108, label: 'G01' },
    { gpuNumber: 2, x: 140, y: 86, label: 'G02' },
    { gpuNumber: 3, x: 178, y: 64, label: 'G03' },
    { gpuNumber: 4, x: 216, y: 42, label: 'G04' },
    { gpuNumber: 5, x: 146, y: 134, label: 'G05' },
    { gpuNumber: 6, x: 184, y: 112, label: 'G06' },
    { gpuNumber: 7, x: 222, y: 90, label: 'G07' },
    { gpuNumber: 8, x: 260, y: 68, label: 'G08' },
  ],
  'HGX-B200-8GPU-LC': [
    { gpuNumber: 1, x: 102, y: 108, label: 'G01' },
    { gpuNumber: 2, x: 140, y: 86, label: 'G02' },
    { gpuNumber: 3, x: 178, y: 64, label: 'G03' },
    { gpuNumber: 4, x: 216, y: 42, label: 'G04' },
    { gpuNumber: 5, x: 146, y: 134, label: 'G05' },
    { gpuNumber: 6, x: 184, y: 112, label: 'G06' },
    { gpuNumber: 7, x: 222, y: 90, label: 'G07' },
    { gpuNumber: 8, x: 260, y: 68, label: 'G08' },
  ],
};

export interface ChassisCutawayProps {
  chassisType: string;
  coolingClass: CoolingClass;
  activeGpuNumber: number;
  slotState?: SlotState;
  bayState?: BayState;
  nodePath?: string;
  traySlid?: boolean;
}

function activeBayVisual(slotState?: SlotState, bayState?: BayState): {
  stroke: string;
  fill: string;
  glyph: StateGlyphKind | null;
  statusNote: string;
} {
  if (bayState === 'QUARANTINED') {
    return { stroke: 'var(--hs-bay)', fill: 'var(--hs-bay-fill)', glyph: 'BAY_SLASH', statusNote: 'Bay quarantined' };
  }
  if (bayState === 'INSPECTION') {
    return { stroke: 'var(--hs-bay)', fill: 'var(--hs-bay-fill)', glyph: 'BAY_SLASH', statusNote: 'Bay inspection' };
  }
  if (slotState === 'FAULTED') {
    return { stroke: 'var(--hs-fault)', fill: 'var(--hs-fault-fill)', glyph: 'FAULT_X', statusNote: 'Faulted' };
  }
  if (slotState === 'WARN') {
    return { stroke: 'var(--hs-warn)', fill: 'var(--hs-warn-fill)', glyph: 'WARN_BANG', statusNote: 'Warning' };
  }
  if (slotState === 'SWAP_IN_PROGRESS') {
    return { stroke: 'var(--hs-ink-1)', fill: 'var(--hs-raise)', glyph: 'SWAP_ARROWS', statusNote: 'Swapping' };
  }
  return { stroke: 'var(--hs-ink-1)', fill: 'var(--hs-raise)', glyph: null, statusNote: 'Healthy' };
}

export function parseGpuNumberFromSlotPath(slotPath: string): number {
  const m = /\.G(\d{1,2})$/i.exec(slotPath);
  if (!m) return 1;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 && n <= 8 ? n : 1;
}

export function ChassisCutaway({
  chassisType,
  coolingClass,
  activeGpuNumber,
  slotState = 'HEALTHY',
  bayState = 'OK',
  nodePath,
  traySlid = true,
}: ChassisCutawayProps) {
  const bays = CHASSIS_BAY_MAPS[chassisType] ?? CHASSIS_BAY_MAPS['HGX-H100-8GPU']!;
  const active = activeBayVisual(slotState, bayState);
  const activeBay = bays.find((b) => b.gpuNumber === activeGpuNumber) ?? bays[0]!;
  const isLiquid = coolingClass === 'LIQUID_CDU';

  return (
    <figure class="hs-chassis-figure" data-cooling={coolingClass} data-chassis={chassisType}>
      <svg
        class="hs-chassis-svg"
        viewBox="0 0 360 210"
        fill="none"
        role="img"
        aria-label={`Schematic isometric cutaway of ${chassisType} (${isLiquid ? 'liquid CDU manifold' : 'air cooled'}) highlighting GPU ${activeGpuNumber}`}
      >
        <title>
          Schematic {chassisType} ({coolingClass}) — GPU {activeGpuNumber}
        </title>

        {/* Stationary rack slide rails */}
        <path d="M30 132 L212 26" stroke="var(--hs-rule)" stroke-width="0.85" stroke-dasharray="4 3" />
        <path d="M138 194 L320 88" stroke="var(--hs-rule)" stroke-width="0.85" stroke-dasharray="4 3" />

        {/* Single-group sliding node tray */}
        <g class="hs-chassis-tray" data-slid={traySlid ? 'true' : 'false'}>
          {/* Chassis outer isometric tray shell: 3 distinct flat faces (top/lit/far) */}
          <polygon
            points="54,124 224,26 322,82 152,180"
            fill="var(--hs-raise)"
            stroke="var(--hs-edge)"
            stroke-width="1.2"
          />
          <polygon
            points="54,124 152,180 152,191 54,135"
            fill="var(--hs-surface)"
            stroke="var(--hs-edge)"
            stroke-width="1.2"
          />
          <polygon
            points="152,180 322,82 322,93 152,191"
            fill="var(--hs-ground)"
            stroke="var(--hs-edge)"
            stroke-width="1.2"
          />

          {/* Cooling layer swap: AIR fan wall vs LIQUID_CDU manifolds (achromatic supply + muted warm return) */}
          {isLiquid ? (
            <g data-cooling-layer="LIQUID_CDU">
              <path d="M76 116 L236 24" stroke="var(--hs-ink-1)" stroke-width="1.6" />
              <path d="M168 169 L328 77" stroke="var(--hs-ink-2)" stroke-width="1.2" stroke-dasharray="4 2" />
              <rect x="233" y="18" width="9" height="9" fill="var(--hs-surface)" stroke="var(--hs-ink-1)" stroke-width="1" />
              <rect x="319" y="71" width="9" height="9" fill="var(--hs-surface)" stroke="var(--hs-ink-2)" stroke-width="1" />
              <text x="246" y="23" fill="var(--hs-ink-2)" font-family="Instrument Sans, sans-serif" font-size="9" font-weight="500">
                CDU quick-disconnect
              </text>
            </g>
          ) : (
            <g data-cooling-layer="AIR">
              {[0, 1, 2, 3].map((f) => {
                const x0 = 64 + f * 21;
                const y0 = 132 + f * 12;
                const pts = `${x0},${y0} ${x0 + 15},${y0 + 8.6} ${x0 + 15},${y0 + 15.6} ${x0},${y0 + 7}`;
                return (
                  <polygon
                    key={f}
                    points={pts}
                    fill="var(--hs-ground)"
                    stroke="var(--hs-ink-3)"
                    stroke-width="0.85"
                  />
                );
              })}
              <text x="54" y="198" fill="var(--hs-ink-3)" font-family="Instrument Sans, sans-serif" font-size="9">
                Air intake
              </text>
            </g>
          )}

          {/* 8 Isometric SXM GPU bays — only the active target bay carries state color */}
          {bays.map((b) => {
            const isActive = b.gpuNumber === activeGpuNumber;
            const fill = isActive ? active.fill : 'var(--hs-cell)';
            const stroke = isActive ? active.stroke : 'var(--hs-edge)';
            const topPts = `${b.x},${b.y} ${b.x + 28},${b.y - 16} ${b.x + 52},${b.y - 2} ${b.x + 24},${b.y + 14}`;
            const leftPts = `${b.x},${b.y} ${b.x + 24},${b.y + 14} ${b.x + 24},${b.y + 21} ${b.x},${b.y + 7}`;
            const rightPts = `${b.x + 24},${b.y + 14} ${b.x + 52},${b.y - 2} ${b.x + 52},${b.y + 5} ${b.x + 24},${b.y + 21}`;

            return (
              <g key={b.gpuNumber} data-bay-gpu={b.label} data-active={isActive ? 'true' : 'false'}>
                <polygon points={leftPts} fill="var(--hs-surface)" stroke={stroke} stroke-width="0.85" />
                <polygon points={rightPts} fill="var(--hs-ground)" stroke={stroke} stroke-width="0.85" />
                <polygon
                  points={topPts}
                  fill={fill}
                  stroke={stroke}
                  stroke-width={isActive ? '1.6' : '0.85'}
                />

                {/* Air heatsink fins or liquid coldplate channels (<1px hatch weight) */}
                {isLiquid ? (
                  <path
                    d={`M${b.x + 12} ${b.y + 1} L${b.x + 36} ${b.y - 11} M${b.x + 18} ${b.y + 5} L${b.x + 42} ${b.y - 7}`}
                    stroke={isActive ? active.stroke : 'var(--hs-ink-3)'}
                    stroke-width="0.65"
                    opacity={isActive ? 0.85 : 0.35}
                  />
                ) : (
                  <path
                    d={`M${b.x + 10} ${b.y - 1} L${b.x + 30} ${b.y + 10} M${b.x + 18} ${b.y - 6} L${b.x + 38} ${b.y + 5} M${b.x + 26} ${b.y - 10} L${b.x + 46} ${b.y + 1}`}
                    stroke={isActive ? active.stroke : 'var(--hs-ink-3)'}
                    stroke-width="0.65"
                    opacity={isActive ? 0.75 : 0.3}
                  />
                )}

                {isActive && active.glyph && (
                  <g transform={`translate(${b.x + 20}, ${b.y - 7})`}>
                    <path
                      d={STATE_GLYPH_SVG_PATHS[active.glyph]}
                      stroke={active.stroke}
                      stroke-width="1.6"
                      stroke-linecap="square"
                    />
                  </g>
                )}

                <text
                  x={b.x + 26}
                  y={b.y + 11}
                  text-anchor="middle"
                  fill={isActive ? 'var(--hs-ink-1)' : 'var(--hs-ink-3)'}
                  font-family="IBM Plex Mono, monospace"
                  font-size="7.5"
                  font-weight={isActive ? '500' : '400'}
                >
                  {b.label}
                </text>
              </g>
            );
          })}

          {/* Engineering-drawing margin leader to highlighted GPU bay */}
          <path
            d={`M${activeBay.x + 26} ${activeBay.y - 8} L${activeBay.x + 26} 18 L16 18`}
            stroke={active.stroke}
            stroke-width="1"
          />
          <circle cx={activeBay.x + 26} cy={activeBay.y - 8} r="2.5" fill={active.stroke} />
          <text
            x="16"
            y="13"
            fill={active.stroke}
            font-family="Instrument Sans, sans-serif"
            font-size="10"
            font-weight="500"
          >
            {`GPU ${activeBay.gpuNumber} · ${active.statusNote}`}
          </text>
        </g>
      </svg>
      <figcaption class="hs-chassis-caption">
        <span>Schematic · {chassisType}</span>
        <span class="hs-id hs-ink-3">
          {isLiquid ? 'Liquid CDU' : 'Air'}
          {nodePath ? ` · ${nodePath}` : ''}
        </span>
      </figcaption>
    </figure>
  );
}
