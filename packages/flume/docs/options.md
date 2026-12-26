# Options and their defaults

Every option has a default that suits a service with a few handlers. The one worth
choosing on purpose is a topic's retention, because it decides how long events stay on
the server. A value outside its range is refused when you pass it.

## One instance

`new Flume()` takes these besides `namespace` and `broker`.

| Option | Default | Range | What it sets |
| --- | --- | --- | --- |
| `publishDeadlineMs` | 5 s | 100 ms to 10 s | how long one attempt to store an event may take, which is all `emit` waits for unless `outageBufferMs` is set |
| `outageBufferMs` | off | 0, which is off, to 24 days | how much longer `emit` [waits out an outage](../README.md#an-emit-can-wait-out-an-outage) |
| `stopDeadlineMs` | 30 s | 1 ms to 24 days | how long `stop()` may take |
| `codec`, `probe`, `clock`, `random` | built in | | see [Replacing a part](testing.md#replacing-a-part) |

`stop()` keeps the last second of its deadline for handing events back, or half of a
deadline shorter than 2 seconds.

## A topic

These go in the second argument of `topic()`. Register every topic and subscription before
`start()`, since both calls throw after it.

| Option | Default | Range | What it sets |
| --- | --- | --- | --- |
| `retention` | until acknowledged, at most 7 days | 1 minute to 365 days | when events are removed |
| `deduplicationWindowMs` | 2 minutes, or the topic's age when that is shorter | 1 s to 1 day, at most the topic's age | how long an event id is remembered, on a broker built with `deduplication: true` |

`Retention.untilAcknowledged` removes an event once every subscription has it, or at
the age. `Retention.window` keeps every event for the whole age, so a subscription
added later can start from what is still there with `from: "retained"`. With
`maxEntries`, and `maxBytes` on NATS, a full topic refuses new events and never drops
old ones.

## A subscription

These go in the third argument of `on()`.

| Option | Default | Range | What it sets |
| --- | --- | --- | --- |
| `slots` | 4 | 1 or more | handlers running at once in each instance |
| `retry.maxAttempts` | 5 | 1 to 20 | deliveries before the event is parked |
| `handlerDeadlineMs` | 5 minutes | 1 ms to 1 hour | how long one run may take |
| `leaseMs` | 30 s | 5 s to 5 minutes | how soon a crashed instance's events go to another |
| `parkingAgeMs` | 14 days | 1 hour to 365 days | how long a parked event is kept |
| `delivery` | competing | competing, broadcast | whether instances share events or each see all |
| `from` | `"new"` | `"new"`, `"retained"` (competing only) | where a new subscription starts |

The wait before each attempt is not an option. It
[doubles from 1 second up to the lease](../README.md#a-handler-that-fails-runs-again), so
`retry.maxAttempts` decides how long an event is retried.

A slot is busy for one handler run and about one trip to the server, so `slots` caps how
fast an instance works. Raise it when events wait while the instance has CPU to spare.
Do so first on a server that syncs every write to disk, where each trip waits for the
disk.

## Broadcast gives every instance every event

```ts
import { DeliveryMode, Retention } from "@joaofnds/flume";

const DAY_MS = 24 * 60 * 60 * 1000;

flume.topic("price.changed", {
  retention: Retention.window({ maxAgeMs: 3 * DAY_MS, maxEntries: 1_000_000 }),
});
flume.on(
  { topic: "price.changed", subscription: "refresh-cache" },
  { handle: async () => {} },
  { delivery: DeliveryMode.Broadcast },
);
```

Each instance starts at the events sent once its subscription runs, so one that waits for
its topic's owner misses those sent before it noticed the owner. A failing event waits for its
retries in its slot, so with one slot it holds up the events behind it. After the last
attempt it is dropped and reported, never parked.

An instance that stops leaves the events it has not started. One whose handler is still
running when `stop()` runs out of time, or that waits for its next attempt, is dropped and
reported.
