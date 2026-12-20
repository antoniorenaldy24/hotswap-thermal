/**
 * Realtime Hint Persistence (`ui_event`) + Graceful `@forge/realtime` Publish Helper (`05` §6.11, INV-14).
 */
import type { HintType } from '../../contracts/enums';
import type { HintV1 } from '../../contracts/hints';
import { generateUlid, type PrngPort } from '../../core/ulid';
import type { DbClient } from '../../db/client';
import { insertUiEvent } from '../../db/jobRepo';
import { createCryptoPrngPort } from '../../platform/crypto';
import type { RealtimePublisherPort } from '../../platform/realtime';

export interface HintEmitOptions {
  nowDbMs?: number;
  batchKey?: string;
  prng?: PrngPort;
}

/**
 * Persists a validated `HintV1` to `ui_event` (for polling/gap-fill) and publishes via `RealtimePublisherPort`
 * if injected. Never throws on realtime transport degradation (INV-14).
 */
export async function emitUiHint(
  db: DbClient,
  realtime: RealtimePublisherPort | undefined,
  type: HintType,
  refs: HintV1['refs'],
  options: HintEmitOptions = {},
): Promise<HintV1> {
  const nowDb = options.nowDbMs ?? (await db.nowDbMs());
  const prng = options.prng ?? createCryptoPrngPort();
  const eventId = generateUlid({ nowMs: () => nowDb }, prng);

  const normalizedRefs: HintV1['refs'] =
    refs.slotPaths && refs.slotPaths.length > 64
      ? {
          ...(refs.waveId ? { waveId: refs.waveId } : {}),
          ...(refs.serial ? { serial: refs.serial } : {}),
          ...(refs.jobId ? { jobId: refs.jobId } : {}),
          hall: refs.hall ?? refs.slotPaths[0]?.split('.')[0] ?? 'H1',
        }
      : refs;

  const hint: HintV1 = {
    v: 1,
    eventId,
    type,
    refs: normalizedRefs,
    at: nowDb,
  };

  await insertUiEvent(db, {
    eventId,
    type,
    refsJson: JSON.stringify(normalizedRefs),
    createdAtMs: nowDb,
  });

  if (realtime) {
    try {
      await realtime.publishHint(hint, { batchKey: options.batchKey });
    } catch {
      // INV-14: realtime is a hint, never authority; ui_event already recorded for gap-fill
    }
  }
  return hint;
}
