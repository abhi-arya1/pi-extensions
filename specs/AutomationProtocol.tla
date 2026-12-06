---- MODULE AutomationProtocol ----
(*
  Formal model of Pi's `automations.ts` + `lib/automation-store.ts`:
    1. Global leader-lease protocol (O_EXCL atomic create + guarded stale takeover
       vs. naive read-rename-reverify) with session crashes and lease TTL expiration.
    2. Bounded webhook burst queue + oneShot completion semantics.

  Run:
    everystate specs/AutomationProtocol.tla
    everystate -config specs/AutomationProtocolBrokenQueue.cfg specs/AutomationProtocol.tla
    everystate -config specs/AutomationProtocolBrokenLease.cfg specs/AutomationProtocol.tla
*)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Sessions,         \* Set of Pi sessions competing for global leader lease, e.g. {s1, s2}
  MaxTime,          \* Finite logical clock bound
  LeaseTTL,         \* Lease TTL in logical ticks (e.g. 2)
  MaxEvents,        \* Total webhook events that can arrive
  UseEventQueue,    \* TRUE = queue events while inFlight; FALSE = drop while inFlight (bug)
  UseAtomicAcquire  \* TRUE = O_EXCL create + steal-lock takeover; FALSE = read-rename-reverify (bug)

ASSUME LeaseTTL >= 1 /\ MaxTime >= LeaseTTL /\ MaxEvents >= 1

NoOwner == "NONE"

VARIABLES
  clock,            \* Logical time 0..MaxTime
  leaseOwner,       \* On-disk automations.lock.json owner (Sessions \cup {NoOwner})
  leaseExpiry,      \* On-disk lease expiry timestamp (0..MaxTime + LeaseTTL)
  stealLock,        \* On-disk automations.lock.json.steal owner (Sessions \cup {NoOwner})
  alive,            \* [Sessions -> BOOLEAN] whether session process is alive
  pc,               \* [Sessions -> {"idle", "checked", "wrote"}] step in naive acquire
  believesLeader,   \* [Sessions -> BOOLEAN] whether session thinks it holds the global lease

  \* Webhook burst + oneShot model for a single active event-triggered automation
  autoStatus,       \* "active" | "completed"
  inFlight,         \* BOOLEAN: executeAutomation currently running
  inFlightKind,     \* "none" | "noise" | "crit"
  queue,            \* Sequence of queued event kinds ("noise" | "crit")
  arrived,          \* Count of events arrived (0..MaxEvents)
  accepted,         \* Count of events accepted while automation was active
  processed,        \* Count of events actually executed
  critArrived,      \* Whether a critical event arrived while active
  wakes             \* Count of wakes emitted (critical events)

vars == <<
  clock, leaseOwner, leaseExpiry, stealLock, alive, pc, believesLeader,
  autoStatus, inFlight, inFlightKind, queue, arrived, accepted, processed, critArrived, wakes
>>

TypeOK ==
  /\ clock \in 0..MaxTime
  /\ leaseOwner \in Sessions \cup {NoOwner}
  /\ leaseExpiry \in 0..(MaxTime + LeaseTTL)
  /\ stealLock \in Sessions \cup {NoOwner}
  /\ alive \in [Sessions -> BOOLEAN]
  /\ pc \in [Sessions -> {"idle", "checked", "wrote"}]
  /\ believesLeader \in [Sessions -> BOOLEAN]
  /\ autoStatus \in {"active", "completed"}
  /\ inFlight \in BOOLEAN
  /\ inFlightKind \in {"none", "noise", "crit"}
  /\ Len(queue) <= MaxEvents
  /\ arrived \in 0..MaxEvents
  /\ accepted \in 0..MaxEvents
  /\ processed \in 0..MaxEvents
  /\ critArrived \in BOOLEAN
  /\ wakes \in 0..MaxEvents

Init ==
  /\ clock = 0
  /\ leaseOwner = NoOwner
  /\ leaseExpiry = 0
  /\ stealLock = NoOwner
  /\ alive = [s \in Sessions |-> TRUE]
  /\ pc = [s \in Sessions |-> "idle"]
  /\ believesLeader = [s \in Sessions |-> FALSE]
  /\ autoStatus = "active"
  /\ inFlight = FALSE
  /\ inFlightKind = "none"
  /\ queue = <<>>
  /\ arrived = 0
  /\ accepted = 0
  /\ processed = 0
  /\ critArrived = FALSE
  /\ wakes = 0

