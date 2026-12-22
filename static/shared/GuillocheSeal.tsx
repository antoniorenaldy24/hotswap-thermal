/**
 * Signature Guilloche Security-Printed Certificate Seal Component (`05` v2.2 §6.0 UI-D7, UI-V2-07 §5.4).
 *
 * Reused across:
 * - Dual Certificate Drawer (`size="full"`, 220 px, unboxed security print)
 * - Swap Waves hero (`size="medium"`, 96 px)
 * - Jira Issue Panel badge (`size="compact"`, 56 px)
 * - Mobile JSM Portal header (`size="mini"`, 40 px)
 *
 * Geometry guarantees (`UI-V2-07`):
 * - Center medallion (`r=26`) holds ONLY the path-drawn `✓` / `×` / `%` with >= 8 px clearance from
 *   the innermost rosette ring (`r >= 38`). `L1 · L2` and `sha8` sit cleanly below in the caption.
 * - Violating segments displace outward by 3 px in vermilion during Tamper Test via SVG `transform`
 *   (zero JSX `style={{}}` props).
 */
import { useMemo } from 'preact/hooks';
import { generateGuillocheGeometry, GUILLOCHE_SEGMENTS } from './guilloche';

export type GuillocheSealStatus = 'VERIFIED' | 'VERIFYING' | 'FRACTURED' | 'IDLE';

export interface GuillocheSealProps {
  certSha256: string;
  status: GuillocheSealStatus;
  /** Progress 0..1 driven by REAL Web Worker residual-arc verification progress */
  progress?: number;
  /** Bucket indices (0..23) containing residual-arc violations during Tamper Test */
  violatingBuckets?: ReadonlySet<number>;
  residualArcsChecked?: number;
  maxViolation?: number;
  elapsedMs?: number | null;
  size?: 'full' | 'medium' | 'compact' | 'mini';
}

const SIZE_PX: Record<'full' | 'medium' | 'compact' | 'mini', number> = {
  full: 220,
  medium: 96,
  compact: 56,
  mini: 40,
};

