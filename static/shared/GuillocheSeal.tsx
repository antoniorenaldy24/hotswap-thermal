/**
 * Signature Guilloche Security-Printed Certificate Seal Component (`05` §6.0 UI-D7).
 *
 * Reused across:
 * - Dual Certificate Drawer (`size="full"`, 188px)
 * - Jira Issue Panel badge (`size="compact"`, 72px)
 * - Mobile JSM Portal header (`size="mini"`, 40px)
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
  size?: 'full' | 'compact' | 'mini';
}

const SIZE_PX: Record<'full' | 'compact' | 'mini', number> = {
  full: 188,
  compact: 72,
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
        {/* Outer security plate ring */}
        <circle cx="100" cy="100" r="95" stroke="var(--hs-line-strong)" stroke-width="1" />
        <circle cx="100" cy="100" r="91" stroke="var(--hs-line)" stroke-width="0.75" />

        {/* 72 hash-keyed vernier ticks */}
        <path
          d={geom.vernierTicksPath}
          stroke={isFractured ? 'var(--hs-fault)' : 'var(--hs-text-3)'}
          stroke-width={size === 'mini' ? '1.4' : '0.9'}
        />

        {/* 24 residual-arc verification segments (draw-in on Worker progress; fracture on Tamper) */}
        <g data-testid="guilloche-segments">
          {geom.segments.map((seg) => {
            const isViolating = isFractured && Boolean(violatingBuckets?.has(seg.index));
            const isDrawn = seg.index < activeSegments || isViolating;
            const tx = isViolating ? seg.dx * 7 : 0;
            const ty = isViolating ? seg.dy * 7 : 0;
            const segStroke = isViolating
              ? 'var(--hs-fault)'
              : isDrawn
                ? 'var(--hs-optimal)'
                : 'var(--hs-line)';
            return (
              <g
                key={seg.index}
                class="hs-seal-seg"
                data-segment={seg.index}
                data-fractured={isViolating ? 'true' : 'false'}
                style={tx !== 0 || ty !== 0 ? { transform: `translate(${tx}px, ${ty}px)` } : undefined}
              >
                <path
                  d={seg.outerArcPath}
                  stroke={segStroke}
                  stroke-width={isViolating ? '3.5' : size === 'mini' ? '3.2' : '2.2'}
                  stroke-linecap="butt"
                />
                {size !== 'mini' && (
                  <path
                    d={seg.innerArcPath}
                    stroke={isViolating ? 'var(--hs-fault)' : isDrawn ? 'var(--hs-line-strong)' : 'var(--hs-line)'}
                    stroke-width={isViolating ? '1.8' : '1'}
                    stroke-linecap="butt"
                  />
                )}
              </g>
            );
          })}
        </g>

        {/* Three concentric interwoven guilloche rosettes */}
        <path
          d={geom.rosetteOuterPath}
          stroke={primaryStroke}
          stroke-width={size === 'mini' ? '1.8' : '1.05'}
          opacity={status === 'VERIFYING' ? 0.35 + clampedProgress * 0.65 : 0.92}
        />
        {size !== 'mini' && (
          <>
            <path
              d={geom.rosetteMidPath}
              stroke={isFractured ? 'var(--hs-warn)' : 'var(--hs-text-2)'}
              stroke-width="0.85"
              opacity={status === 'VERIFYING' ? 0.25 + clampedProgress * 0.55 : 0.7}
            />
            <path
              d={geom.rosetteInnerPath}
              stroke={primaryStroke}
              stroke-width="0.8"
              opacity={status === 'VERIFYING' ? 0.2 + clampedProgress * 0.7 : 0.78}
            />
          </>
        )}

        {/* Center proof medallion */}
        <circle cx="100" cy="100" r="24" fill="var(--hs-bg-0)" stroke={primaryStroke} stroke-width="1.25" />
        {isFractured ? (
          <path
            d="M91 91 L109 109 M109 91 L91 109"
            stroke="var(--hs-fault)"
            stroke-width="2.4"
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
            font-weight="600"
          >
            {Math.round(clampedProgress * 100)}%
          </text>
        ) : (
          <path
            d="M90 101 L97 108 L111 92"
            stroke="var(--hs-optimal)"
            stroke-width="2.4"
            stroke-linecap="square"
            stroke-linejoin="miter"
          />
        )}

        {/* Micro-engraved sha8 & L1/L2 stamp on full seal */}
        {size === 'full' && (
          <>
            <text
              x="100"
              y="119"
              text-anchor="middle"
              fill="var(--hs-text-2)"
              font-family="IBM Plex Mono, monospace"
              font-size="7.5"
              letter-spacing="1.1"
            >
              {geom.sha8.toUpperCase()}
            </text>
            <text
              x="100"
              y="84"
              text-anchor="middle"
              fill="var(--hs-text-3)"
              font-family="IBM Plex Mono, monospace"
              font-size="6.5"
              letter-spacing="1.2"
            >
              L1·L2
            </text>
          </>
        )}
      </svg>

      {size === 'full' && (
        <figcaption class="hs-meta">
          {isFractured
            ? `TAMPER BREACH · maxViolation=${maxViolation.toLocaleString()} · sha8:${geom.sha8}`
            : status === 'VERIFYING'
              ? `CHECKING RESIDUAL ARCS… ${residualArcsChecked?.toLocaleString() ?? 0}`
              : `DUAL PROOF SEAL · ${(residualArcsChecked ?? 0).toLocaleString()} ARCS${elapsedMs != null ? ` · ${elapsedMs}ms` : ''} · sha8:${geom.sha8}`}
        </figcaption>
      )}
    </figure>
  );
}
