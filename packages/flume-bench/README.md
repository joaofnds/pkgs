# @joaofnds/flume-bench

The private comparative harness runs Flume over Redis Streams and JetStream alongside BullMQ. Each run starts its own authenticated Redis and JetStream containers and discovers their random loopback ports. Flume-Redis and BullMQ use the same Redis instance for that run. The runner removes its volumes when it finishes.

```sh
bun run nx bench @joaofnds/flume-bench
```

Before a sample, the fixture creates a fresh generation and provisions the
declared live route, the parking routes and each consumer's enrollment.
Redis runtimes verify the registration against the broker. JetStream runtimes
use the native stream and consumer receipts. The data clients have separate
credentials from the administrator used for setup, pruning and cleanup. BullMQ
uses its own Redis account restricted to its queue.
The single-node JetStream fixture uses file storage and a 30-second
acknowledgement wait. Each partition reserves 1 MiB for parking. Each matrix
live stream reserves one batch plus 1,000 retained records, allowing 512 bytes
of overhead per payload. The fixture reports observed live storage and its reservation.

The matrix varies payload size (64 B, 1 KiB and 16 KiB), batch size (1,000 or 10,000 messages) and concurrency (4, 8 or 16). Producers submit one window at a time. Each Flume publication has its own broker reply. BullMQ submits the same number of jobs per window with `addBulk`. The consumer uses the same concurrency as the producer, within JetStream's default 16 confirmed-ack credits. The dedicated Redis broadcast sweep uses concurrency 16.

The three systems submit the same padded JSON string at each specified byte size. Each original submission carries its batch and sequence identity. The throughput clock starts before batch preparation and stops when every publication has returned and every original has a confirmed Redis XACK, JetStream acknowledgement or BullMQ completed-job event. Latency percentiles measure submission to the first matching handler receipt. Redis command and Lua counts come from `CONFIG RESETSTAT` and `INFO commandstats`. Connection setup, Redis stream trimming and JetStream purging run outside both measurements. A publish or settlement failure fails the batch. Set `BENCH_FAST=1` for a smoke run with one 1 KiB, 1,000-message competing variant at concurrency 16.

`bun run nx bench:profile @joaofnds/flume-bench` runs the Redis event-loop and CPU profiler under Node using 10,000 messages, 1 KiB payloads and concurrency 16. Its whole-run CPU and wall time include the trim between batches.

## Saturation harness

```sh
bun run nx bench:sat @joaofnds/flume-bench
```

The harness ramps paired producer and consumer threads and measures confirmed settlements per second, process-wide client CPU and backend CPU from Docker. Each producer keeps up to 16 publications in flight, and each consumer reads or processes up to four deliveries concurrently. This leaves room in the separate settlement window for socket writes that outlive a broker reply. The orchestrator requests a timestamped confirmed count from each consumer after warmup and at the end of the measurement. It sums the per-consumer rates over those intervals. A missing worker snapshot fails the measurement. Periodic counters drive the backlog pause. A worker failure ends the run. Set `SAT_FAST=1` for the two-step ramp.

The orchestrator enrolls every member before starting its workers and sends
them the same declaration and receipts. Each 64-byte publication carries its
producer and sequence. A shared confirmation bitmap counts the first
acknowledgement of each submitted identity across consumers. The `unique/s`
and `acks/s` columns report distinct confirmed originals and all confirmed
delivery callbacks respectively. A step fails if a producer exceeds 4,194,304
submissions or a consumer observes an unknown identity. The single-node saturation fixture reserves 64 MiB of live storage in the fast ramp and 512 MiB in the full ramp, divided across its live partitions.

The independent topology gives each pair a separate topic and subscription. The shared topology puts all pairs on one topic and competing subscription. The CPU label compares Redis to one core and compares the client and NATS to the host core count.

## Historical comparison

The original sweep used concurrency 50, 200 or 500, unbounded Flume publish bursts and locally queued JetStream acknowledgements. Its Redis command counts, backend comparisons and saturation curves describe that workload. Use the current matrix for comparisons with confirmed settlement. [Historical hardware, commands and measurements](./REPORT.md)

## Local replicated broker fixture

