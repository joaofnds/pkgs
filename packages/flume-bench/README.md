# @joaofnds/flume-bench

The private comparative harness runs Flume over Redis Streams and JetStream alongside BullMQ. Each run starts its own authenticated Redis and JetStream containers and discovers their random loopback ports. Flume-Redis and BullMQ use the same Redis instance for that run. The runner removes its volumes when it finishes.

```sh
bun run nx bench @joaofnds/flume-bench
```

The matrix varies payload size (64 B, 1 KiB and 16 KiB), batch size (1,000 or 10,000 messages) and concurrency (4, 8 or 16). Producers submit one window at a time. Each Flume publication has its own broker reply. BullMQ submits the same number of jobs per window with `addBulk`. The consumer uses the same concurrency as the producer, within JetStream's default 16 confirmed-ack credits. The dedicated Redis broadcast sweep uses concurrency 16.

The three systems submit the same padded JSON string at each specified byte size. Each original submission carries its batch and sequence identity. The throughput clock starts before batch preparation and stops when every publication has returned and every original has a confirmed Redis XACK, JetStream acknowledgement or BullMQ completed-job event. Latency percentiles measure submission to the first matching handler receipt. Redis command and Lua counts come from `CONFIG RESETSTAT` and `INFO commandstats`. Connection setup, Redis stream trimming and JetStream purging run outside both measurements. A publish or settlement failure fails the batch. Set `BENCH_FAST=1` for a smoke run with one 1 KiB, 1,000-message competing variant at concurrency 16.

`bun run nx bench:profile @joaofnds/flume-bench` runs the Redis event-loop and CPU profiler under Node using 10,000 messages, 1 KiB payloads and concurrency 16. Its whole-run CPU and wall time include the trim between batches.

## Saturation harness

```sh
bun run nx bench:sat @joaofnds/flume-bench
```

The harness ramps paired producer and consumer threads and measures confirmed settlements per second, process-wide client CPU and backend CPU from Docker. Each producer keeps up to 16 publications in flight, and each consumer reads or processes up to four deliveries concurrently. This leaves room in the separate settlement window for socket writes that outlive a broker reply. The orchestrator requests a timestamped confirmed count from each consumer after warmup and at the end of the measurement. It sums the per-consumer rates over those intervals. A missing worker snapshot fails the measurement. Periodic counters drive the backlog pause. A worker failure ends the run. Set `SAT_FAST=1` for the two-step ramp.

The independent topology gives each pair a separate topic and subscription. The shared topology puts all pairs on one topic and competing subscription. The CPU label compares Redis to one core and compares the client and NATS to the host core count.

## Historical comparison

The original sweep used concurrency 50, 200 or 500, unbounded Flume publish bursts and locally queued JetStream acknowledgements. Its Redis command counts, backend comparisons and saturation curves describe that workload. Use the current matrix for comparisons with confirmed settlement. [Historical hardware, commands and measurements](./REPORT.md)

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

The Redis clock runs from the primary kill request through acknowledgement of the surviving pending entry on the promoted replica (`promotedProgressMs`). JetStream reports two clocks. `electedWriteMs` ends at the first confirmed write after leader loss. `restoredConsumerMs` runs from restarting the two servers until the durable consumer has a leader and two current followers. The fixture checks the durable's saved position before it acknowledges another message. The `recoveredUnknown` array lists any records found for the publish that received no confirmation from the minority.

### Replaying a recovery decision

The Flume core suite also runs 32 deterministic schedules against the production replacement controller. It controls time, dial completion, cancellation and physical retirement. The test tracks occupied resources independently and prints the event history on failure. Replay an individual schedule from the repository root.

```sh
FLUME_RECOVERY_SEED=29991 bun run nx test @joaofnds/flume --skip-nx-cache -- managed-replacement-schedule.test.ts
```

The seed reproduces the controller's decisions within the simulated clock. The Docker fixture exercises actual persistence and elections, whose elapsed times vary across runs.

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
