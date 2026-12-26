# Flume's design

Flume carries events between services, and work inside one, over the Redis, Valkey or
NATS JetStream server they already run. It is a library that every service links, with
no process of its own. Surviving failures comes first and speed second, and it must
never lose an event quietly.

This document holds the decisions the code cannot show. The [guide](README.md) says how
to use Flume, and the adapters' guides say what each server needs.

## Plain commands, because a script stops everyone else

BullMQ moves each job between states with Lua scripts. Redis runs a script on its only
command thread, so under load one service's jobs hold up every other client, and
managed Redis providers limit or charge for scripts. Flume uses a transaction only where
two writes must land together, and bounds what each one touches.

Flume does not schedule work, keep order, deliver exactly once, or join a database
transaction.

## The core decides, an adapter only carries

When to retry, park or remove an event is decided once, for all servers. How a server
redelivers, counts and removes belongs to its adapter. The contract kit in
`packages/flume-tck` runs one list of cases against every adapter and against the
in-memory server, so they cannot drift apart. `src/layering.test.ts` lists what each
folder of the core may import. The core has no dependencies and imports nothing from
Node.

A service and an adapter import different names. `@joaofnds/flume` holds what a service
passes in, gets back or can meet as an error, so its editor offers nothing else.
`@joaofnds/flume/adapter` holds what an adapter is built from, and changes in any
release, since the adapters pin the core's exact version. Each has a `testing` entry
beside it.

What a service passes in or gets back carries a comment where its name and type leave
something out, such as a default or what to do next, because the editor shows it where the
code is written. A comment that only repeats the name is left out.

## A payload has a type only after a check ran

Another service, or another version of this one, wrote the payload, so a type nobody
checked would be a guess. A handler gets one only through its topic's `parse`, and a plain
name gives it `unknown`.

A payload that `parse` refuses is refused again on every attempt, so its event is parked at
once. It is parked as a `permanent-failure`, since a cause of its own would be a format
change and take two releases.

`parse` runs before the handler, outside its deadline, so a refusal never counts as a
handler run. It must therefore answer at once, and one that returns a promise is refused.

`emit` leaves the check to the compiler. `parse` reads what the codec decoded, which can
differ from what was sent, as a `Date` that arrives as a string does.

## Settings live on the server, because two versions run at once

The first instance to declare a topic or subscription records its settings, and every
instance applies the recorded ones. During a deploy, settings read from each version's
code would make them disagree on when to park or remove. How many handlers an instance
runs, and for how long, is its own and not recorded.

The record is also what tells a deleted topic from a new one. Without it, a restart after
a deletion would create the topic again, empty, and nobody would hear of the loss.

## An instance takes only what it can run

It takes no more events than it has free slots, so nothing waits in memory under a lease
that no one extends. A slot frees when the handler finishes, before the server confirms
the acknowledgement, because waiting for that answer would cap a subscription at one round
trip per slot. At most twice as many deliveries as slots are unconfirmed at a time.

A lease is extended every third of it while the handler runs. The lease therefore decides
how soon a crashed instance's events move, and the handler deadline how long work may
take.

An instance paused past its lease checks whether another took its event. If so, it stops
extending, and never parks or hands the event back. An event taken right after that check
can run twice. The instance still acknowledges if its handler succeeds, because the work
is done.

## The server counts attempts

Counting handler runs would take a stored write before each run, and still could not tell
a crash inside the handler from one before it. So a delivery lost with its connection uses
an attempt. An event past its last attempt is parked without running, since a handler that
crashes the process would otherwise crash every instance in turn.

Parking stores the event apart from the topic and only then acknowledges it. On Redis one
transaction does both. On NATS a crash between them can deliver the event again, and the
second parking is dropped as a duplicate.

A broadcast delivery belongs to one instance, so that instance counts its attempts and
retries it in place.

## A broadcast position ends with its instance

Keeping it across restarts would need a stable name for each instance and a way to stop
two processes sharing one, which neither server offers.

## The instances remove old events, because a server would not say what it removed

A server that removes an event keeps no trace of who had not read it, while Flume
reports those as a gap. Before each removal it stores what it is about to do, so
a crash midway becomes a gap of unknown size, never an unreported one.

That also rules out every limit that drops the oldest events. A full topic refuses
new ones, which keeps the problem in front of the service that causes it.

`Retention.untilAcknowledged` is the default because Redis holds every topic in memory,
where a week of traffic would not fit. Its age bounds what an abandoned subscription can
hold.

## An emit waits no longer than its deadline, or its outage buffer

While the connection is down an emit refuses at once, so an outage fills no memory unless
the service asked for that. While it is up, at most 1,024 emits or 2 MiB are on their way,
and later ones wait for room until their deadline. Their number has no limit of its own,
because one would refuse events that still had time to go out. An emit whose outcome nobody
knows gets an error of its own, since a retry may then store the event twice.

Dropping repeated ids is off by default, since on Redis it makes every emit take about
three times as long, on a connection of its own.

## Waiting out an outage is a choice, and the promise stays the same

The outage buffer is off by default. It turns an emit that fails at once into one that waits,
and only the service knows whether its caller can. The emit stays pending while the event is
in memory, because a resolved one is stored. Time, number and bytes bound the buffer. A full
one refuses the new emit, since dropping the oldest would fail the callers that already
waited longest.

Each topic is sent again apart from the others, so one the server does not answer for holds up
no other. A round starts with one event and doubles while the server stores or refuses each of
them for good, because a server that just came back should not get the whole buffer at once.

A full topic, a server out of memory and a wrong eviction policy are not waited out. The
server works, and someone has to act before it takes the event.

An event stays in the buffer after an attempt that may have stored it. Giving it up would lose
events in every outage that starts while emits are on their way, and a duplicate is something
handlers already expect.

A stop waits for the emits already on their way and for what is held. It does not wait for
the first attempt of each later emit, because steady traffic would keep it from ending.

## One layer reconnects

Two layers that both reconnect fight each other. On NATS the driver does it. On Redis the
adapter does, because the driver counts every write as a sign of life and misses a
dead connection. The first dial is immediate and each later wait random, up to a limit
that starts at 250 ms and doubles to 10 seconds. An error that reconnecting cannot
fix, such as a revoked permission, ends the one subscription it hits.

## Ages use the server's clock

The server stamps the events, so their age is judged by its clock, sampled at every sweep.
Deadlines use the instance's monotonic clock. A lease is judged by the server's clock,
and on NATS by the instance's as well, since that server does not say when one is lost.

## A format change takes two releases

Services upgrade at different times. A reader ignores a field it does not know and parks an
event of an unknown version, which a redrive delivers after the upgrade. So a new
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
| A file for the events an outage holds back | a container loses its disk with the process, and the service's own database can already hold them |
| A local database for pending redrives | each server can move an event safely by itself |
