# Factory Floor Traffic & Bay Interlock

A local, simulated industrial traffic interlock with a REST API, SQLite persistence and a polling operator console. The server binds to loopback.

## Run

1. Install Node.js 24 or newer.
2. From this folder, run `npm start`.
3. Open [the operator console](http://127.0.0.1:3000).
4. Run `npm test` to verify the domain and HTTP behavior.

There are no package dependencies. The default database is `data/factory.sqlite`. Set `FACTORY_DATA_DIR` to use a different data directory or `PORT` to change the HTTP port. See the [REST API](docs/API.md) for requests and responses.

For a quick walkthrough, request North / South green, wait until the actual signal is green, then send an emergency arrival to East / West. Observe yellow, all red and the emergency green. Clear the emergency to resume any unexpired manual request. Run **Concurrent stress test** to send five parallel requests, including a duplicate truck event and a manual request racing an emergency.

## Architecture & Concurrency Strategy

```text
apps/operator-console/public/           Operator console
services/interlock-api/src/
  main.js                              Process startup and dependency wiring
  application/interlock-service.js     Use cases and junction snapshots
  domain/interlock.js                  Scheduling, clearance and fault transitions
  adapters/
    http/server.js                     REST routing and input validation
    persistence/sqlite-store.js        Transactions and immutable audit storage
    controller/simulator.js            Simulated responses and periodic tick
tests/unit/                            Domain tests with a caller-supplied clock
tests/integration/                     HTTP, concurrency and restart tests
docs/API.md                            REST API reference
```

The API serves the standalone console assets on the same origin for local use. The console communicates through REST. HTTP delegates use cases to the application service, which coordinates the domain and adapters. The domain works without HTTP, browser code, SQLite or timers.

SQLite loads and updates each junction inside a `BEGIN IMMEDIATE` transaction. Event claims, state changes and audit rows commit together. The Node event loop serializes synchronous transactions, including controller ticks. SQLite supplies the writer lock and WAL durability. Run one interlock API process per database.

The simulator ticks every 100 ms to service deadlines and controller responses. HTTP handlers never wait for a phase or acknowledgement. The console polls about three times a second and tracks junction selection, pending operations, status and history in the browser.

## Scheduling & State Machine

Automatic score is `4 × queue size + highest queued vehicle weight + 0.5 × oldest wait in seconds`. Weights are emergency 30, truck 12, forklift 6 and employee vehicle 2. An opposing approach with a vehicle waiting at least 45 seconds takes priority over the weighted score. Normal handovers wait for a minimum eight-second confirmed green. Ties use North / South first. Emergencies take precedence over manual and automatic scheduling, with the oldest queued emergency winning between directions. A confirmed green already facing the winning emergency can remain green.

The state machine emits a command for one target signal pair at a time. Green can advance only to yellow on the same approach. Yellow lasts at least five seconds after acknowledgement, then both approaches are commanded red. The state machine waits at least two seconds from confirmed all-red before issuing green. It reevaluates the target after clearance. When the winning request changes while a green command is still pending, the simulator discards that unapplied command and fences off its ID.

An acknowledgement alone updates actual signals. While a command is pending, the dashboard shows DEGRADED and also shows the current scheduling mode. NACK, offline and acknowledgement timeout latch DEGRADED, set desired signals to all red, and retain the last confirmed actual signals. A response is due within three seconds. The healthy simulator auto-acknowledges after about 900 ms. To force a fault, use Offline at any time or use NACK or Delayed ACK while a command is pending. The default delayed ACK setting exceeds the deadline. ACK without a command ID restores a faulted controller to online and starts a clearance recovery.

Manual requests hold for 30 seconds from acceptance. The first unexpired direction wins. A repeat for that direction is idempotent and does not extend the lease. Return to automatic releases it immediately. Emergency demand suspends a lease until the emergency clears or the lease expires, and fresh manual requests during emergency are rejected. An emergency can interrupt minimum automatic green time. An emergency queue on the winning approach remains active until its vehicles clear.

## Crash Recovery Protocol

SQLite stores queues, the last sequence per vehicle, global event IDs, the manual lease, controller status, signal state, pending command and audit history. Startup discards persisted pending command IDs, targets all red, preserves the last confirmed actual signals and records a restart. Recovery starts its timers afresh. If green was confirmed, recovery commands yellow first. If yellow was confirmed, it waits a full new yellow interval before commanding all red. If red was confirmed, it waits a fresh all-red interval. Normal scheduling resumes after confirmed clearance. Persisted controller faults require a simulated reconnect. Phase elapsed time while the process was down does not count toward recovery.

## Assumptions / Questions / Requirement Issues

- Zone identity is a junction ID with two fixed approach groups. The assessment describes junction and controller behavior, so a separate bay reservation or dock protocol has no defined API or workflow in this implementation.
- Sequence numbers are monotonic per vehicle per junction. Event IDs are globally unique. A clear can establish a watermark even if its arrival has yet to arrive. Higher-sequence arrivals may explicitly re-queue a vehicle; repeated arrivals on the same approach preserve its wait start. Wait uses server receipt time, so client clock skew does not affect scheduling.
- The simulator applies changes only when the corresponding ACK transaction commits. Controller recovery with real hardware would require reading back the controller and an independently enforced safety interlock. The simulated last-confirmed value is the recovery input here.
- Automatic mode holds its current green while there is no competing demand. Starvation protection applies during automatic operation. A manual lease or sustained emergency can defer normal traffic.
- Phase timers use monotonic elapsed time within each process, anchored to wall time at startup for audit timestamps. The server assumes a loopback-only operator. Audit records are immutable through the API and protected by SQLite update/delete triggers.

## Implementation Status & Next Steps

Implemented REST telemetry, deterministic arbitration, non-blocking clearance, controller response simulation, restart persistence, filterable history, dynamic junctions and the responsive operator console. The suite covers phase timing, emergency and manual conflicts, sequence and replay handling, fault recovery, and concurrent HTTP events. Optional MQTT is omitted. For a plant deployment, the next steps would include authorization, a controller readback protocol, and hardware-in-the-loop verification.

## AI / Tool Usage

OpenAI Codex read the assessment, designed and implemented the solution, wrote the API documentation and tests, and ran verification. Poppler rendered the three assessment pages for inspection.