Run the disposable fixture on a machine with Docker Compose and the workspace dependencies.

```sh
bun run nx qualify:brokers @joaofnds/flume-bench --skip-nx-cache --output-style=static
```

The command runs as the local operator. It starts authenticated Redis 8.10.3 primary and replica processes with separate AOF volumes and three JetStream 2.15.3 servers with independent file stores. Credentials are generated per run. Only the NATS client ports are published, on random loopback ports.

To exercise Flume's deployment journal against the same replicated brokers, run the topology qualification from the repository root. It publishes one record before enrollment and another while the subscriber is offline, reopens the journal, checks the exact delivery position, and verifies that a replacement can resume with the original journal and that a fresh authority is refused. With an independent SQLite job receipt withheld, both operators retain the acknowledged job. They reclaim the covered prefix when the receipt becomes available and preserve the unread successor. The JetStream exercise then registers a separate three-replica generation whose live stream holds 65 KiB and publishes 4 KiB events through the adapter until one is refused. The refused publish carries the `rejected` outcome and stores nothing. The stream keeps refusing after every stored event settles, because settlement frees no space, and the same event is accepted once the retention operator purges the prefix the host confirmed. This run also exposes Redis on a random loopback port.

```sh
bun run nx qualify:topology @joaofnds/flume-bench --skip-nx-cache --output-style=static
```

The Redis exercise retains a pending entry, partitions the replica, records a primary-only write, kills the primary and promotes the replica. It checks the missing ID on the promoted primary and reads the same ID from the old primary after restart. The JetStream exercise checks a three-replica stream and durable consumer, kills the elected stream leader, and attempts a publish through a connected minority after a second server fails. After quorum returns, it reads the confirmed records, the durable acknowledgement position, and any stored copy of the unconfirmed publish.

Each run prints its Compose project and, when it creates one, its temporary host
directory. Normal completion removes its containers, volumes, network and host
files. If the runner is killed, use the printed project name on the same Docker
host, from `packages/flume-bench`. Select the Compose file for that project.

| Printed project | Compose file for cleanup |
| --- | --- |
| Disposable Compose project, topology qualification, or JetStream generation qualification | `qualification/compose.yaml` |
| Disposable benchmark project for delivery churn | `compose.yaml` |
| Disposable Redis generation project or Redis retention project | `qualification/redis-generation-compose.yaml` |

```sh
FLUME_LAB_PASSWORD=unused docker compose -p "$project" -f "$compose_file" down --volumes
```

The topology run can print two project names. Clean each one that started.
After the containers are down, inspect and remove the exact host directory
printed by the interrupted run. It can contain the generated credentials and
SQLite journals.

This exercise measures broker process failures with retained storage on one Docker host. Physical power loss, independent disks and cross-site availability require their own evidence. End-to-end Flume recovery times include application detection, reconnect and confirmed settlement.

The Redis clock runs from the primary kill request through acknowledgement of the surviving pending entry on the promoted replica (`promotedProgressMs`). JetStream reports two clocks. `electedWriteMs` ends at the first confirmed write after leader loss. `restoredConsumerMs` runs from restarting the two servers until the durable consumer has a leader and two current followers. The fixture checks the durable's saved position before it acknowledges another message. The `recoveredUnknown` array lists any records found for the publish that received no confirmation from the minority.

The local qualification targets are 60 seconds from return of an intact
dependency to confirmed application progress, and five minutes from an operator
failover request to confirmed settlement. The catch-up workloads retain
15 minutes of steady job input or five minutes of service events. Parking and
redrive have a candidate 24-hour window. These are targets for the workload
runs. A short generation cutover exercises only the events it actually drove.

### Held handler across worker replacement

```sh
bun run nx qualify:delivery-churn @joaofnds/flume-bench --skip-nx-cache --output-style=static
```

This local Node exercise gives two subscriptions one slot each. It suspends a
handler, replaces its broker and application six times, and publishes to both
subscriptions on every cycle. A second handler entry before release fails the
run. Each sibling sentinel must finish processing and confirm settlement. The
runner also checks that worker-owned lifetime subscriptions detach and that
admission counts return to baseline. Its post-GC heap samples describe the
observed process. Each backend runs as a single broker for this application
lifecycle test. The replicated broker targets below exercise failover.

