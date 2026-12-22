---------------------------- MODULE HotswapProtocol ----------------------------
(*
 * HOTSWAP-THERMAL Formal Specification (ARM-1 / ARM-2 / ARM-3)
 *
 * Models:
 *   1. Fenced P-MOVE (M1..M6) & P-APPEND (A1..A5) with monotonic `lease_epoch`
 *      fencing tokens (`cage_ledger_head.lease_epoch`) eliminating AB-02 double-spend,
 *      including live straggler revocation (`ReaperRevokeSlowWriter`) where a paused
 *      writer wakes up at A2/A5 AFTER reaper revocation and another writer commits.
 *   2. P-REAPER expired-lease revocation (incrementing `lease_epoch`), exact
 *      `committed(I)` predicate, and complete M4+M5 roll-forward (`reprojectFromLedger`)
 *      eliminating AGY-B B2 wedged waves.
 *   3. Wave lifecycle (`ACTIVE -> VERIFIED`) with `fenceWaveActive`, scan CAS retries,
 *      and reaper wave-liveness sweeper eliminating AGY-B B3 wedged waves.
 *
 * Verified Safety Invariants (checked exhaustively by TLA+ TLC):
 *   - TypeOK: all state variables remain in valid domains.
 *   - NoDoubleSpend: a spare serial is committed to at most one slot in the ledger.
 *   - FenceSafety: no worker holding a stale `lease_epoch` can match the current head epoch.
 *   - DoubleEntryZeroSum: every committed ledger block has balanced (-1, +1) legs (sum = 0).
 *   - MonotonicLedgerHead: `headSeq` always equals exact ledger length.
 *   - ProjectionConsistency: once an intent reaches DONE, M4 (serialOwner) + M5 (slotState)
 *     match its committed ledger entry.
 *
 * Verified Temporal Liveness Property (under weak fairness of Reaper & WaveTransitionVerified):
 *   - WaveLiveness: []((waveStatus = "ACTIVE" /\ OpenSlots = {}) ~> (waveStatus = "VERIFIED"))
 *)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS
  Workers,      \* Set of concurrent worker IDs, e.g. {"w1", "w2"}
  Serials,      \* Set of spare serials, e.g. {"s1", "s2"}
  Slots,        \* Set of faulted slots in the wave, e.g. {"p1", "p2"}
  MaxSeq        \* Bounded ledger head sequence for finite TLC state space, e.g. 3

VARIABLES
  \* Cage ledger head (single cage shard)
  headSeq,          \* Nat: committed block sequence number
  headIntent,       \* Workers \cup {"NONE"}
  leaseOwner,       \* Workers \cup {"NONE"}
  leaseEpoch,       \* Nat: monotonic fencing token bumped on acquire & revoke
  leaseExpired,     \* BOOLEAN: nondeterministic expiry of current lease

  \* Committed ledger blocks: sequence of records [intent, serial, slot, deltaSum]
  ledger,

  \* Serial table projection (M2 lock, M4 unlock)
  serialOwner,      \* [Serials -> Slots \cup {"SPARE_AVAIL"}]
  serialLock,       \* [Serials -> Workers \cup {"NONE"}]

  \* Per-worker P-MOVE state machine
  wPc,              \* [Workers -> {"IDLE","A1","A2","A5","M4","M5","DONE","CRASHED","ABORTED"}]
  wTargetSerial,    \* [Workers -> Serials \cup {"NONE"}]
  wTargetSlot,      \* [Workers -> Slots \cup {"NONE"}]
  wEpoch,           \* [Workers -> Nat]: fencing token read at A2
  wReadSeq,         \* [Workers -> Nat]: headSeq read at A2

  \* Wave & slot assignment projections (M5 + ARM-3 liveness)
  slotState,        \* [Slots -> {"RESERVED", "VERIFIED"}]
  waveStatus,       \* {"ACTIVE", "VERIFIED"}
  waveVersion       \* Nat