export function GuillocheSeal({
  certSha256,
  status,
  progress = 1,
  violatingBuckets,
  residualArcsChecked,
  maxViolation = 0,
  elapsedMs,
  size = 'full',
}: GuillocheSealProps) {
  const geom = useMemo(() => generateGuillocheGeometry(certSha256), [certSha256]);
  const px = SIZE_PX[size];
  const clampedProgress = Math.max(0, Math.min(1, progress));
  const activeSegments =
    status === 'VERIFYING'
      ? Math.round(clampedProgress * GUILLOCHE_SEGMENTS)
      : status === 'IDLE'
        ? 0
        : GUILLOCHE_SEGMENTS;

  const isFractured = status === 'FRACTURED';
  const primaryStroke = isFractured ? 'var(--hs-fault)' : 'var(--hs-optimal)';
  const ariaSummary = isFractured
    ? `Dual certificate seal fractured: tamper violation detected (maxViolation ${maxViolation}), sha ${geom.sha8}`
    : status === 'VERIFYING'
      ? `Verifying dual certificate seal (${Math.round(clampedProgress * 100)}%), sha ${geom.sha8}`
      : `Verified dual optimality certificate seal, 0 violations, sha ${geom.sha8}`;

  return (
    <figure class="hs-seal-figure" data-seal-status={status} data-seal-sha8={geom.sha8}>
      <svg
        class="hs-seal-svg"
        width={px}
        height={px}
        viewBox="0 0 200 200"
        fill="none"
        role="img"
        aria-label={ariaSummary}
      >
        <title>{ariaSummary}</title>
        {/* Outer security plate rings (0.75px outer, 1px inner) */}
        <circle cx="100" cy="100" r="95" stroke="var(--hs-edge)" stroke-width="0.75" />
        <circle cx="100" cy="100" r="91" stroke="var(--hs-rule)" stroke-width="0.75" />

        {/* 72 hash-keyed vernier ticks */}
        <path
          d={geom.vernierTicksPath}
          stroke={isFractured ? 'var(--hs-fault)' : 'var(--hs-ink-3)'}
          stroke-width={size === 'mini' ? '1.4' : '0.75'}
          opacity="0.7"
        />

        {/* 24 residual-arc verification segments (draw-in on Worker progress; 3px outward red fracture on Tamper) */}
        <g data-testid="guilloche-segments">
          {geom.segments.map((seg) => {
            const isViolating = isFractured && Boolean(violatingBuckets?.has(seg.index));
            const isDrawn = seg.index < activeSegments || isViolating;
            const tx = isViolating ? +(seg.dx * 3.5).toFixed(2) : 0;
            const ty = isViolating ? +(seg.dy * 3.5).toFixed(2) : 0;
            const segStroke = isViolating
              ? 'var(--hs-fault)'
              : isDrawn
                ? 'var(--hs-optimal)'
                : 'var(--hs-rule)';
            return (
              <g
                key={seg.index}
                class="hs-seal-seg"
                data-segment={seg.index}
                data-fractured={isViolating ? 'true' : 'false'}
                transform={tx !== 0 || ty !== 0 ? `translate(${tx}, ${ty})` : undefined}
              >
                <path
                  d={seg.outerArcPath}
                  stroke={segStroke}
                  stroke-width={isViolating ? '3.2' : size === 'mini' ? '3.0' : '1.8'}
                  stroke-linecap="butt"
                />
                {size !== 'mini' && (
                  <path
                    d={seg.innerArcPath}
                    stroke={isViolating ? 'var(--hs-fault)' : isDrawn ? 'var(--hs-edge)' : 'var(--hs-rule)'}
                    stroke-width={isViolating ? '1.6' : '0.9'}
                    stroke-linecap="butt"
                  />
                )}
              </g>
            );
          })}
        </g>

        {/* Three concentric interwoven security-print guilloche rosettes (stepped cyan opacity) */}
        <path
          d={geom.rosetteOuterPath}
          stroke={primaryStroke}
          stroke-width={size === 'mini' ? '1.6' : '0.75'}
          opacity={status === 'VERIFYING' ? 0.35 + clampedProgress * 0.6 : 0.9}
        />
        {size !== 'mini' && (
          <>
            <path
              d={geom.rosetteMidPath}
              stroke={isFractured ? 'var(--hs-fault)' : 'var(--hs-optimal)'}
              stroke-width="0.85"
              opacity={status === 'VERIFYING' ? 0.2 + clampedProgress * 0.45 : 0.55}
            />
            <path
              d={geom.rosetteInnerPath}
              stroke={primaryStroke}
              stroke-width="1"
              opacity={status === 'VERIFYING' ? 0.25 + clampedProgress * 0.6 : 0.72}
            />
          </>
        )}

        {/* Center proof medallion: clear >= 8px buffer around path glyph (no cramped inner text!) */}
        <circle cx="100" cy="100" r="24" fill="var(--hs-ground)" stroke={primaryStroke} stroke-width="1" />
        {isFractured ? (
          <path
            d="M92 92 L108 108 M108 92 L92 108"
            stroke="var(--hs-fault)"
            stroke-width="2.2"
            stroke-linecap="square"
          />
        ) : status === 'VERIFYING' ? (
          <text
            x="100"
            y="104"
            text-anchor="middle"
            fill="var(--hs-optimal)"
            font-family="IBM Plex Mono, monospace"
            font-size="11"
            font-weight="500"
          >
            {Math.round(clampedProgress * 100)}%
          </text>
        ) : (
          <path
            d="M91 101 L97 107 L110 93"
            stroke="var(--hs-optimal)"
            stroke-width="2.2"
            stroke-linecap="square"
            stroke-linejoin="miter"
          />
        )}
      </svg>

      {size === 'full' && (
        <figcaption class="hs-col-tight hs-mt-1">
          <span class="hs-label">
            {isFractured
              ? `maxViolation ${maxViolation.toLocaleString()} — certificate no longer holds`
              : status === 'VERIFYING'
                ? `Checking residual arcs (${(residualArcsChecked ?? 0).toLocaleString()})`
                : `Checked ${(residualArcsChecked ?? 0).toLocaleString()} arcs${elapsedMs != null ? ` in ${elapsedMs} ms` : ''}`}
          </span>
          <span class="hs-id hs-ink-2">
            L1 · L2 · sha8 {geom.sha8}
          </span>
        </figcaption>
      )}
    </figure>
  );
}
