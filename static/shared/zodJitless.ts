/**
 * MUST be imported as the VERY FIRST module before any `src/contracts/*` or `src/core/*` import
 * in any browser bundle or Web Worker that loads `zod` (`UI-D8`, `B1`).
 *
 * Guarantees `z.config({ jitless: true })` executes before any `z.object(...)` schema evaluates
 * (ESM hoists sibling imports before module-body code), eliminating all `Function("")` /
 * `new Function(...)` calls under strict Forge Custom UI CSP.
 */
import { z } from 'zod';

z.config({ jitless: true });