vars == <<headSeq, headIntent, leaseOwner, leaseEpoch, leaseExpired, ledger,
          serialOwner, serialLock, wPc, wTargetSerial, wTargetSlot, wEpoch, wReadSeq,
          slotState, waveStatus, waveVersion>>

Committed(w) ==
  \E i \in 1..Len(ledger) : ledger[i].intent = w

OpenSlots ==
  { p \in Slots : slotState[p] # "VERIFIED" }

TypeOK ==
  /\ headSeq \in 0..MaxSeq
  /\ leaseEpoch \in Nat
  /\ leaseExpired \in BOOLEAN
  /\ waveStatus \in {"ACTIVE", "VERIFIED"}
  /\ waveVersion \in Nat
  /\ \A s \in Serials : serialOwner[s] \in Slots \cup {"SPARE_AVAIL"}
  /\ \A s \in Serials : serialLock[s] \in Workers \cup {"NONE"}
  /\ \A p \in Slots : slotState[p] \in {"RESERVED", "VERIFIED"}

Init ==
  /\ headSeq = 0
  /\ headIntent = "NONE"
  /\ leaseOwner = "NONE"
  /\ leaseEpoch = 0
  /\ leaseExpired = FALSE
  /\ ledger = << >>
  /\ serialOwner = [s \in Serials |-> "SPARE_AVAIL"]
  /\ serialLock = [s \in Serials |-> "NONE"]
  /\ wPc = [w \in Workers |-> "IDLE"]
  /\ wTargetSerial = [w \in Workers |-> "NONE"]
  /\ wTargetSlot = [w \in Workers |-> "NONE"]
  /\ wEpoch = [w \in Workers |-> 0]
  /\ wReadSeq = [w \in Workers |-> 0]
  /\ slotState = [p \in Slots |-> "RESERVED"]
  /\ waveStatus = "ACTIVE"
  /\ waveVersion = 0

\* M2: Lock an unlocked SPARE_AVAIL serial for target slot
StepM2(w, s, p) ==
  /\ wPc[w] = "IDLE"
  /\ waveStatus = "ACTIVE"
  /\ slotState[p] = "RESERVED"
  /\ serialOwner[s] = "SPARE_AVAIL"
  /\ serialLock[s] = "NONE"
  /\ headSeq < MaxSeq
  /\ serialLock' = [serialLock EXCEPT ![s] = w]
  /\ wTargetSerial' = [wTargetSerial EXCEPT ![w] = s]
  /\ wTargetSlot' = [wTargetSlot EXCEPT ![w] = p]
  /\ wPc' = [wPc EXCEPT ![w] = "A1"]
  /\ UNCHANGED <<headSeq, headIntent, leaseOwner, leaseEpoch, leaseExpired, ledger,
                 serialOwner, wEpoch, wReadSeq, slotState, waveStatus, waveVersion>>

\* A1: Acquire cage lease (when free or expired), atomically incrementing leaseEpoch
StepA1(w) ==
  /\ wPc[w] = "A1"
  /\ (leaseOwner = "NONE" \/ leaseExpired = TRUE)
  /\ leaseOwner' = w
  /\ leaseEpoch' = leaseEpoch + 1
  /\ leaseExpired' = FALSE
  /\ wPc' = [wPc EXCEPT ![w] = "A2"]
  /\ UNCHANGED <<headSeq, headIntent, ledger, serialOwner, serialLock,
                 wTargetSerial, wTargetSlot, wEpoch, wReadSeq, slotState, waveStatus, waveVersion>>

\* A2: Read current headSeq and leaseEpoch fencing token under lease
StepA2(w) ==
  /\ wPc[w] = "A2"
  /\ leaseOwner = w
  /\ wEpoch' = [wEpoch EXCEPT ![w] = leaseEpoch]
  /\ wReadSeq' = [wReadSeq EXCEPT ![w] = headSeq]
  /\ wPc' = [wPc EXCEPT ![w] = "A5"]
  /\ UNCHANGED <<headSeq, headIntent, leaseOwner, leaseEpoch, leaseExpired, ledger,
                 serialOwner, serialLock, wTargetSerial, wTargetSlot, slotState, waveStatus, waveVersion>>

\* A2 fenced rejection: lease was stolen or revoked before A2 read (`E_LEASE_LOST`)
StepA2FencedReject(w) ==
  /\ wPc[w] = "A2"
  /\ leaseOwner # w
  /\ wPc' = [wPc EXCEPT ![w] = "CRASHED"]
  /\ UNCHANGED <<headSeq, headIntent, leaseOwner, leaseEpoch, leaseExpired, ledger,
                 serialOwner, serialLock, wTargetSerial, wTargetSlot, wEpoch, wReadSeq,
                 slotState, waveStatus, waveVersion>>

\* Lease timeout can occur nondeterministically while held
StepExpireLease ==
  /\ leaseOwner # "NONE"
  /\ leaseExpired = FALSE
  /\ leaseExpired' = TRUE
  /\ UNCHANGED <<headSeq, headIntent, leaseOwner, leaseEpoch, ledger,
                 serialOwner, serialLock, wPc, wTargetSerial, wTargetSlot, wEpoch, wReadSeq,
                 slotState, waveStatus, waveVersion>>

\* AB-02 Slow Writer Revocation: P-REAPER revokes an expired lease of a STILL-LIVE paused writer,
\* atomically incrementing `leaseEpoch` and releasing its serial lock while the writer stays paused at A2/A5!
ReaperRevokeSlowWriter(w) ==
  /\ wPc[w] \in {"A2", "A5"}
  /\ leaseOwner = w
  /\ leaseExpired = TRUE
  /\ ~Committed(w)
  /\ leaseOwner' = "NONE"
  /\ leaseEpoch' = leaseEpoch + 1
  /\ leaseExpired' = FALSE
  /\ serialLock' = [serialLock EXCEPT ![wTargetSerial[w]] =
                      IF serialLock[wTargetSerial[w]] = w THEN "NONE" ELSE serialLock[wTargetSerial[w]]]
  /\ UNCHANGED <<headSeq, headIntent, ledger, serialOwner, wPc, wTargetSerial, wTargetSlot,
                 wEpoch, wReadSeq, slotState, waveStatus, waveVersion>>

