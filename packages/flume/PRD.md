# Flume's design

Flume carries events between services, and work inside one, over the Redis, Valkey or
NATS JetStream server they already run. It is a library that every service links, with
no process of its own. It puts surviving failures first and speed second, and it must
never lose an event quietly.

This document holds the decisions the code cannot show, with what ruled out the
alternatives. The [guide](README.md) says how to use Flume, and the adapters' guides say
what each server needs.

## Why it exists

BullMQ moves each job between states with Lua scripts. Redis runs a script on its only
command thread, so under load one service's jobs hold up every other client, and
managed Redis providers limit or charge for scripts. Flume sends plain commands. It uses
a transaction only where two writes must land together, and bounds what each one
touches.

Flume does not schedule work, keep order, or deliver exactly once. It also does not join
a database transaction. A service that must not lose an event writes it to its own table
and emits it from there.

## The layers

| Folder | Holds | May import |
| --- | --- | --- |
| `domain` | names, settings, the event and dead letter formats, the retry rule | nothing |
| `ports` | what an adapter, clock, codec or probe must do | `domain` |
| `mechanism` | the slots, reconnection and waiting that adapters share | `ports`, `domain` |
| `application` | `Flume` and everything it runs | all of them |

`src/layering.test.ts` enforces the table. The core has no dependencies and imports
nothing from Node. When to retry, park or remove an event is decided in the core, once
for all servers. How a server redelivers, counts and removes belongs to its adapter. The
contract kit in `packages/flume-tck` runs one list of cases against every adapter and
against the in-memory server, so the two cannot drift apart.

## Settings live on the server

The first instance to declare a topic or subscription records its settings on the
server, and every instance applies the recorded ones. Two versions of a service run at
once during a deploy, so settings read from each one's code would make them disagree on
when to park or remove. A changed declaration is reported as drift and applied only by
`declare({ reconcile: true })`.

The record is also what tells a deleted topic from a new one. Without it, a restart after
a deletion would create the topic again, empty, and nobody would hear of the loss.

## Delivery

An instance takes no more events than it has free slots, so nothing waits in memory
under a lease that no one extends. A slot frees when the handler finishes, before the
server confirms the acknowledgement, because waiting for that answer would cap a
subscription at one round trip per slot. At most twice as many deliveries as slots are
unconfirmed at a time.

A lease of 30 seconds is extended every third of it while the handler runs. The lease
therefore decides how soon a crashed instance's events move, and the handler deadline
how long work may take.

An instance paused past its lease finds that another took its event. It stops extending,
and never parks or hands the event back. It still acknowledges if its handler succeeds,
because the work is done.

## Retries and parking

The delay before a retry doubles from 1 second up to the lease, with jitter over its
upper half. The server counts deliveries, and that count decides when the attempts are
used up. Counting handler runs would take a stored write before each run, and still
could not tell a crash inside the handler from one before it. So a delivery lost with
its connection uses an attempt.

An event past its last attempt is parked without running. A handler that crashes the
process never reports a failure, and would otherwise crash every instance in turn.

Parking stores the event apart from the topic and only then acknowledges it. On Redis one
transaction does both. On NATS a crash between them can deliver the event again, and the
second parking is dropped as a duplicate.

## Broadcast

Each instance of a broadcast subscription has a position of its own, which starts at new
events and ends with the instance. Keeping it across restarts would need a stable name
for each instance and a way to stop two processes using one name, and neither server
offers that. A service that needs every event across restarts uses a subscription of its
own.

## Removing old events

The instances remove events by age themselves, and no server setting does it. A server
that removes an event keeps no trace of who had not read it, while Flume counts those and
reports them as a gap. Before each removal it stores what it is about to do, so a crash
in the middle becomes a gap of unknown size and never an unreported one.

The same reason rules out every limit that drops the oldest events. A full topic refuses
new ones, which keeps the problem in front of the service that causes it.

`Retention.untilAcknowledged` is the default because Redis holds every topic in memory,
where a week of traffic would not fit. Its age bounds what an abandoned subscription can
hold.

## Emitting

An `emit` that fails says whether the event was stored: no, never, or unknown. Unknown is
a separate error since a retry then may store the event twice.

While the connection is down an emit refuses at once, so an outage fills no memory. Up to
1,024 emits or 2 MiB wait for the server at a time. The bound is what lets the driver
notice a dead Redis connection, since its timeout counts every write as a sign of life.

Dropping repeated ids is off by default, since on Redis it makes every emit take about
three times as long, on a connection of its own.

## Reconnecting

The driver reconnects for as long as it takes. Each wait is random, up to a limit that
starts at 250 ms and doubles to 10 seconds. Nothing in Flume watches the connection a
second time, because two layers that both reconnect fight each other. An error that
reconnecting cannot fix, such as a revoked permission, ends the one subscription it hits.

## Time

Leases and deadlines use the instance's monotonic clock. Ages use the server's clock,
sampled when connecting and at every sweep, since the server stamps the events. Time,
timers, jitter and ids come from the `Clock` and `Random` ports, and the lint rules refuse
any other source.

## What gets reported

Anything that affects an event or a subscription is logged as an error. A trouble Flume
works around by itself is a warning, provided an error follows when it cannot. What only
one kind of server reports goes to that adapter's own probe, so the core's probe means the
same everywhere.

## Formats

An event is a binary frame, version 3, with big-endian numbers.

| Bytes | Field |
| --- | --- |
| 0 | version |
| 1 to 2 | header length |
| 3 to 10 | emit time, milliseconds as a 64-bit float |
| 11 to 12 | producer length |
| 13 to 14 | id length |
| 15 to 16 | payload length |
| 17 onward | producer, id, payload |

A payload is at most 60 KiB and a frame 64 KiB. Producer and id are printable ASCII.

Services upgrade at different times. A reader ignores a field it does not know. It parks an
event of a version it does not know, which a redrive delivers after the upgrade. So a new
version ships in two releases, the first to read it and the second to write it.

## Tried and ruled out

| Idea | What ruled it out |
| --- | --- |
| Newer Redis commands such as `XACKDEL` | Valkey and Redis 7.2 lack them, and two code paths double what can break |
| A consumer name for each Redis instance | deleting a dead one races its next read and loses events |
| Deleting an event at its acknowledgement on Redis | it makes the server's unread count wrong, which the gap count needs |
| Lowering the delivery count when handing back | two instances then both believe they hold the event |
| Watching a Redis stream inside a transaction | servers disagree on which reads break the watch |
| Interest retention for redriven events on NATS | the server drops one whose consumer is missing |
| Direct reads from NATS replicas | a replica that lags answers with an old record |
| A local database for pending redrives | each server can move an event safely by itself |