\* ---------------------------------------------------------------------------
\* Part 1: Leader lease protocol (lib/automation-store.ts: tryAcquireOrRenewLease)
\* ---------------------------------------------------------------------------

LeaseStale ==
  /\ leaseOwner # NoOwner
  /\ (\/ ~alive[leaseOwner]
      \/ clock >= leaseExpiry)

LeaseAvailable(s) ==
  \/ leaseOwner = NoOwner
  \/ leaseOwner = s
  \/ (leaseOwner \in Sessions /\ ~alive[leaseOwner])
  \/ clock >= leaseExpiry

\* --- Atomic protocol (UseAtomicAcquire = TRUE) ---

\* Atomic O_CREAT|O_EXCL create when lockfile does not exist
AtomicCreate(s) ==
  /\ UseAtomicAcquire
  /\ alive[s]
  /\ leaseOwner = NoOwner
  /\ leaseOwner' = s
  /\ leaseExpiry' = clock + LeaseTTL
  /\ believesLeader' = [believesLeader EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<clock, stealLock, alive, pc,
                 autoStatus, inFlight, inFlightKind, queue, arrived, accepted, processed, critArrived, wakes>>

\* Current owner renews its own unexpired lease
AtomicRenew(s) ==
  /\ UseAtomicAcquire
  /\ alive[s]
  /\ leaseOwner = s
  /\ clock < leaseExpiry
  /\ leaseExpiry' = clock + LeaseTTL
  /\ believesLeader' = [believesLeader EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<clock, leaseOwner, stealLock, alive, pc,
                 autoStatus, inFlight, inFlightKind, queue, arrived, accepted, processed, critArrived, wakes>>

\* Acquire .steal lock (O_CREAT|O_EXCL) before touching a stale lockfile
BeginSteal(s) ==
  /\ UseAtomicAcquire
  /\ alive[s]
  /\ LeaseStale
  /\ stealLock = NoOwner
  /\ stealLock' = s
  /\ UNCHANGED <<clock, leaseOwner, leaseExpiry, alive, pc, believesLeader,
                 autoStatus, inFlight, inFlightKind, queue, arrived, accepted, processed, critArrived, wakes>>

\* While holding .steal, re-check staleness; if still stale, unlink + O_EXCL recreate and release .steal
CompleteSteal(s) ==
  /\ UseAtomicAcquire
  /\ alive[s]
  /\ stealLock = s
  /\ IF LeaseStale \/ leaseOwner = NoOwner
     THEN /\ leaseOwner' = s
          /\ leaseExpiry' = clock + LeaseTTL
          /\ believesLeader' = [believesLeader EXCEPT ![s] = TRUE]
     ELSE UNCHANGED <<leaseOwner, leaseExpiry, believesLeader>>
  /\ stealLock' = NoOwner
  /\ UNCHANGED <<clock, alive, pc,
                 autoStatus, inFlight, inFlightKind, queue, arrived, accepted, processed, critArrived, wakes>>

\* --- Naive read-rename-reverify protocol (UseAtomicAcquire = FALSE) ---

NaiveCheck(s) ==
  /\ ~UseAtomicAcquire
  /\ alive[s]
  /\ pc[s] = "idle"
  /\ LeaseAvailable(s)
  /\ pc' = [pc EXCEPT ![s] = "checked"]
  /\ UNCHANGED <<clock, leaseOwner, leaseExpiry, stealLock, alive, believesLeader,
                 autoStatus, inFlight, inFlightKind, queue, arrived, accepted, processed, critArrived, wakes>>

NaiveWrite(s) ==
  /\ ~UseAtomicAcquire
  /\ alive[s]
  /\ pc[s] = "checked"
  /\ leaseOwner' = s
  /\ leaseExpiry' = clock + LeaseTTL
  /\ pc' = [pc EXCEPT ![s] = "wrote"]
  /\ UNCHANGED <<clock, stealLock, alive, believesLeader,
                 autoStatus, inFlight, inFlightKind, queue, arrived, accepted, processed, critArrived, wakes>>

