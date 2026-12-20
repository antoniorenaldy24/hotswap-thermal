/**
 * RMA Lineage Concentric Rings SVG (`05_UI_UX_REALTIME_DEMO.md` §6.5 & §6.2, F-19, F-33).
 *
 * Shared between `WavesTab` (WP-12) and `IssuePanel` (WP-13):
 * - Center disc = `lineage_id`
 * - Ring `n` (`1..generations`) = generation `n`, segmented by lifecycle phases
 *   (`INSTALLED`, `FAULTED`, `BENCH`, `OEM`, `BURN_IN`) and colored by outcome
 * - Outer `LEMON ×2` / `×3` drafting badge when `lemonLevel >= 2`
 * - Clicking any segment reveals its evidence payload
 */
import { useMemo } from 'preact/hooks';

export interface LineageUnitSummary {
  serial: string;
  sku_class: string;
  lot_id: string;
  state: string;
  location_ref: string;
  generation: number;
  ntf_count: number;
  first_install_at?: number;
  burn_in_started_at?: number;
}

export interface LineageRmaSummary {
  rma_id: string;
  serial: string;
  state: string;
  fault_axis?: string;
  oem_rma_ref?: string | null;
  replacement_serial?: string | null;
  opened_at?: number;
}

export interface LineageRingSegment {
  id: string;
  generation: number;
  serial: string;
  phase: 'INSTALLED' | 'FAULTED' | 'BENCH' | 'OEM' | 'BURN_IN';
  outcome: string;
  color: string;
  evidence: string;
  d: string;
}

