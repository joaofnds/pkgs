# @joaofnds/flume-bench

Two private runs against brokers of their own in Docker. One measures what
flume's avoidable costs come to, the other checks what a broker keeps when one
of its servers dies. Neither is published or part of the test suite.

Each run starts a Compose project with a random name and password, publishes its
ports on the loopback interface only, prints the project's name, and removes the
containers, volumes and network when it ends or is interrupted. After a killed
run, remove what it left from this directory with the printed name:

```sh
FLUME_LAB_PASSWORD=unused docker compose -p "$project" -f "$compose_file" down --volumes
```

## Costs

```sh
bun run nx qualify:costs @joaofnds/flume-bench --skip-nx-cache
```

It prints one JSON line. Each figure has three samples and the range of their
50th, 95th and 99th percentiles.

- `cpu`, in nanoseconds: building the frame of one emit, and the copy a Redis
  publish makes of it, at 1, 4 and 60 KiB.
- `timed.core`, in microseconds: one event from emit to acknowledgement over a
  broker held in memory, so what is left is flume's own time.
- `timed.redis` and `timed.nats`, in microseconds: one append or publish at each
  size. Redis also reads a page of the deliveries a consumer holds, and NATS fetches
  one message that waits.

The brokers are replicated. Both Redis nodes run on tmpfs behind a shim that
makes every fsync take 1 ms, so a disk's variance stays out of the figures, and
the run stops if any node stores its data another way. `identity` records the
machine, the versions and a hash of the built packages and of the harness. To
measure a change to the packages, compare two lines that differ in the packages'
hash alone. The Compose files are
`qualification/workload-compose.yaml` and
`qualification/workload-storage-compose.yaml`.

## Broker failover

```sh
bun run nx qualify:brokers @joaofnds/flume-bench --skip-nx-cache
```

It drives the brokers directly, without flume, to show what each one keeps.
The Compose file is `qualification/compose.yaml`.

On a Redis primary and its replica it leaves an entry pending, disconnects the
replica, appends one more entry to the primary alone, kills the primary and
promotes the replica. The replica must hold the first entry and its pending
delivery and lack the second, which the old primary still has when it restarts.
`promotedProgressMs` runs from the kill to the acknowledgement of the pending
entry on the promoted replica.

On three JetStream servers it settles one message, kills the stream's leader,
publishes a second, then kills another server and publishes through the one left.
That publish must fail. Once the servers are back, both confirmed messages and
the consumer's position must be there. `electedWriteMs` runs from the kill to the
second publish, and `restoredConsumerMs` from the restart until the consumer has
a leader and two current followers. `recoveredUnknown` lists what the stream
stored of the publish nobody confirmed, since a publish that failed may still
have landed.

These are process failures on one Docker host with storage retained. They say
nothing about losing power, a disk or a site.
