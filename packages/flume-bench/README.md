# @joaofnds/flume-bench

Comparative benchmark harness for [`@joaofnds/flume`](../flume) adapters. It imports
every adapter and a BullMQ baseline and runs them through the same matrix on the same
Redis, so the numbers are directly comparable. Private (never published).

```
bun run nx bench @joaofnds/flume-bench
```

Runs `benchmark/throughput.bench.ts` under Bun inside a docker-compose Redis (port 6381). For each variant (payload × count ×
concurrency) it reports, all on the same backend:

- **throughput** — msg/s from mitata's median op time (warmup + multiple samples)
- **latency** — per-message dispatch→process p50/p95/p99 under burst
- **redis ops** — data-plane commands per message + Lua (EVAL/EVALSHA) calls, from
  `CONFIG RESETSTAT` + `INFO commandstats`

`bun run nx bench:profile @joaofnds/flume-bench` runs the single-system event-loop /
Redis-CPU profiler under Node. Bun currently returns zero event-loop utilization,
so this profiler retains Node for meaningful measurements.

## Saturation harness

```
bun run nx bench:sat @joaofnds/flume-bench
```

`benchmark/saturation.ts` answers a different question than the matrix above: **how far
can Flume push each backend, and who is the bottleneck at the ceiling?** A single Bun
event loop tops out long before a multi-threaded server does, so this harness drives load
from **worker threads** (one producer or one consumer per thread), ramps the thread count
`1 → cores`, and at each step reports sustained throughput alongside **client CPU**
(`process.cpuUsage`, process-wide so it covers the workers) and **backend CPU**
(`docker stats` on the container). It sweeps two topologies per system:

- **independent** — each producer/consumer pair on its own topic/stream/group (spreads
  load across shards/cores).
- **shared** — all load on one topic + one competing group (single-stream contention).

The `bound by` column reads the knee: `backend cpu` (server near its core ceiling —
redis is one thread, nats many), `client cpu` (Bun near the host's cores), or
`unsaturated` (neither — the limit is serialization/contention, e.g. NATS's single
catch-all stream). `SAT_FAST=1` runs a 2-step ramp for a quick check. Backends are
**redis** (6381) and **nats** (4223); BullMQ is dropped here — it's a comparative-matrix
baseline, not a saturation target.

A full run of both harnesses, plus a one-off Dragonfly-vs-Redis comparison and the NATS
adapter optimization that preceded this, is written up in [`REPORT.md`](./REPORT.md) — the
saturation sweep is expensive (it pins every core), so all numbers are captured there.

## The load-bearing result

The **ops table**, not the raw msg/s: Flume over Redis Streams at **~1.0 commands/msg
and 0.00 Lua/msg** vs BullMQ's **~32–37 commands/msg and ~2 EVAL/EVALSHA per msg** — the
no-Lua / portability thesis as a hard number. Throughput (≈1.4–7×) and latency wins are
the supporting act. Numbers vary run-to-run on a shared laptop; the direction is stable.

New adapters (e.g. `@joaofnds/flume-nats`) join the comparison by adding a `BenchSystem`
implementation in `benchmark/bench-systems.ts`.

## Local replicated broker fixture

Run the disposable fixture on a machine with Docker Compose and the workspace dependencies.

```sh
bun run nx qualify:brokers @joaofnds/flume-bench --skip-nx-cache --output-style=static
```

The command runs as the local operator. It starts authenticated Redis 8.10.3 primary and replica processes with separate AOF volumes and three JetStream 2.15.3 servers with independent file stores. Credentials are generated per run. Only the NATS client ports are published, on random loopback ports.

The Redis exercise retains a pending entry, partitions the replica, records a primary-only write, kills the primary and promotes the replica. It checks the missing ID on the promoted primary and reads the same ID from the old primary after restart. The JetStream exercise checks a three-replica stream and durable consumer, kills the elected stream leader, and attempts a publish through a connected minority after a second server fails. After quorum returns, it reads the confirmed records, the durable acknowledgement position, and any stored copy of the unconfirmed publish.

Each run prints its project name, operation IDs, outcomes and elapsed times, then removes its containers, network and volumes. If the runner itself is killed before cleanup, use its printed project name from the package directory.

```sh
FLUME_LAB_PASSWORD=unused docker compose -p <printed-project-name> -f qualification/compose.yaml down --volumes
```

This exercise measures broker process failures with retained storage on one Docker host. Physical power loss, independent disks and cross-site availability require their own evidence. End-to-end Flume recovery times include application detection, reconnect and confirmed settlement.

## Resilience qualification measurements

Record the exact artifact hash, runtime, resolved client and broker versions, host
and storage configuration, broker topology, fixture seed, and effective options
for every observation. Run defaults and tuned options separately. Keep the same
offered load, payload mix, handler durations, entitlements and fault schedule when
comparing configurations.

For each reference workload and deployment profile, warm up for 15 seconds and
then measure three independent 60-second steady samples. Run bursts and recovery
as separate cases with their own clocks. Start steady runs with empty pending and
parking state. For prefilled fault cases, record the initial occupancy and
pending sets. Report each sample's counts and p50, p95 and p99. Report the min
and max across samples as the observed spread.

- Count offered sends, confirmed admissions, pre-send refusals, broker rejections,
  and unknown outcomes separately. Reconcile broker records and distinct
  `(event, effect scope)` pairs against independent ledgers, including parking and
  replay.
- Report confirmed settlement throughput as distinct entitled effects with both a
  committed effect and confirmed settlement per measured second. Report durable
  parking, redelivery and unresolved settlement separately. Assign each pair to
  the window of its first confirmed settlement observed by the oracle. For the
  JetStream ack comparison, use the same external settlement oracle on both sides
  and record client-facing acknowledgement latency independently.
- Measure queue-entry to publish outcome, confirmed admission to effect commit,
  and effect commit to settlement confirmation. Use monotonic elapsed time within
  one clock domain. Record the synchronization error bound for cross-host samples.
  Assign latency to the sample containing the operation's start endpoint. Follow
  that cohort through the declared observation deadline and count unfinished
  observations separately from completed latency samples.
- Record time from fault injection to detection, from dependency availability to
  the first confirmed settlement, and from that settlement to backlog recovery.
  Report uncovered confirmed IDs, peak live and queued credits, heap, sockets,
  broker storage and backlog. Keep the fault cut points and failed runs in the record.
  Recovery completes when the independent ledger reconciles every outstanding
  entitlement at the declared ingress cut point as settled or durably parked.
  Include unread records and record the offered-load policy during recovery.

The reference workloads and fault thresholds are qualification inputs. The matrix
and saturation commands above measure their own workloads and hardware.

## License

Apache-2.0. See [LICENSE](../../LICENSE).