export interface LineageRingsSvgProps {
  lineageId: string;
  lemonLevel: number;
  units: readonly LineageUnitSummary[];
  rmaCases: readonly LineageRmaSummary[];
  selectedSegmentId?: string | null;
  onSelectSegment?: (seg: LineageRingSegment) => void;
  size?: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function arcSegmentPath(cx: number, cy: number, r: number, a0: number, a1: number): string {
  const x0 = round2(cx + r * Math.cos(a0));
  const y0 = round2(cy + r * Math.sin(a0));
  const x1 = round2(cx + r * Math.cos(a1));
  const y1 = round2(cy + r * Math.sin(a1));
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${x0} ${y0} A${r} ${r} 0 ${large} 1 ${x1} ${y1}`;
}

export function buildLineageRingSegments(
  units: readonly LineageUnitSummary[],
  rmaCases: readonly LineageRmaSummary[],
): LineageRingSegment[] {
  const rmaBySerial = new Map<string, LineageRmaSummary[]>();
  for (const r of rmaCases) {
    const list = rmaBySerial.get(r.serial) ?? [];
    list.push(r);
    rmaBySerial.set(r.serial, list);
  }

  const ordered = [...units].sort((a, b) => Number(a.generation) - Number(b.generation));
  const phases: ReadonlyArray<'INSTALLED' | 'FAULTED' | 'BENCH' | 'OEM' | 'BURN_IN'> = [
    'INSTALLED',
    'FAULTED',
    'BENCH',
    'OEM',
    'BURN_IN',
  ];
  const segments: LineageRingSegment[] = [];
  const cx = 110;
  const cy = 110;
  const maxRings = Math.min(5, Math.max(1, ordered.length));
  const ringStep = maxRings > 3 ? 13 : 16;

  for (let i = 0; i < Math.min(ordered.length, 5); i++) {
    const u = ordered[i]!;
    const r = 36 + i * ringStep;
    const cases = rmaBySerial.get(u.serial) ?? [];
    const latestRma = cases[cases.length - 1];
    const step = (Math.PI * 2) / phases.length;
    const gap = 0.08;

    for (let p = 0; p < phases.length; p++) {
      const phase = phases[p]!;
      const a0 = -Math.PI / 2 + p * step + gap * 0.5;
      const a1 = -Math.PI / 2 + (p + 1) * step - gap * 0.5;

      let color = 'var(--hs-line)';
      let outcome = 'NOT_REACHED';
      let evidence = `${u.serial} (Gen ${u.generation}) · ${phase}: not reached`;

      if (phase === 'INSTALLED') {
        color = u.state === 'INSTALLED' ? 'var(--hs-verified)' : 'var(--hs-text-3)';
        outcome = u.state === 'INSTALLED' ? 'ACTIVE' : 'REPLACED';
        evidence = `${u.serial} · Lot ${u.lot_id} · Location ${u.location_ref} · State ${u.state}`;
      } else if (phase === 'FAULTED') {
        if (cases.length > 0 || u.state === 'QUARANTINED' || u.state === 'PULLED') {
          color = 'var(--hs-fault)';
          outcome = latestRma?.fault_axis ?? 'FAULTED';
          evidence = `${u.serial} · Fault axis ${outcome} · ${cases.length} RMA case(s)`;
        }
      } else if (phase === 'BENCH') {
        if (latestRma) {
          const isNtf = latestRma.state === 'BENCH_PASS_NTF' || latestRma.state === 'CLOSED_NTF';
          color = isNtf ? 'var(--hs-warn)' : 'var(--hs-bay)';
          outcome = latestRma.state;
          evidence = `${u.serial} · RMA ${latestRma.rma_id.slice(0, 10)} · Bench state ${latestRma.state} · NTF=${u.ntf_count}`;
        }
      } else if (phase === 'OEM') {
        if (
          latestRma &&
          (latestRma.oem_rma_ref ||
            latestRma.state === 'RMA_REQUESTED' ||
            latestRma.state === 'SHIPPED' ||
            latestRma.state === 'REPLACEMENT_RECEIVED' ||
            latestRma.state === 'CLOSED_RESTOCKED')
        ) {
          color = 'var(--hs-optimal)';
          outcome = latestRma.oem_rma_ref ?? latestRma.state;
          evidence = `${u.serial} · OEM Ref ${latestRma.oem_rma_ref ?? 'PENDING'} → Replacement ${latestRma.replacement_serial ?? 'PENDING'}`;
        }
      } else if (phase === 'BURN_IN') {
        if (u.state === 'BURN_IN' || u.state === 'SPARE_AVAIL' || latestRma?.state === 'CLOSED_RESTOCKED') {
          color = latestRma?.state === 'CLOSED_RESTOCKED' || u.state === 'SPARE_AVAIL'
            ? 'var(--hs-verified)'
            : 'var(--hs-warn)';
          outcome = u.state;
          evidence = `${u.serial} · Burn-in / Restock state ${u.state}`;
        }
      }

      segments.push({
        id: `${u.serial}:${phase}`,
        generation: Number(u.generation),
        serial: u.serial,
        phase,
        outcome,
        color,
        evidence,
        d: arcSegmentPath(cx, cy, r, a0, a1),
      });
    }
  }

  return segments;
}

export function LineageRingsSvg({
  lineageId,
  lemonLevel,
  units,
  rmaCases,
  selectedSegmentId,
  onSelectSegment,
  size = 220,
}: LineageRingsSvgProps) {
  const segments = useMemo(() => buildLineageRingSegments(units, rmaCases), [units, rmaCases]);

  return (
    <figure class="hs-seal-figure" data-testid="lineage-rings-svg" data-lemon-level={lemonLevel}>
      <svg
        width={size}
        height={size}
        viewBox="0 0 220 220"
        fill="none"
        role="img"
        aria-label={`RMA lineage concentric rings for ${lineageId} (${units.length} generations, lemon level ${lemonLevel})`}
      >
        <title>
          Lineage {lineageId} — {units.length} generations
        </title>

        {/* Outer technical frame */}
        <circle cx="110" cy="110" r="104" stroke="var(--hs-line)" stroke-width="1" />

        {/* Concentric generation phase arcs */}
        {segments.map((seg) => {
          const isSelected = selectedSegmentId === seg.id;
          return (
            <path
              key={seg.id}
              d={seg.d}
              stroke={seg.color}
              stroke-width={isSelected ? '11' : '8'}
              stroke-linecap="butt"
              style={{ cursor: onSelectSegment ? 'pointer' : 'default' }}
              data-lineage-seg={seg.id}
              onClick={() => onSelectSegment?.(seg)}
            >
              <title>{seg.evidence}</title>
            </path>
          );
        })}

        {/* Center lineage disc */}
        <circle cx="110" cy="110" r="24" fill="var(--hs-bg-0)" stroke="var(--hs-line-strong)" stroke-width="1.2" />
        <text
          x="110"
          y="108"
          text-anchor="middle"
          fill="var(--hs-text-1)"
          font-family="IBM Plex Mono, monospace"
          font-size="8.5"
          font-weight="600"
        >
          {lineageId.slice(0, 9)}
        </text>
        <text
          x="110"
          y="119"
          text-anchor="middle"
          fill="var(--hs-text-3)"
          font-family="IBM Plex Mono, monospace"
          font-size="7"
        >
          {units.length} GEN
        </text>

        {/* Outer LEMON x2 / x3 badge (`05` §6.5) */}
        {lemonLevel >= 2 && (
          <g transform="translate(142, 10)" data-testid="lemon-ring-badge">
            <rect x="0" y="0" width="68" height="18" fill="var(--hs-bg-1)" stroke="var(--hs-fault)" stroke-width="1.2" />
            <text
              x="34"
              y="12"
              text-anchor="middle"
              fill="var(--hs-fault)"
              font-family="IBM Plex Mono, monospace"
              font-size="9"
              font-weight="600"
            >
              LEMON ×{lemonLevel}
            </text>
          </g>
        )}
      </svg>
      <figcaption class="hs-meta">
        LINEAGE {lineageId} · {units.length} GEN · CLICK RING SEGMENT FOR EVIDENCE
      </figcaption>
    </figure>
  );
}
