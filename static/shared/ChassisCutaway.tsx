/**
 * Precomputed Isometric SVG 8-GPU Node Chassis Cutaway (`05` §6.0 UI-D5 & §6.3/§6.9).
 *
 * Shared between the Rack Wall Slot Drawer and Mobile JSM Portal Cut-Sheet:
 * - Driven by per-chassis bay map (`CHASSIS_BAY_MAPS`).
 * - Single `<g class="hs-chassis-tray">` slides along the isometric rail vector when inspecting/swapping.
 * - Clean layer swap between `LIQUID_CDU` (dual quick-disconnect manifolds + coldplates) and
 *   `AIR` (finned heatsink stacks + front intake fan wall).
 * - Honestly labeled `"SCHEMATIC"` because OEM 8-GPU SXM physical numbering varies by vendor.
 */
import type { BayState, CoolingClass, SlotState } from '../../src/contracts/enums';
import { STATE_GLYPH_SVG_PATHS, type StateGlyphKind } from './glyphs';

export interface ChassisBayCoord {
  gpuNumber: number; // 1..8 (G01..G08)
  /** Isometric origin (top corner of SXM module diamond) on 360x220 viewBox */
  x: number;
  y: number;
  label: string;
}

/**
 * Per-chassis schematic bay map (`G01..G08` on a 2x4 HGX baseboard).
 */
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
  /** Highlighted GPU number 1..8 (parsed from slotPath `...G04`) */
  activeGpuNumber: number;
  slotState?: SlotState;
  bayState?: BayState;
  nodePath?: string;
  traySlid?: boolean;
}