### Redis generation cutover

```sh
bun run nx qualify:redis-generation @joaofnds/flume-bench --skip-nx-cache --output-style=static
```

This fixture runs Redis 8.10.3 on a local primary and replica. Each process
retains its append-only files and its own ACL file across restarts. The operator
registers two physical Flume generations. Each simulated application replica owns
one execution slot. Holding its handler leaves the next stream entry unread.
A separate SQLite database records the host workload and its committed effects.

Redis stores the deployment authority, pending operation and active generation
under a key controlled by the infrastructure principal. Updating it requires a
successful Redis transaction and a confirmed append-only flush at both nodes.
The operator checks the recorded stream and group registrations, volume IDs and
both copies of the activation record. The workload credentials cannot update
that record. The exercise tests a fresh journal and two earlier state snapshots
restored at the original journal path.

The operator process exits after retiring the primary. A later restart of both
brokers preserves the offline fence. The second operator exit occurs after the
primary grants the successor its runtime credential. The successor publishes
and reads an entry before recovery closes both generations on both endpoints.
The test checks that a queued acknowledgement on that connection fails, the
accepted entry remains pending, and the successor stays closed until a host
receipt covers it. It also checks an expired receipt, an unread predecessor
entry, and an old credential that survives only in a saved ACL file.

After the next broker restart, a managed Flume worker reclaims the pending
successor delivery at attempt two. The handler reuses the existing host effect
and the worker confirms settlement. The fixture then retires one idle old
consumer while two read attempts race its empty-pending check. The sole group
keeps the other consumer’s pending original and an unread original.

This exercise assumes the named primary and replica exhaust the accepting
endpoints, a trusted infrastructure administrator, and retained broker and host
storage. The independently stored Redis activation record must survive a journal
rollback. Restoring every copy of that record and the host journal together
requires an external source of truth. The runner prints its private project
name and removes the containers, network, volumes and temporary databases.

### JetStream generation cutover

```sh
bun run nx qualify:nats-generation @joaofnds/flume-bench --skip-nx-cache --output-style=static
```

This exercise runs three JetStream processes on one Docker host. Each has its
own retained store and restart configuration. The local operator rotates the
workload and administrator credentials on all three servers. A TCP proxy holds
an old publish, acknowledgement and purge across the transition. The successor
reuses a stream sequence so an acknowledgement reaching the wrong generation
would settle a real pending job.

The host keeps its outbox and effect receipts in SQLite. The operator has a
separate journal and an independent record of the active generation. The run
withholds an effect receipt and restores it from backup before finishing the
cutover. The elapsed time includes fencing, evidence recovery, redelivery and
final settlement for this workload. It is a different clock from the time to
the first confirmed write after leader loss.

### Replaying a recovery decision

The Flume core suite runs 32 deterministic schedules and a saved regression seed against the production replacement controller. It controls time, dial completion, cancellation and physical retirement. The test tracks occupied resources independently and prints the event history on failure. Replay an individual schedule from the repository root.

```sh
FLUME_RECOVERY_SEED=29991 bun run nx test @joaofnds/flume --skip-nx-cache -- managed-replacement-schedule.test.ts
```

For delivery admission, separate seeded schedules vary attach, cancellation and
actual host completion across four workers using one slot. The oracle records
live handler calls and checks settlement authority against the independently
scheduled stop and deadline. Replay one case with:

```sh
FLUME_DELIVERY_SEED=1 bun run nx test @joaofnds/flume --skip-nx-cache -- delivery-schedule.test.ts
```

The recovery seed reproduces the controller's decisions within the simulated clock. The Docker fixture exercises actual persistence and elections, whose elapsed times vary across runs.

Two fixed-order tests also deliver an old generation commit immediately before
or after the recovering controller claims authority. A separate Redis pressure
exercise crosses the capacity threshold on each eligible node and verifies that
live writes resume only after confirmed reclamation.

```sh
bun run nx test @joaofnds/flume --skip-nx-cache -- generation-cutover.test.ts
bun run nx qualify:pressure @joaofnds/flume-redis --skip-nx-cache --output-style=static
```

