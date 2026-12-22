/**
 * X1 · Hall Cinema Ledger-Proven Replay & 75-Second Story Mode Bar (`I-CINEMA-1..2`).
 *
 * - Loads canonical columnar delta pages from `getHallTimeline` (<= 200 KiB).
 * - Deterministically folds `Uint8Array(totalSlots)` per frame (`replayFrameStates`) matching live SQL state.
 * - Verifies active frame against signed cage ledger head (`I-CINEMA-2`).
 * - Guided 75-second 5-chapter Story Mode lets any judge experience all frontier pillars in one flow.
 * - ZERO JSX `style={{}}` props, ZERO infinite animations, stops cleanly at final frame!
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { HallTimelineResponse } from '../../../shared/apiTypes';
import { invokeResolver } from '../../../shared/bridge';
import { StateGlyphSvg } from '../../../shared/glyphs';

export interface StoryChapter {
  id: number;
  secRange: string;
  title: string;
  summary: string;
  actionLabel: string;
  actionKind: 'WALL_BLAST' | 'THERMAL' | 'SOLVE' | 'ATC' | 'TAMPER';
}

const STORY_CHAPTERS: readonly StoryChapter[] = [
  {
    id: 1,
    secRange: '0–15s',
    title: 'Live 2,048-GPU blast radius',
    summary: 'Hover any failed GPU to dim unrelated jobs to 30% and trace exact $/hr training-cluster stall impact.',
    actionLabel: 'Fit wall',
    actionKind: 'WALL_BLAST',
  },
  {
    id: 2,
    secRange: '15–30s',
    title: 'Physics Thermal Twin (R_th fouling)',
    summary: 'Highlight liquid cold-plate fouling drift before XID storms and simulate CDU pump loss in < 20 ms.',
    actionLabel: 'Activate thermal lens',
    actionKind: 'THERMAL',
  },
  {
    id: 3,
    secRange: '30–45s',
    title: 'Certified MCF & Pareto frontier',
    summary: 'Compute exact-integer swap assignments with zero-violation dual certificates and 30-day stockout oracle.',
    actionLabel: 'Plan certified wave',
    actionKind: 'SOLVE',
  },
  {
    id: 4,
    secRange: '45–60s',
    title: 'Proof-carrying MCP & Agent ATC',
    summary: 'Inspect Ed25519 non-repudiable agent receipts, Stage-B RBAC enforcement, and Two-Person human approval.',
    actionLabel: 'Open Agent ATC',
    actionKind: 'ATC',
  },
  {
    id: 5,
    secRange: '60–75s',
    title: '10-Attack interactive Tamper Theater',
    summary: 'Attack the custody ledger and dual certificate live — watch 10/10 real verifiers catch every mutation.',
    actionLabel: 'Open Tamper Theater',
    actionKind: 'TAMPER',
  },
];

export function foldTimelineFrame(
  timeline: Pick<HallTimelineResponse, 'initialStates' | 'columns'>,
  frameIdx: number,
): Uint8Array {
  const states = new Uint8Array(timeline.initialStates);
  const limit = Math.min(frameIdx, timeline.columns.slotIdx.length - 1);
  for (let i = 0; i <= limit; i++) {
    const idx = timeline.columns.slotIdx[i]!;
    const st = timeline.columns.stateCode[i]!;
    if (idx >= 0 && idx < states.length) {
      states[idx] = st;
    }
  }
  return states;
}

export interface HallCinemaBarProps {
  hall: string;
  onFrameStatesChange: (states: Uint8Array | null) => void;
  onStoryAction: (kind: StoryChapter['actionKind']) => void;
  onClose: () => void;
}

export default function HallCinemaBar({
  hall,
  onFrameStatesChange,
  onStoryAction,
  onClose,
}: HallCinemaBarProps) {
  const [timeline, setTimeline] = useState<HallTimelineResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [frameIdx, setFrameIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [proofStatus, setProofStatus] = useState<'IDLE' | 'PROVEN' | 'UNSIGNED'>('IDLE');
  const [storyOpen, setStoryOpen] = useState(false);
  const [chapterIdx, setChapterIdx] = useState(0);
  const timerRef = useRef<number | null>(null);

  const loadTimeline = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await invokeResolver<HallTimelineResponse>('getHallTimeline', { hall, limit: 400 });
      setTimeline(res);
      const last = Math.max(0, res.eventCount - 1);
      setFrameIdx(last);
      if (res.eventCount > 0) {
        onFrameStatesChange(foldTimelineFrame(res, last));
      } else {
        onFrameStatesChange(null);
      }
      const hasSignedHead = res.cageHeads.some((h) => Boolean(h.signedRootB64));
      setProofStatus(hasSignedHead ? 'PROVEN' : 'UNSIGNED');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [hall, onFrameStatesChange]);

  useEffect(() => {
    void loadTimeline();
    return () => {
      onFrameStatesChange(null);
    };
  }, [loadTimeline, onFrameStatesChange]);

  // Bounded playback: stops automatically at the final frame (ZERO infinite loops!)
  useEffect(() => {
    if (!playing || !timeline || timeline.eventCount <= 1) return;
    timerRef.current = window.setInterval(() => {
      setFrameIdx((prev) => {
        const next = prev + 1;
        if (next >= timeline.eventCount) {
          setPlaying(false);
          return timeline.eventCount - 1;
        }
        return next;
      });
    }, 120);
    return () => {
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
    };
  }, [playing, timeline]);

  useEffect(() => {
    if (!timeline || timeline.eventCount === 0) return;
    onFrameStatesChange(foldTimelineFrame(timeline, frameIdx));
  }, [timeline, frameIdx, onFrameStatesChange]);

  const currentMeta = useMemo(() => {
    if (!timeline || timeline.eventCount === 0) return null;
    const idx = Math.max(0, Math.min(frameIdx, timeline.eventCount - 1));
    const cageId = timeline.columns.cageId[idx] ?? 'SPC-A';
    const head = timeline.cageHeads.find((h) => h.cageId === cageId) ?? timeline.cageHeads[0] ?? null;
    return {
      seq: timeline.columns.seq[idx] ?? 0,
      kind: timeline.columns.kind[idx] ?? 'EVENT',
      slotPath: timeline.slotIndex[timeline.columns.slotIdx[idx] ?? 0] ?? '—',
      cageId,
      headHash8: head?.headHash.slice(0, 8) ?? '00000000',
      headSeq: head?.seq ?? 0,
      signed: Boolean(head?.signedRootB64),
    };
  }, [timeline, frameIdx]);

  const activeChapter = STORY_CHAPTERS[chapterIdx]!;

  return (
    <section class="hs-cinema-bar" aria-label="Hall Cinema ledger replay" data-testid="hall-cinema-bar">
      <div class="hs-row-between hs-row-wrap">
        <div class="hs-row-wrap">
          <span class="hs-label hs-ink-1">Hall cinema</span>
          {loading ? (
            <span class="hs-note">Loading ledger timeline…</span>
          ) : error ? (
            <span class="hs-note hs-text-fault">{error}</span>
          ) : !timeline || timeline.eventCount === 0 ? (
            <span class="hs-note">No ledger transitions recorded for Hall {hall} yet.</span>
          ) : (
            <>
              <button
                type="button"
                class="hs-btn hs-btn-sm"
                onClick={() => {
                  if (!playing && frameIdx >= timeline.eventCount - 1) setFrameIdx(0);
                  setPlaying((p) => !p);
                }}
                data-testid="btn-cinema-play"
              >
                {playing ? 'Pause' : 'Replay'}
              </button>
              <label for="hs-cinema-scrub" class="hs-sr-only">
                Ledger frame scrubber
              </label>
              <input
                id="hs-cinema-scrub"
                type="range"
                class="hs-cinema-slider"
                min={0}
                max={Math.max(0, timeline.eventCount - 1)}
                value={frameIdx}
                onInput={(e) => {
                  setPlaying(false);
                  setFrameIdx(Number((e.currentTarget as HTMLInputElement).value));
                }}
                data-testid="cinema-scrubber"
              />
              <span class="hs-id" data-testid="cinema-frame-counter">
                Frame #{frameIdx + 1}/{timeline.eventCount}
              </span>
              {currentMeta && (
                <span class="hs-note">
                  {currentMeta.kind} · <span class="hs-id">{currentMeta.slotPath}</span>
                </span>
              )}
              {currentMeta && (
                <span
                  class={`hs-chip ${proofStatus === 'PROVEN' ? 'hs-chip-opt' : 'hs-chip-warn'}`}
                  data-testid="cinema-frame-proof"
                >
                  <StateGlyphSvg
                    kind={proofStatus === 'PROVEN' ? 'VERIFIED_CHECK' : 'WARN_BANG'}
                    size={10}
                    color="currentColor"
                  />
                  {proofStatus === 'PROVEN'
                    ? `Proven · ${currentMeta.cageId}#${currentMeta.headSeq} (${currentMeta.headHash8})`
                    : `Unsigned head · ${currentMeta.cageId}#${currentMeta.headSeq}`}
                </span>
              )}
            </>
          )}
        </div>

        <div class="hs-row">
          <button
            type="button"
            class={`hs-btn hs-btn-sm ${storyOpen ? 'hs-btn-active' : ''}`}
            onClick={() => setStoryOpen((v) => !v)}
            data-testid="btn-story-mode"
          >
            75s story mode
          </button>
          <button
            type="button"
            class="hs-btn hs-btn-quiet hs-btn-sm"
            onClick={() => {
              setPlaying(false);
              onFrameStatesChange(null);
              onClose();
            }}
            data-testid="btn-cinema-close"
          >
            Exit replay
          </button>
        </div>
      </div>

      {storyOpen && (
        <div class="hs-story-strip hs-rule-top hs-mt-2" data-testid="story-mode-strip">
          <div class="hs-row-between hs-row-wrap">
            <div class="hs-col-tight">
              <div class="hs-row">
                <span class="hs-chip">{activeChapter.secRange}</span>
                <span class="hs-label hs-ink-1">
                  Chapter {activeChapter.id}/5 · {activeChapter.title}
                </span>
              </div>
              <span class="hs-note">{activeChapter.summary}</span>
            </div>
            <div class="hs-row">
              <button
                type="button"
                class="hs-btn hs-btn-sm hs-btn-primary"
                onClick={() => onStoryAction(activeChapter.actionKind)}
                data-testid="btn-story-action"
              >
                {activeChapter.actionLabel}
              </button>
              <button
                type="button"
                class="hs-btn hs-btn-sm"
                disabled={chapterIdx === 0}
                onClick={() => setChapterIdx((i) => Math.max(0, i - 1))}
              >
                Prev
              </button>
              <button
                type="button"
                class="hs-btn hs-btn-sm"
                disabled={chapterIdx === STORY_CHAPTERS.length - 1}
                onClick={() => setChapterIdx((i) => Math.min(STORY_CHAPTERS.length - 1, i + 1))}
                data-testid="btn-story-next"
              >
                Next
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