NaiveVerify(s) ==
  /\ ~UseAtomicAcquire
  /\ alive[s]
  /\ pc[s] = "wrote"
  /\ pc' = [pc EXCEPT ![s] = "idle"]
  /\ believesLeader' = [believesLeader EXCEPT ![s] = (leaseOwner = s)]
  /\ UNCHANGED <<clock, leaseOwner, leaseExpiry, stealLock, alive,
                 autoStatus, inFlight, inFlightKind, queue, arrived, accepted, processed, critArrived, wakes>>

\* Session crashes (PID dies)
SessionCrash(s) ==
  /\ alive[s]
  /\ alive' = [alive EXCEPT ![s] = FALSE]
  /\ pc' = [pc EXCEPT ![s] = "idle"]
  /\ believesLeader' = [believesLeader EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<clock, leaseOwner, leaseExpiry, stealLock,
                 autoStatus, inFlight, inFlightKind, queue, arrived, accepted, processed, critArrived, wakes>>

\* Logical time advances by 1 tick; any leader whose lease expired steps down
Tick ==
  /\ clock < MaxTime
  /\ clock' = clock + 1
  /\ believesLeader' = [s \in Sessions |->
       IF believesLeader[s] /\ (leaseOwner # s \/ clock' >= leaseExpiry)
       THEN FALSE
       ELSE believesLeader[s]]
  /\ UNCHANGED <<leaseOwner, leaseExpiry, stealLock, alive, pc,
                 autoStatus, inFlight, inFlightKind, queue, arrived, accepted, processed, critArrived, wakes>>

\* ---------------------------------------------------------------------------
\* Part 2: Webhook burst queue + oneShot (extensions/automations.ts)
\* ---------------------------------------------------------------------------

WebhookArrive(kind) ==
  /\ arrived < MaxEvents
  /\ autoStatus = "active"
  /\ arrived' = arrived + 1
  /\ accepted' = accepted + 1
  /\ critArrived' = (critArrived \/ kind = "crit")
  /\ IF ~inFlight
     THEN /\ inFlight' = TRUE
          /\ inFlightKind' = kind
          /\ UNCHANGED queue
     ELSE IF UseEventQueue
          THEN /\ queue' = Append(queue, kind)
               /\ UNCHANGED <<inFlight, inFlightKind>>
          ELSE UNCHANGED <<inFlight, inFlightKind, queue>>
  /\ UNCHANGED <<clock, leaseOwner, leaseExpiry, stealLock, alive, pc, believesLeader, autoStatus, processed, wakes>>

FinishRun ==
  /\ inFlight
  /\ processed' = processed + 1
  /\ IF inFlightKind = "crit"
     THEN /\ wakes' = wakes + 1
          /\ autoStatus' = "completed"
          /\ inFlight' = FALSE
          /\ inFlightKind' = "none"
          /\ queue' = <<>>
     ELSE /\ UNCHANGED <<wakes, autoStatus>>
          /\ IF Len(queue) > 0
             THEN /\ inFlight' = TRUE
                  /\ inFlightKind' = Head(queue)
                  /\ queue' = Tail(queue)
             ELSE /\ inFlight' = FALSE
                  /\ inFlightKind' = "none"
                  /\ queue' = <<>>
  /\ UNCHANGED <<clock, leaseOwner, leaseExpiry, stealLock, alive, pc, believesLeader, arrived, accepted, critArrived>>

Next ==
  \/ \E s \in Sessions:
       AtomicCreate(s) \/ AtomicRenew(s) \/ BeginSteal(s) \/ CompleteSteal(s)
       \/ NaiveCheck(s) \/ NaiveWrite(s) \/ NaiveVerify(s)
       \/ SessionCrash(s)
  \/ Tick
  \/ \E k \in {"noise", "crit"}: WebhookArrive(k)
  \/ FinishRun

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* Safety Invariants
\* ---------------------------------------------------------------------------

\* Promise 1: At most one alive session believes it is the global leader at any instant.
AtMostOneLeader ==
  Cardinality({s \in Sessions : alive[s] /\ believesLeader[s]}) <= 1

\* Promise 2: Once quiescent, any critical event that arrived while active MUST have woken & completed.
NoDroppedCriticalEvent ==
  (~inFlight /\ Len(queue) = 0 /\ critArrived) => (wakes = 1 /\ autoStatus = "completed")

\* Promise 3: oneShot never wakes more than once.
OneShotAtMostOnce ==
  wakes <= 1

====