### Redis controller death during pressure recovery

```sh
bun run nx qualify:redis-pressure-incident @joaofnds/flume-bench --skip-nx-cache --output-style=static
```

Each Redis process starts with a 64 MiB memory ceiling and `noeviction`. The fixture kills a separate controller process immediately after Redis confirms the primary's ACL save during a resume. It restarts the replica on its original volume. A fresh journal reader rejects a wrong generation and an incomplete fleet, then retires the uncertain action after independently verifying the original primary, the old replica and its replacement. A transaction queued on the old administrator’s connection loses permission to execute. The standard cutover transfers the incident reservation and checks the original job’s archived bytes, outbox entry, effect and settlement receipt before admitting the successor.

The infrastructure witness enumerates Compose containers and queries Redis inside them independently of the pressure controller’s network destinations. Both endpoints refuse the successor application password until the pressure operator verifies the fleet. A successor worker then commits and acknowledges a unique job. After refusing a delayed predecessor request, the fixture compares both nodes with the host ledger and checks the archived evidence references.

The run prints its unique Compose project and temporary directory. It removes the containers, network, volumes, private credentials and journals on exit. If the qualification parent is killed, run the following from `packages/flume-bench`, using only the project printed by that run. After verifying that the project has been removed, delete its printed temporary directory.

```sh
FLUME_LAB_PASSWORD=unused docker compose -p "$project" -f qualification/redis-generation-compose.yaml down --volumes
```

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

Validate the load generator separately for each phase. At most eight offers may fall within
any rolling interval of one scheduled offer (10 ms at 100/s). Maximum lateness is eight
such intervals and maximum earliness is one. Eight represents one eighth of the reference
producer's 64-call window. Report the planned and actual counts, omitted and out-of-window
offers, the number at least one interval late, peak lag and the largest rolling count. A
timing violation invalidates the offered workload for that phase. A broker memory pressure
cutoff is reported separately. The process TCP count includes the producer, the independent
broker oracle and the four workers.

- Count offered sends, confirmed admissions, pre-send refusals, broker rejections,
  and unknown outcomes separately. Reconcile broker records and distinct
  `(event, effect scope)` pairs against independent ledgers, including parking and
  replay.
- Report confirmed settlement throughput as distinct entitled effects with both a
  committed effect and confirmed settlement per measured second. Report durable
  parking, redelivery and unresolved settlement separately. Assign each pair to
  the window containing the later of the host commit and native settlement proof. For the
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

`bun run nx run @joaofnds/flume-bench:qualify:costs --skip-nx-cache` weighs the
per-message costs the library could avoid against the broker round trips they
accompany, on the storage of the workload cells: Redis at a fixed 1 ms fsync and
each JetStream store on tmpfs. It records each node's storage and stops unless
every store has that profile. It prints the awaited Redis `XADD` and JetStream
publish at 1, 4 and 60 KiB, a JetStream pull of one waiting message, one reclaim
page's four `XPENDING` lookups beside a single range query, the core's emit and
fresh delivery through `FakeBroker`, the Redis publish copy, and the emit frame
sized for the largest payload beside one sized for the payload. Each takes three
samples after a warm-up. The samples count operations rather than run for 60
seconds, since they time single operations rather than a workload.

`FLUME_WORKLOAD_KIND=jobs bun run nx run @joaofnds/flume-bench:qualify:ack-cost --skip-nx-cache`
(or `events`) compares a fire-and-forget JetStream ack with one the server
confirms, at a reference workload's rate, fleet, payloads and handler times on
the three-server JetStream profile with each store on tmpfs, as in the workload
cells. It drives the JetStream client directly rather than the adapter, so only
the ack differs between windows. After a 15-second warm-up, six 60-second
windows alternate the two acks in the order fire-and-forget, confirmed,
confirmed, fire-and-forget, fire-and-forget, confirmed, so a drift in the host
does not favor one kind. Each window reports how far the subscriptions' ack
floors advanced per second, the time each ack call took, publish latency,
offer-to-settlement latency, redelivered settlements, and leader changes of the
stream and its consumers. A fire-and-forget settlement ends when the ack is
sent and a confirmed one when the server confirms it, so offer-to-settlement
latency shows how long each kind holds a handler's slot, and the ack-floor rate
shows what the server applied. The run ends once every offer has settled on
every subscription.