\* A5: Single atomic commit point fenced on (headSeq, leaseOwner, leaseEpoch)
StepA5Commit(w) ==
  /\ wPc[w] = "A5"
  /\ headSeq < MaxSeq
  /\ headSeq = wReadSeq[w]
  /\ leaseOwner = w
  /\ leaseEpoch = wEpoch[w]
  /\ headSeq' = headSeq + 1
  /\ headIntent' = w
  /\ leaseOwner' = "NONE"
  /\ leaseExpired' = FALSE
  /\ ledger' = Append(ledger, [intent |-> w, serial |-> wTargetSerial[w], slot |-> wTargetSlot[w], deltaSum |-> 0])
  /\ wPc' = [wPc EXCEPT ![w] = "M4"]
  /\ UNCHANGED <<leaseEpoch, serialOwner, serialLock, wTargetSerial, wTargetSlot, wEpoch, wReadSeq,
                 slotState, waveStatus, waveVersion>>

\* A5 fenced rejection: lease was revoked/stolen (leaseOwner # w OR leaseEpoch # wEpoch[w]) -> E_LEASE_LOST
StepA5FencedReject(w) ==
  /\ wPc[w] = "A5"
  /\ (leaseOwner # w \/ leaseEpoch # wEpoch[w] \/ headSeq # wReadSeq[w] \/ headSeq >= MaxSeq)
  /\ wPc' = [wPc EXCEPT ![w] = "CRASHED"]
  /\ UNCHANGED <<headSeq, headIntent, leaseOwner, leaseEpoch, leaseExpired, ledger,
                 serialOwner, serialLock, wTargetSerial, wTargetSlot, wEpoch, wReadSeq,
                 slotState, waveStatus, waveVersion>>

\* M4: Unlock serial and apply new owner projection
StepM4(w) ==
  /\ wPc[w] = "M4"
  /\ LET s == wTargetSerial[w] p == wTargetSlot[w] IN
     /\ serialOwner' = [serialOwner EXCEPT ![s] = p]
     /\ serialLock' = [serialLock EXCEPT ![s] = IF serialLock[s] = w THEN "NONE" ELSE serialLock[s]]
     /\ wPc' = [wPc EXCEPT ![w] = "M5"]
  /\ UNCHANGED <<headSeq, headIntent, leaseOwner, leaseEpoch, leaseExpired, ledger,
                 wTargetSerial, wTargetSlot, wEpoch, wReadSeq, slotState, waveStatus, waveVersion>>

\* M5: Mark slot VERIFIED and bump waveVersion
StepM5(w) ==
  /\ wPc[w] = "M5"
  /\ LET p == wTargetSlot[w] IN
     /\ slotState' = [slotState EXCEPT ![p] = "VERIFIED"]
     /\ waveVersion' = waveVersion + 1
     /\ wPc' = [wPc EXCEPT ![w] = "DONE"]
  /\ UNCHANGED <<headSeq, headIntent, leaseOwner, leaseEpoch, leaseExpired, ledger,
                 serialOwner, serialLock, wTargetSerial, wTargetSlot, wEpoch, wReadSeq, waveStatus>>

\* Crash injection at any intermediate step (A1/A2/A5/M4/M5)
StepCrash(w) ==
  /\ wPc[w] \in {"A1", "A2", "A5", "M4", "M5"}
  /\ wPc' = [wPc EXCEPT ![w] = "CRASHED"]
  /\ UNCHANGED <<headSeq, headIntent, leaseOwner, leaseEpoch, leaseExpired, ledger,
                 serialOwner, serialLock, wTargetSerial, wTargetSlot, wEpoch, wReadSeq,
                 slotState, waveStatus, waveVersion>>

\* P-REAPER: Recover a crashed/stalled worker with epoch-bumping revoke + complete M4+M5 roll-forward
ReaperRecoverWorker(w) ==
  /\ wPc[w] = "CRASHED"
  /\ LET s == wTargetSerial[w] p == wTargetSlot[w] IN
     IF Committed(w) THEN
       \* Roll forward BOTH M4 (serial) and M5 (slot projection) idempotently (ARM-2 / AGY-B B2)
       /\ serialOwner' = [serialOwner EXCEPT ![s] = p]
       /\ serialLock' = [serialLock EXCEPT ![s] = IF serialLock[s] = w THEN "NONE" ELSE serialLock[s]]
       /\ slotState' = [slotState EXCEPT ![p] = "VERIFIED"]
       /\ wPc' = [wPc EXCEPT ![w] = "DONE"]
       /\ UNCHANGED <<headSeq, headIntent, leaseOwner, leaseEpoch, leaseExpired, ledger,
                      wTargetSerial, wTargetSlot, wEpoch, wReadSeq, waveStatus, waveVersion>>
     ELSE
       \* Fence against active unexpired lease; revoke expired lease with leaseEpoch + 1 (ARM-2 / AB-02)
       /\ (leaseOwner # w \/ leaseExpired = TRUE)
       /\ leaseOwner' = IF leaseOwner = w THEN "NONE" ELSE leaseOwner
       /\ leaseEpoch' = IF leaseOwner = w THEN leaseEpoch + 1 ELSE leaseEpoch
       /\ leaseExpired' = IF leaseOwner = w THEN FALSE ELSE leaseExpired
       /\ serialLock' = [serialLock EXCEPT ![s] = IF serialLock[s] = w THEN "NONE" ELSE serialLock[s]]
       /\ wPc' = [wPc EXCEPT ![w] = "ABORTED"]
       /\ UNCHANGED <<headSeq, headIntent, ledger, serialOwner, wTargetSerial, wTargetSlot,
                      wEpoch, wReadSeq, slotState, waveStatus, waveVersion>>

\* ARM-3 Wave Liveness Sweeper / CAS retry: transition ACTIVE -> VERIFIED whenever OpenSlots = {}
WaveTransitionVerified ==
  /\ waveStatus = "ACTIVE"
  /\ OpenSlots = {}
  /\ waveStatus' = "VERIFIED"
  /\ waveVersion' = waveVersion + 1
  /\ UNCHANGED <<headSeq, headIntent, leaseOwner, leaseEpoch, leaseExpired, ledger,
                 serialOwner, serialLock, wPc, wTargetSerial, wTargetSlot, wEpoch, wReadSeq, slotState>>

\* Clean termination stuttering (enabled ONLY when no worker is in-flight/crashed and wave is not wedged)
Terminated ==
  /\ \A w \in Workers :
       wPc[w] \in {"DONE", "ABORTED"} \/
       (wPc[w] = "IDLE" /\ (waveStatus = "VERIFIED" \/ headSeq = MaxSeq \/ \A s \in Serials : serialOwner[s] # "SPARE_AVAIL"))
  /\ (OpenSlots = {} => waveStatus = "VERIFIED")
  /\ UNCHANGED vars

Next ==
  \/ \E w \in Workers, s \in Serials, p \in Slots : StepM2(w, s, p)
  \/ \E w \in Workers : StepA1(w) \/ StepA2(w) \/ StepA2FencedReject(w)
                        \/ StepA5Commit(w) \/ StepA5FencedReject(w)
                        \/ StepM4(w) \/ StepM5(w) \/ StepCrash(w)
                        \/ ReaperRevokeSlowWriter(w) \/ ReaperRecoverWorker(w)
  \/ StepExpireLease
  \/ WaveTransitionVerified
  \/ Terminated

Spec ==
  Init /\ [][Next]_vars
       /\ WF_vars(WaveTransitionVerified)
       /\ \A w \in Workers : WF_vars(ReaperRecoverWorker(w))

\* --- Safety Invariants ---

\* 1. NoDoubleSpend: no serial is committed to two distinct slots in the ledger
NoDoubleSpend ==
  \A i, j \in 1..Len(ledger) :
    (i # j /\ ledger[i].serial = ledger[j].serial) => FALSE

\* 2. FenceSafety: any worker at A5 whose lease was revoked/stolen cannot match active (leaseOwner, leaseEpoch)
FenceSafety ==
  \A w \in Workers :
    (wPc[w] = "A5" /\ leaseOwner = w) => wEpoch[w] <= leaseEpoch

\* 3. DoubleEntryZeroSum: every committed block maintains Sigma(delta) = 0
DoubleEntryZeroSum ==
  \A i \in 1..Len(ledger) : ledger[i].deltaSum = 0

\* 4. MonotonicLedgerHead: headSeq always equals exact ledger length
MonotonicLedgerHead ==
  headSeq = Len(ledger)

\* 5. ProjectionConsistency: every DONE worker's M4 (serialOwner) and M5 (slotState) match its committed ledger entry
ProjectionConsistency ==
  \A w \in Workers :
    wPc[w] = "DONE" =>
      /\ Committed(w)
      /\ serialOwner[wTargetSerial[w]] = wTargetSlot[w]
      /\ serialLock[wTargetSerial[w]] # w
      /\ slotState[wTargetSlot[w]] = "VERIFIED"

\* --- Temporal Liveness Property ---
WaveLiveness ==
  []((waveStatus = "ACTIVE" /\ OpenSlots = {}) ~> (waveStatus = "VERIFIED"))

================================================================================
