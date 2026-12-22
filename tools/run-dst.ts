/**
 * CLI runner for ARM-1 Formal Verification:
 *   1. Exhaustive BFS State-Space Model Check (`HotswapProtocol.tla` equivalence)
 *   2. 100,000-Seed Deterministic Simulation Testing (TigerBeetle / FoundationDB style)
 *
 * Usage: `npx tsx tools/run-dst.ts [--seeds=100000]`
 */
import {
  runDeterministicProtocolSim,
  verifyProtocolStateSpaceBfs,
} from '../src/core/protocolModelChecker';

const seedArg = process.argv.find((a) => a.startsWith('--seeds='));
const seedCount = seedArg ? Math.max(1, Number(seedArg.split('=')[1])) : 100_000;

const t0 = Date.now();
const bfs = verifyProtocolStateSpaceBfs();
const bfsMs = Date.now() - t0;

if (!bfs.ok) {
  console.error(`[ARM-1 BFS] FAIL: ${bfs.counterexample}`);
  process.exit(1);
}
console.log(
  `[ARM-1 BFS] PASS in ${bfsMs} ms: ${bfs.statesExplored} states, ${bfs.transitionsChecked} transitions, ${bfs.terminalStates} terminal states, 0 counterexamples [${bfs.invariantsChecked.join(', ')}]`,
);

const t1 = Date.now();
const dst = runDeterministicProtocolSim({ seedCount });
const dstMs = Date.now() - t1;

if (!dst.ok) {
  console.error(`[ARM-1 DST] FAIL on seed=${dst.failingSeed}: ${dst.failureReason}`);
  process.exit(1);
}
console.log(
  `[ARM-1 DST] PASS in ${dstMs} ms: ${dst.seedsRun.toLocaleString('en-US')} seeds, ${dst.totalSteps.toLocaleString('en-US')} steps, ${dst.crashesInjected.toLocaleString('en-US')} crashes, ${dst.leaseRevokesFenced.toLocaleString('en-US')} fenced revokes, ${dst.rollForwardsCompleted.toLocaleString('en-US')} M4+M5 roll-forwards, 0 violations`,
);