## Local release qualification

From the repository root, install the workspace with `bun install --frozen-lockfile`. The targets below provision disposable, authenticated brokers through a local Docker daemon with Compose. Redis uses a primary and an asynchronous replica with AOF on both and `appendfsync always`. In the Redis workload cells each node keeps its AOF in memory, and a preloaded library adds a fixed 1 ms to every fsync. The capacity gate therefore measures Redis at a fixed 1 ms fsync cost, independent of the host's disk. Storage whose fsync takes longer than 1 ms is outside the qualified profile. Each cell's start record reports the delay, the loaded library and the data filesystem for both nodes, and the release validator refuses a cell without that profile. The fault suites keep the AOF on Docker volumes. JetStream uses three server processes. In the JetStream workload cells each server keeps its store on tmpfs with no added fsync cost, so the capacity gate measures no JetStream storage speed. Each cell's start record reports every server's data filesystem, fsync delay and loaded library, and the release validator refuses a cell unless every store is on tmpfs with no delay and no library. The fault suites give each server its own Docker volume. Each subscription's service database is one SQLite file in WAL mode that its replicas write without fsync, so a committed receipt survives a killed worker but not a host crash, and the capacity gate measures no host disk speed. The servers share a host, its storage hardware and its power supply. A successful run describes process, network and volume failures under those conditions.

```sh
export FLUME_WORKLOAD_PROFILE=replicated
bun run nx run @joaofnds/flume-bench:qualify:packed-quickstart --skip-nx-cache
FLUME_WORKLOAD_CASE=full bun run nx run @joaofnds/flume-bench:qualify:workloads --skip-nx-cache
bun run nx run @joaofnds/flume-bench:qualify:packed-faults --skip-nx-cache
```

The quickstart installs packed libraries in a fresh consumer directory. It runs a competing job and two independent event subscribers, checks permanent failure parking and uses a separate broker client to verify an accepted write after its reply is lost. Both tuning examples override one admission setting and check the inherited timeout. The Redis example registers a 42-second reclaim threshold with the operator and worker. The JetStream example supplies a custom retry delay. Each recovers a transient handler failure on its second delivery. For a local quickstart on both supported Node executables, set `FLUME_QUALIFICATION_NODES` to their absolute paths separated by the platform path delimiter. The workload uses the Node executable on `PATH`. Its JSON output records the runtime, peers, archive hashes, broker settings and worker count. In a burst cell, whose lag limit is the tightest, the worker processes start at a nice value 10 above the runner's own, so a busy host schedules the paced offer loop ahead of them. Other cells and the failover exercises run their workers at the runner's priority. The runner refuses a worker it observes at any other priority, the start record reports the difference, and the release validator refuses a cell whose record lacks the value its scenario requires.

The local qualification gate requires every reference offer to be confirmed and reconciled with every entitled effect. Burst samples report how much work crossed the settlement observation boundary before ingress stopped. For each 60-second steady window the runner compares observed settlement with the offered rate. The gate allows a boundary allowance of one 64-message producer window per subscription plus the fleet's 16 active handler slots. This local acceptance rule allows in-flight work and observation delay while rejecting a worker that falls progressively behind. The allowance is 80 effects out of 6,000 for jobs and 144 out of 24,000 for events. Each backlog exercise must retain the full cohort and resume confirmed settlement within 60 seconds for every subscription.

Each sample reports client acknowledgement attempts by subscription and native position. If a reply is lost, the client records an unconfirmed attempt. The runner continues until the independent broker observation covers that position and the service database contains the effect receipt. An eventual positive reply is counted separately and is the only source of a client acknowledgement latency. A drain timeout reports outstanding positions and observed receipts.

For the complete local verdict, set `FLUME_QUALIFICATION_NODES` to the two installed Node executables in the order listed in [the release matrix](../../scripts/flume-release-evidence.ts). On a quiet machine with a local Docker daemon, run the following from the repository root. The runner builds and packs once, validates the same archives across both Node runtimes, prints each measurement and exits unsuccessfully if a gate fails. It removes the private install cache and generated archives on exit. This path uses workspace versions and needs no release credentials.

