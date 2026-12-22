/**
 * Main-thread client for `./verify.worker.js` (`05` §6.0 UI-D8 & §6.4).
 *
 * Instantiates a dedicated module Worker (`new Worker('./verify.worker.js', { type: 'module' })`)
 * with zero `blob:` URLs. Falls back cleanly to in-process `verifyCertificateDetailed` ONLY when
 * `Worker` is undefined (e.g., jsdom unit test environment) and reports `ranInWorker` honestly.
 */
import type { DualCertificateV1 } from '../../src/contracts/certificate';
import {
  verifyCertificateDetailed,
  type DetailedCertReport,
  type VerifyProgressEvent,
} from './certVerifyCore';
import type { VerifyWorkerResponse } from './verify.worker';

export interface WorkerVerifyResult {
  report: DetailedCertReport;
  elapsedMs: number;
  ranInWorker: boolean;
}

let sharedWorker: Worker | null = null;
let nextRequestId = 1;

function getOrCreateWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (sharedWorker) return sharedWorker;
  try {
    sharedWorker = new Worker('./verify.worker.js', { type: 'module' });
    return sharedWorker;
  } catch {
    return null;
  }
}

export function verifyDualCertificateInBrowser(
  cert: DualCertificateV1,
  onProgress?: (ev: VerifyProgressEvent) => void,
): Promise<WorkerVerifyResult> {
  const worker = getOrCreateWorker();
  if (!worker) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const report = verifyCertificateDetailed(cert, onProgress);
    const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return Promise.resolve({
      report,
      elapsedMs: Math.max(1, Math.round(t1 - t0)),
      ranInWorker: false,
    });
  }

  const reqId = nextRequestId++;
  return new Promise<WorkerVerifyResult>((resolve, reject) => {
    let settled = false;
    const runFallback = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        worker.terminate();
      } catch {
        // ignore termination error
      }
      if (sharedWorker === worker) sharedWorker = null;
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const report = verifyCertificateDetailed(cert, onProgress);
      const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      resolve({
        report,
        elapsedMs: Math.max(1, Math.round(t1 - t0)),
        ranInWorker: false,
      });
    };
    const watchdog = setTimeout(runFallback, 1500);

    const onMessage = (ev: MessageEvent<VerifyWorkerResponse>) => {
      const data = ev.data;
      if (!data || data.id !== reqId || settled) return;
      if (data.type === 'PROGRESS') {
        onProgress?.(data.progress);
      } else if (data.type === 'DONE') {
        settled = true;
        cleanup();
        resolve({ report: data.report, elapsedMs: data.elapsedMs, ranInWorker: true });
      } else if (data.type === 'ERROR') {
        settled = true;
        cleanup();
        reject(new Error(data.message));
      }
    };
    const onError = (err: ErrorEvent) => {
      void err;
      runFallback();
    };
    const cleanup = () => {
      clearTimeout(watchdog);
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
    };

    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    worker.postMessage({ id: reqId, cert });
  });
}

export function terminateVerifyWorker(): void {
  if (sharedWorker) {
    sharedWorker.terminate();
    sharedWorker = null;
  }
}