function activeBayColor(slotState?: SlotState, bayState?: BayState): {
  stroke: string;
  fill: string;
  glyph: StateGlyphKind | null;
} {
  if (bayState === 'QUARANTINED' || bayState === 'INSPECTION') {
    return { stroke: 'var(--hs-bay)', fill: '#2B1630', glyph: 'BAY_SLASH' };
  }
  if (slotState === 'FAULTED') {
    return { stroke: 'var(--hs-fault)', fill: '#2E1712', glyph: 'FAULT_X' };
  }
  if (slotState === 'WARN') {
    return { stroke: 'var(--hs-warn)', fill: '#2B2311', glyph: 'WARN_BANG' };
  }
  if (slotState === 'SWAP_IN_PROGRESS') {
    return { stroke: 'var(--hs-swap)', fill: '#1D2733', glyph: 'SWAP_ARROWS' };
  }
  return { stroke: 'var(--hs-optimal)', fill: '#102833', glyph: null };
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
  const active = activeBayColor(slotState, bayState);
  const activeBay = bays.find((b) => b.gpuNumber === activeGpuNumber) ?? bays[0]!;
  const isLiquid = coolingClass === 'LIQUID_CDU';

  return (
    <figure class="hs-chassis-figure" data-cooling={coolingClass} data-chassis={chassisType}>
      <svg
        class="hs-chassis-svg"
        viewBox="0 0 360 210"
        fill="none"
        role="img"
        aria-label={`Schematic isometric cutaway of ${chassisType} (${isLiquid ? 'liquid CDU manifold' : 'air cooled'}) highlighting GPU G0${activeGpuNumber}`}
      >
        <title>
          Schematic {chassisType} ({coolingClass}) — GPU G0{activeGpuNumber}
        </title>

        {/* Rack slide rails (stationary) */}
        <path d="M30 132 L212 26" stroke="var(--hs-line)" stroke-width="1" stroke-dasharray="4 3" />
        <path d="M138 194 L320 88" stroke="var(--hs-line)" stroke-width="1" stroke-dasharray="4 3" />

        {/* Single-group sliding node tray */}
        <g class="hs-chassis-tray" data-slid={traySlid ? 'true' : 'false'}>
          {/* Chassis outer isometric tray shell */}
          <polygon
            points="54,124 224,26 322,82 152,180"
            fill="var(--hs-bg-1)"
            stroke="var(--hs-line-strong)"
            stroke-width="1.2"
          />
          {/* Front bezel thickness */}
          <polygon
            points="54,124 152,180 152,191 54,135"
            fill="var(--hs-bg-2)"
            stroke="var(--hs-line-strong)"
            stroke-width="1"
          />
          <polygon
            points="152,180 322,82 322,93 152,191"
            fill="var(--hs-bg-0)"
            stroke="var(--hs-line-strong)"
            stroke-width="1"
          />

          {/* Cooling layer swap: AIR fan wall vs LIQUID_CDU dual quick-disconnect manifolds */}
          {isLiquid ? (
            <g data-cooling-layer="LIQUID_CDU">
              {/* Cold supply manifold (cyan hairline) */}
              <path d="M76 116 L236 24" stroke="var(--hs-optimal)" stroke-width="2" />
              {/* Warm return manifold (vermilion-muted hairline) */}
              <path d="M168 169 L328 77" stroke="var(--hs-fault)" stroke-width="1.5" opacity="0.75" />
              {/* Quick-disconnect couplings at rear */}
              <rect x="233" y="18" width="9" height="9" fill="var(--hs-bg-2)" stroke="var(--hs-optimal)" stroke-width="1.2" />
              <rect x="319" y="71" width="9" height="9" fill="var(--hs-bg-2)" stroke="var(--hs-fault)" stroke-width="1.2" />
              <text
                x="246"
                y="22"
                fill="var(--hs-optimal)"
                font-family="IBM Plex Mono, monospace"
                font-size="8"
                letter-spacing="0.5"
              >
                CDU QD
              </text>
            </g>
          ) : (
            <g data-cooling-layer="AIR">
              {/* Front intake fan grilles drawn as exact isometric polygons along the front bezel (M7) */}
              {[0, 1, 2, 3].map((f) => {
                const x0 = 64 + f * 21;
                const y0 = 132 + f * 12;
                const pts = `${x0},${y0} ${x0 + 15},${y0 + 8.6} ${x0 + 15},${y0 + 15.6} ${x0},${y0 + 7}`;
                return (
                  <polygon
                    key={f}
                    points={pts}
                    fill="var(--hs-bg-0)"
                    stroke="var(--hs-text-3)"
                    stroke-width="0.9"
                  />
                );
              })}
              <text
                x="56"
                y="196"
                fill="var(--hs-text-3)"
                font-family="IBM Plex Mono, monospace"
                font-size="8"
                letter-spacing="0.5"
              >
                AIR INTAKE
              </text>
            </g>
          )}

          {/* 8 Isometric SXM GPU bays */}
          {bays.map((b) => {
            const isActive = b.gpuNumber === activeGpuNumber;
            const fill = isActive ? active.fill : 'var(--hs-ok)';
            const stroke = isActive ? active.stroke : 'var(--hs-line-strong)';
            const topPts = `${b.x},${b.y} ${b.x + 28},${b.y - 16} ${b.x + 52},${b.y - 2} ${b.x + 24},${b.y + 14}`;
            const leftPts = `${b.x},${b.y} ${b.x + 24},${b.y + 14} ${b.x + 24},${b.y + 21} ${b.x},${b.y + 7}`;
            const rightPts = `${b.x + 24},${b.y + 14} ${b.x + 52},${b.y - 2} ${b.x + 52},${b.y + 5} ${b.x + 24},${b.y + 21}`;

            return (
              <g key={b.gpuNumber} data-bay-gpu={b.label} data-active={isActive ? 'true' : 'false'}>
                <polygon points={leftPts} fill="var(--hs-bg-0)" stroke={stroke} stroke-width="0.9" />
                <polygon points={rightPts} fill="var(--hs-bg-2)" stroke={stroke} stroke-width="0.9" />
                <polygon
                  points={topPts}
                  fill={fill}
                  stroke={stroke}
                  stroke-width={isActive ? '1.8' : '0.9'}
                />

                {/* Air heatsink fins or liquid coldplate channels */}
                {isLiquid ? (
                  <path
                    d={`M${b.x + 12} ${b.y + 1} L${b.x + 36} ${b.y - 11} M${b.x + 18} ${b.y + 5} L${b.x + 42} ${b.y - 7}`}
                    stroke={isActive ? active.stroke : 'var(--hs-optimal)'}
                    stroke-width="0.75"
                    opacity={isActive ? 0.9 : 0.4}
                  />
                ) : (
                  <path
                    d={`M${b.x + 10} ${b.y - 1} L${b.x + 30} ${b.y + 10} M${b.x + 18} ${b.y - 6} L${b.x + 38} ${b.y + 5} M${b.x + 26} ${b.y - 10} L${b.x + 46} ${b.y + 1}`}
                    stroke={isActive ? active.stroke : 'var(--hs-text-3)'}
                    stroke-width="0.7"
                    opacity={isActive ? 0.75 : 0.35}
                  />
                )}

                {/* Active bay vector glyph */}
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
                  fill={isActive ? 'var(--hs-text-1)' : 'var(--hs-text-3)'}
                  font-family="IBM Plex Mono, monospace"
                  font-size="7.5"
                  font-weight={isActive ? '600' : '400'}
                >
                  {b.label}
                </text>
              </g>
            );
          })}

          {/* Drafting dimension leader to highlighted GPU bay */}
          <path
            d={`M${activeBay.x + 26} ${activeBay.y - 8} L${activeBay.x + 26} 18 L24 18`}
            stroke={active.stroke}
            stroke-width="1"
          />
          <circle cx={activeBay.x + 26} cy={activeBay.y - 8} r="2.2" fill={active.stroke} />
          <text
            x="24"
            y="13"
            fill={active.stroke}
            font-family="IBM Plex Mono, monospace"
            font-size="8.5"
            font-weight="600"
            letter-spacing="0.5"
          >
            {`TARGET BAY ${activeBay.label}${bayState !== 'OK' ? ` · BAY ${bayState}` : ''}`}
          </text>
        </g>
      </svg>
      <figcaption class="hs-chassis-caption">
        <span>SCHEMATIC · {chassisType}</span>
        <span>
          {isLiquid ? 'LIQUID CDU' : 'AIR'}
          {nodePath ? ` · ${nodePath}` : ''}
        </span>
      </figcaption>
    </figure>
  );
}