With those Node versions installed via mise on macOS or Linux:

```sh
export FLUME_QUALIFICATION_NODES="$(mise where node@24.22.3)/bin/node:$(mise where node@26.13.1)/bin/node"
bun scripts/flume-release.ts local
```

To rerun particular gates, name each one after `local` as the matrix spells it, for example `bun scripts/flume-release.ts local "26.13.1 steady redis jobs"`. The runner refuses a name outside the matrix. Its record lists each gate it ran under `passed` or `failed`, beside the archive digests that show whether separate runs exercised the same bytes.

To run gates on the CI runner without releasing, dispatch the `commit` workflow with its `gates` input set to the gate names separated by commas, for example `gh workflow run commit.yaml --ref main -f gates="26.13.1 burst nats events,24.22.3 burst nats events"`. After the usual check, build, typecheck and test steps, that run qualifies only the named gates and skips the version bump, the release push and the publish. Gates run in matrix order whatever order the input lists them in, so naming the cells that precede a gate reproduces more of a release run's conditions. Both this step and the release's qualification step print the runner's `vmstat` figures for each second they ran.

For faster feedback, select `FLUME_WORKLOAD_CASE=smoke`, `steady`, `burst` or `backlog`, with `FLUME_WORKLOAD_BACKEND=redis` or `nats` and `FLUME_WORKLOAD_KIND=jobs` or `events`. Full qualification includes a 15-minute worker outage for jobs and a five-minute outage for events on each backend. Each cell uses fresh broker data. Inspect the per-window counts, rejected or unknown offers, time to first settlement and time to drain alongside the effect ledger. Each external observer certifies a contiguous prefix. Redis uses the group delivery position and earliest pending entry. JetStream uses the durable’s acknowledgement floor. One early unsettled position can delay evidence for later work on either broker. The independently timed host receipts and positive acknowledgement replies help distinguish that delay from slow processing.

`FLUME_WORKLOAD_CASE=reclaim` measures recovery of a dead consumer's pending set, and full qualification does not run it. It runs on Redis only and refuses `FLUME_WORKLOAD_BACKEND=nats`. The runner offers six seconds of the workload with no workers, has a consumer outside the fleet read every record and stop, waits until each entry has been idle for the effective `minIdleTime`, and then starts the fleet. Its recovery record carries that pending set and the workers' effective read and reclaim options, and the cell fails unless each pending entry settles once, through reclaim.

Replay a relay interleaving by its seed. The test runs the production state machine against a virtual clock, seeded randomness and scheduled transport results. [Deterministic Simulation Testing](https://martinfowler.com/articles/deterministic-simulation-testing.html)

```sh
FLUME_RELAY_SEED=1 bun run nx test @joaofnds/flume --skip-nx-cache -- src/operator/replay-schedule.test.ts
```

Set `FLUME_RELAY_SEED=sweep` to explore seeds 0 through 255 in one extended run. A failing run prints the seed and the sequence of submissions, replies and physical retirements. The test checks those against an independent record of allowed reservation times, unresolved sends and observed outcomes. The local broker qualification separately exercises real persistence, native acknowledgements, process loss and loss of quorum.

## README examples

`bun run nx test @joaofnds/flume-bench` compiles every code block tagged `ts`, `typescript`, `js` or `javascript` in the flume, flume-redis, flume-nats and throughput READMEs against the built packages and reports each error at its README line. It runs none of them, so a block's runtime behavior, such as a grant or a runbook call, is checked only where a qualification suite does the same thing. A block that uses names its surrounding prose supplies takes an HTML comment directly above its fence, which the rendered README hides. `<!-- snippet module NAME -->` lets later blocks import the block as `./NAME`. A comment that opens with `<!-- snippet` and closes on its own `-->` line holds code in the block's language that the check places before the block. A `{{snippet}}` line inside it marks where the block goes instead, for a fragment such as one topic's `subscriptions` field. JavaScript blocks compile without the implicit `any` check, since plain JavaScript parameters carry no annotations.

## License

Apache-2.0. See [LICENSE](../../LICENSE).
