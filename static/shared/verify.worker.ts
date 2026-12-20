/**
 * Standalone ES Module Dual-Certificate Verification Web Worker (`./verify.worker.js`, `UI-D8`).
 *
 * Strictly zero `blob:` URI, zero `node:*`, zero `@forge/*`.
 * Runs exact `verifyDualCertificate` (L1 + L2) off the main thread and streams real residual-arc
 * progress ticks so the Guilloche Rosette Seal draws itself from actual verification progress.
 */
import './zodJitless';
import type { DualCertificateV1 } from '../../src/contracts/certificate';
import { verifyCertificateDetailed, type DetailedCertReport, type VerifyProgressEvent } from './certVerifyCore';

export interface VerifyWorkerRequest {
  id: number;
  cert: DualCertificateV1;
}

export type VerifyWorkerResponse =
  | { id: number; type: 'PROGRESS'; progress: VerifyProgressEvent }
  | { id: number; type: 'DONE'; report: DetailedCertReport; elapsedMs: number }
  | { id: number; type: 'ERROR'; message: string };

const workerGlobal = self as unknown as DedicatedWorkerGlobalScope;

workerGlobal.addEventListener('message', (ev: MessageEvent<VerifyWorkerRequest>) => {
  const { id, cert } = ev.data;
  const t0 = performance.now();
  try {
    const report = verifyCertificateDetailed(cert, (progress) => {
      const msg: VerifyWorkerResponse = { id, type: 'PROGRESS', progress };
      workerGlobal.postMessage(msg);
    });
    const elapsedMs = Math.max(1, Math.round(performance.now() - t0));
    const done: VerifyWorkerResponse = { id, type: 'DONE', report, elapsedMs };
    workerGlobal.postMessage(done);
  } catch (err) {
    const fail: VerifyWorkerResponse = {
      id,
      type: 'ERROR',
      message: err instanceof Error ? err.message : String(err),
    };
    workerGlobal.postMessage(fail);
  }
});
