# PRD — @joaofnds/flume

> Durable, at-least-once event dispatch and processing over a pluggable broker.
> bee's per-handler durable semantics, expressed through a hexagonal core, with
> Redis Streams as the first concrete broker (NATS / Kafka / RabbitMQ later).

Status: **draft** · Owner: joaofnds · Scope of this doc: the framework-agnostic
**core** + the **Redis Streams** adapter. NestJS integration is explicitly out of
scope for v1 and arrives later as a driving adapter.

> **Packaging note.** The Redis Streams adapter now ships as its own package,
> `@joaofnds/flume-redis` (import `RedisStreamsBroker` from there, not the former
> `@joaofnds/flume/redis` subpath). This doc still specs both the core and the adapter
> as one design; only the published artifact boundary changed.

---

## 1. Background & motivation

Two existing packages bracket the problem:

- **`@joaofnds/bee`** gives the developer ergonomics we want: a handler is a
  durable unit, **each handler retries independently** of its siblings (one
  failing listener never blocks the others), retry/backoff is configurable, and
  producer and consumer tiers can run as **separate processes** against shared
  infrastructure. But it is welded to BullMQ (Redis-specific) *and* NestJS.
- **`@joaofnds/streams-connector`** already proves out the Redis Streams
  mechanics we need — consumer groups, blocking `XREADGROUP`, `XAUTOCLAIM`
  reclaim of stalled messages, dead-lettering on max-deliveries, idempotent
  group creation, separate read/write/reclaim clients. But its model is "mirror
  `EventEmitter2` across processes", not "durable, independently-retried
  per-handler work".

**Flume is the synthesis:** bee's per-handler durable processing model, lifted
off BullMQ and behind a **broker port**, so the same handler code runs over
Redis Streams today and NATS/Kafka/RabbitMQ tomorrow without changing the
domain. The core is framework-agnostic; NestJS, like every transport, is an
adapter.

The shape app code sees is an **event emitter** — `emit(topic, payload)` /
`on(topic, handler)` — but every classic event-system guarantee (durability,
at-least-once, retry, dead-letter, survives restarts, multi-machine) is provided
behind it. Familiar surface, real infrastructure underneath.

**Why drop BullMQ specifically — the core motivation.** BullMQ leans heavily on
**server-side Lua scripts** to move jobs between states atomically. Redis runs
Lua on its single command thread and **blocks the entire server for the script's
duration**, so under load Bull's scripting serializes every other client; and on
many **managed Redis providers** `EVAL` is throttled, priced per-command, or
constrained in cluster mode (every key a script touches must hash to one slot).
This is not theoretical — it has forced a Redis-provider switch in production.
**That bottleneck is the primary reason Flume exists.**

Redis Streams sidestep it entirely: `XADD` / `XREADGROUP` / `XACK` /
`XAUTOCLAIM` are **plain native commands** every provider supports and prices
normally — **no `EVAL`**. They're also leaner per message (append-only log,
batched reads, native consumer-group + pending-entry tracking) than Bull's
multi-structure job lifecycle. The price we accept: **no native delayed
delivery**, so retry/backoff timing is reclaim-idle-driven and coarse (§8). Raw
throughput is still validated with a **benchmark vs a BullMQ baseline** (M2,
§14) — but the no-scripting / portability win is the load-bearing motivation,
independent of the throughput numbers.

A flume is a channel that carries flowing water — the name fits an event
pipeline.

---

## 2. Goals / non-goals

### Goals (v1)

1. A **framework-agnostic, dependency-free core** that models dispatching and
   processing events, with all I/O behind ports.
2. **Per-handler retry isolation** — each handler is its own durable unit; one
   handler's failure, retries, and dead-lettering are independent of siblings.
3. A **Redis Streams broker adapter** (TCP Redis) implementing the broker port,
   **isolated behind its own entry point** so it can later be extracted into a
   standalone `@joaofnds/flume-redis` package (and `flume-nats`, etc.) without
   touching the core — see §13.
4. **Horizontal scale-out by default** (competing consumers across instances),
   with **broadcast** as an opt-in per subscription.
5. **At-least-once delivery** with a configurable retry policy and dead-lettering
   on exhaustion.
6. **An `EventEmitter`-like public surface over a classic-OOP core.** App code
   uses a familiar emit / subscribe facade; the internals are hexagonal —
   handlers are classes implementing a role interface, subscriptions are explicit
   value objects, construction is DI-friendly, no global import-side-effect
   registry. Two necessary departures from `EventEmitter`: `emit` is **async**
   (it crosses the network), and durable subscribers need a **stable name** (it
   becomes the consumer group) — see §5.
7. A **fast unit-test path** for the core (in-memory `FakeBroker` + `FakeClock`),
   plus **integration tests** for the Redis adapter against real Redis.
8. **No server-side scripting.** The Redis adapter uses only plain Stream
   commands — **never `EVAL`/Lua** — so it stays fast under load and portable
   across managed Redis providers. This is the motivating constraint (§1), not an
   afterthought.

### Non-goals (v1 — revisit later)

- **NestJS adapter** — designed for, not built yet.
- **NATS / Kafka / RabbitMQ adapters** — the port is shaped to accept them; only
  Redis Streams ships in v1.
- **Exactly-once delivery** — at-least-once only. Handlers must be idempotent.
- **Precise scheduled / delayed delivery** — Redis Streams has no native delay;
  retry timing in v1 is reclaim-driven (coarse), not arbitrary backoff curves.
- **Strict cross-message ordering** — competing consumers process concurrently;
  no global ordering guarantee (same as bee/BullMQ).
- **Schema validation inside the core** — the core is payload-agnostic. A typed
  (Zod) layer is optional and sits *on top* of the core, never inside it.

---

## 3. Ubiquitous language (DDD glossary)

| Term            | Meaning |
|-----------------|---------|
| **Event**       | A domain occurrence: a `Topic` + a payload + minimal metadata. |
| **Topic**       | The named channel an event flows on (e.g. `user.created`). Value object. |
| **Message**     | An event encoded for the wire: an envelope around serialized bytes. |
| **Handler**     | A class that processes events for a topic. The durable unit. Plays the `EventHandler` role. |
| **Subscription**| The binding of `{ topic, handler, name, retry policy, delivery mode }`. Its `name` is the durable identity → the consumer group. |
| **Dispatch**    | Publishing an event so subscribers can process it durably (bee: emit → enqueue). |
| **Process**     | A subscriber consuming an event: invoke handler → ack on success → leave for redelivery on failure → dead-letter on exhaustion. |
| **Broker**      | The driven port abstracting the eventing backend (Redis Streams, NATS, …). Composed of `Publisher` + `Consumer` roles. |
| **Codec**       | The serialization port. JSON by default. |
| **DeadLetter**  | Destination for messages whose handler exhausted its retry policy. |
| **Probe**       | The observability port — declares business-relevant events (dispatched, processed, failed, dead-lettered). No-op in tests. |

---

## 4. Architecture (hexagonal / ports & adapters)

Dependencies point inward. The core depends on nothing; adapters depend on the
core's ports.

```
        ┌──────────────────────────────────────────────┐
        │                  Driving side                  │
        │     app code · (later) NestJS adapter · CLI     │
        └───────────────┬────────────────┬───────────────┘
            dispatch(…)  │                │  register(sub) + start()
                         ▼                ▼
        ┌──────────────────────────────────────────────┐
        │                   Flume core                   │
        │  Dispatcher · Worker · Subscription            │
        │  Event · Topic · RetryPolicy · DeliveryMode    │
        │                                                │
        │  driven ports:                                 │
        │   Publisher · Consumer · Codec · Clock · Probe │
        └───────────────┬────────────────┬───────────────┘
              implements │                │ implements
                         ▼                ▼
        ┌──────────────────────────────────────────────┐
        │                 Driven adapters                │
        │  RedisStreamsBroker (v1) · JsonCodec ·         │
        │  SystemClock · (later) NATS / Kafka / Rabbit   │
        └──────────────────────────────────────────────┘
```

**Division of responsibility — the key decision.** Retry *policy* (count
attempts, decide when to dead-letter) is **domain logic and lives in the core**.
Retry *mechanics* (how redelivery actually happens — `XAUTOCLAIM` reclaim, idle
timeouts, group management, offset commits) live **in the adapter**. The broker
port is defined at the level of *"at-least-once delivery with explicit
acknowledgment, per-message delivery count, and redelivery"* — the common
denominator across the target brokers. This keeps the policy testable without
infrastructure and keeps each broker free to implement redelivery natively.

---

## 5. Domain model & ports

> Interface sketches below are **indicative, driven out by TDD** — not a frozen
> API. They exist to convey shape and the dependency direction.

### Core value objects & roles

```ts
class Topic {
  constructor(readonly name: string) {}
}

// Payload is `unknown` at the agnostic core. A concrete handler parses it at its
// own boundary (e.g. with Zod), or the optional typed layer parses for it.
class Event<T = unknown> {
  constructor(readonly props: {
    readonly topic: Topic;
    readonly payload: T;
    readonly id: string;          // producer-scoped logical event key
    readonly deliveryCount: number; // 1 on first delivery
    readonly dispatchedAt: Date;
  }) {}
}

// The durable-unit role. Concrete handlers are classes with injected deps.
interface EventHandler<T = unknown> {
  handle(event: Event<T>): Promise<void>;
}

class RetryPolicy {
  // v1 contract is attempt-count only. Retry *timing* is broker config
  // (Redis: reclaim minIdleTime/interval), NOT a per-policy promise — the broker
  // port has no delay primitive (§8), and a `nack` redelivers immediately on
  // brokers that lack idle-based reclaim. Precise backoff needs a scheduler:
  // deferred. Promising `backoff` here would be a contract the port can't keep.
  constructor(readonly props: { readonly maxAttempts: number }) {}
}

enum DeliveryMode { Competing, Broadcast }

// The binding. `name` is the durable identity → consumer group → MUST be stable
// across deploys AND unique per topic: two subs sharing {topic, name} would share
// one group and split work, silently breaking per-handler isolation (Worker
// rejects duplicates — see below). Renaming it orphans the old group's pending.
class Subscription {
  constructor(readonly props: {
    readonly topic: Topic;
    readonly namespace?: string;
    readonly name: string;
    readonly handler: EventHandler;
    readonly retry: RetryPolicy;
    readonly delivery: DeliveryMode;
    readonly startFrom?: "new" | "beginning"; // default "new" — see §8
  }) {}
}
```

### Driven ports

```ts
type Bytes = Uint8Array; // runtime-neutral; adapters convert at the edge (Redis: Buffer/string)

// Producer side. The API tier needs only this. `body` is the framed envelope
// bytes (versioned wire format, §6); the adapter treats it as opaque.
interface Publisher {
  publish(topic: Topic, body: Bytes): Promise<void>;
}

// Consumer side. The adapter delivers BOTH fresh reads and reclaimed
// redeliveries through this one callback; `deliveryCount` distinguishes them. The
// adapter owns all redelivery mechanics (reclaim, idle timeouts, group mgmt).
interface Consumer {
  readonly lifetime?: ConsumerObservation;
  prepare(
    sub: Subscription,
    deliver: (msg: DeliveredMessage) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<PreparedConsumer>;
}

interface DeliveredMessage {
  readonly topic: Topic;
  readonly id: string;
  readonly body: Bytes;
  // Attempt number for THIS delivery. `1` on a fresh delivery — set with NO extra
  // broker round-trip (Redis `XREADGROUP >` returns no count; a first read is
  // attempt 1 by definition). `> 1` only on a redelivery, where the broker
  // supplies the count (Redis: `XAUTOCLAIM`/`XPENDING`). So there is no
  // per-message `XPENDING` on the hot/fresh path; the count is authoritative only
  // on redelivery. Attempt-accounting rule: §7/§8.
  readonly deliveryCount: number;
  readonly instanceId?: string; // present on broadcast deliveries
  ack(): Promise<void>;  // processed OK — remove from the pending set (XACK)
  nack(): Promise<void>; // leave pending → reclaim loop redelivers it later
}

interface RunningConsumer { readonly lifetime: ConsumerObservation; stop(): Promise<void>; }
interface PreparedConsumer extends RunningConsumer { activate(): Promise<void>; }

interface Broker extends Publisher, Consumer {
  readonly lifetime: ConsumerObservation;
  consume(sub: Subscription, deliver: (msg: DeliveredMessage) => Promise<void>): Promise<RunningConsumer>;
}

interface Codec {
  encodeInto?(value: unknown, destination: Bytes): number;
  decode(body: Bytes): unknown;
}

interface Clock { now(): Date; }

// Flume guards these callbacks and observes their results independently of settlement.
interface Probe {
  consumerEnded?(event: ConsumerEndObservation): void;
  policyFailed?(error: FailureObservation): void;
  dispatched(topic: TopicObservation): void;
  dispatchFailed(topic: TopicObservation, error: FailureObservation): void;
  processed(sub: SubscriptionObservation, msg: DeliveryObservation, timing: ProcessingTiming): void;
  failed(sub: SubscriptionObservation, msg: DeliveryObservation, error: FailureObservation): void;
  ackFailed(sub: SubscriptionObservation, msg: DeliveryObservation, error: FailureObservation): void;
  deadLettered(sub: SubscriptionObservation, msg: DeliveryObservation): void;
}
```

An adapter's `prepare` binds the subscription and returns a handle that owns its acquired resources. Pulling or claiming a message must wait until `activate`. The worker commits only after all bindings succeed, then activates them. An activation may deliver its first message before its promise resolves. The raw broker's `consume` binds and activates in one call. Stopping either a prepared or an active handle must release its acquisitions.

### Core application services

The dispatcher admits a publish before allocating or encoding its live frame.
Its injected clock supplies the timestamp. The publisher receives the opaque
bytes and the dispatcher reports the resulting outcome through a guarded probe.

The worker validates the delivery and its frame. Within the retry budget it
decodes the payload, calls the handler, and acknowledges success. On exhaustion
it parks the raw frame with the subscription address, delivery count, parking
timestamp, and cause before acknowledging the original. Exhausted malformed
frames carry the broker position for investigation. Normal redrive skips them.
Settlement errors reach the adapter and its probe after the attempted ack.

Note the **retry policy lives in `Worker`** (the core), not the adapter. The
adapter supplies count 1 for fresh messages, the broker's count on redelivery,
and the instance ID for broadcast. It also owns `ack` and `nack`. This makes
the whole retry/dead-letter behavior unit-testable against a `FakeBroker` — and
the fake **must** let a test drive the two occasions distinctly (deliver fresh
vs. redeliver with count N), because Redis cannot merge them (§7/§8). Building the
fake around "count is accurate on every delivery, dead-letter inline" would pass
tests the real adapter can't satisfy.

### Public facade (event-emitter-like)

The surface app code touches wraps `Dispatcher` + `Worker` so the common case
reads like an event emitter:

```ts
// `namespace` (your service identity) prefixes every consumer-group id, so two
// services subscribing the same handler name to the same topic stay isolated
// instead of accidentally sharing one group. Stable per service.
const flume = new Flume({ namespace: "billing", broker, codec, clock, probe });

// produce — async + durable (not EventEmitter's synchronous, in-process emit)
await flume.emit("user.created", new JsonRecord([["userId", "123"]]));

// consume — a durable subscriber needs a STABLE name (→ consumer group)
flume.on("user.created", "send-welcome-email", new SendWelcomeEmail(mailer), {
  retry: new RetryPolicy({ maxAttempts: 5 }),
  delivery: DeliveryMode.Competing,
});

await flume.start();
```

`emit` delegates to `Dispatcher.dispatch`; `on` constructs a `Subscription` and
registers it with the `Worker`. The facade is thin convenience — the underlying
objects stay public for tests and advanced wiring.

**The one hard constraint:** a pure `on(event, fn)` (anonymous listener) carries
no durable identity, and per-handler retry isolation requires a **stable name
per subscriber** that survives restarts and is shared across instances — it *is*
the consumer group. **Canonical form: `on(topic, name, handler, opts)`** — the
name is an explicit, stable string at the registration site (most emitter-like,
and visible exactly where consumer groups are wired). The full durable group
identity includes the topic, namespace, name and delivery mode. Broadcast
positions also include their instance identity. `Worker.register` rejects duplicate
registrations. This is the deliberate departure from `EventEmitter` that makes
"classic event-system guarantees" possible; renaming `namespace` or `name`
orphans the old group's pending messages.

---

## 6. Dispatch flow & wire format

The v2 envelope holds a version byte, the dispatch timestamp, three field lengths,
a CRC-32, the UTF-8 producer and event ID, and the encoded payload. The checksum
covers all frame bytes outside its own field. Each identity part is limited to
256 UTF-8 bytes. Payload bytes pass through the broker port verbatim.
The payload, live frame and parking frame limits are 60, 64 and 80 KiB respectively.

Dispatch:

1. The caller publishes with an existing event ID or lets Flume generate one.
2. The dispatcher reserves count and byte credits before allocating the frame.
3. The codec writes within the bounded payload region. The dispatcher stamps the
   envelope from the injected clock and retains credits through publish completion.
4. `Publisher.publish(topic, body)` → broker stores the message (durable).
5. `Probe.dispatched(topic)` — best-effort, guarded.

On the consume side the `Worker` parses the envelope, decodes the payload, and
builds the `Event` with a logical ID and timestamp from the envelope and
`deliveryCount` from the broker. The adapter retains the broker position for
settlement. A retried publish with the same producer and caller ID, or a replay
of the original frame, keeps the same logical ID. The timestamp is informational
and is subject to clock skew.

---

## 7. Processing flow (retry, ack, dead-letter)

Redis surfaces a message on two distinct occasions, and the `Worker` handles them
differently — through one `deliver` callback, keyed on `deliveryCount`:

- **Fresh delivery** (`XREADGROUP >`, `deliveryCount === 1`): decode + run the
  handler. Success → `ack` (+ `processed`). Throw → `nack` (+ `failed`); `nack` is
  a no-op that leaves the entry pending — *nothing redelivers it immediately*, the
  reclaim loop will, after `minIdleTime`.
- **Redelivery** (reclaim via `XAUTOCLAIM`, `deliveryCount > 1`): the **only**
  occasion with an authoritative count, so the **only** place the dead-letter
  decision is made. `deliveryCount > maxAttempts` → publish to the handler's
  parking address, `ack` the original, emit
  `deadLettered`. Otherwise run the handler again (ack/nack as above).

So a failing message's retry latency is `~minIdleTime` per attempt (reclaim-
driven), and dead-lettering happens on the reclaim pass that pushes the count past
`maxAttempts` — never inline on a fresh delivery. Attempt-accounting and the
slow-but-healthy hazard are pinned down in §8.

Because each handler has **its own consumer group** (§8), handler A reaching
dead-letter has no effect on handler B's processing of the same event. This
isolation depends on `{topic, name}` being unique per handler — `Worker.register`
rejects duplicates at wiring time so a copy-pasted name can't silently merge two
handlers into one shared group.

---

## 8. Redis Streams adapter

Maps Flume concepts onto Redis Streams, reusing the techniques proven in
`streams-connector`:

| Flume concept                  | Redis Streams |
|--------------------------------|---------------|
| Topic                          | generation-scoped live stream key |
| Subscription (per handler)     | consumer group on the topic stream, keyed by namespace, name and delivery mode |
| Competing consumers            | multiple consumers in the **same** group → load splits |
| Broadcast                      | a per-instance group so every instance sees every message |
| Delivery                       | `XREADGROUP GROUP {group} {consumer} … BLOCK … COUNT …` |
| `deliveryCount`                | `1` on fresh `XREADGROUP >` (no count returned → attempt 1, no extra call); on reclaim, the count from `XAUTOCLAIM`/`XPENDING` |
| Redelivery / reclaim           | one `XAUTOCLAIM` page of messages idle past `minIdleTime`, taken by the consumer's own read loop ahead of its `XREADGROUP`, never by a periodic sweep; **it increments the delivery count as it claims** (non-`JUSTID`) — see *Attempt accounting* |
| ack                            | `XACK` |
| nack                           | no-op (leave in PEL) → reclaimed after idle |
| dead-letter                    | the core publishes the logical ID and original live frame to the subscription's parking stream, then settles the original |
| group creation                 | idempotent `XGROUP CREATE … <start> MKSTREAM`, catch `BUSYGROUP` |
| group start position            | `$` (default — only events after the group is created; a newly-added handler does **not** see in-flight/historical events) or `0` (replay history), from `subscription.startFrom` |

The facade sets the namespace on each subscription. The Redis adapter encodes
topic, namespace, local subscription name, delivery role and any broadcast
instance in the relevant physical addresses. Live and parking streams use
separate address spaces within a generation.

**Clients.** A blocking read client per subscription plus one shared write
client (a blocking `XREADGROUP` holds its connection for up to the read timeout;
multiplexing other commands behind it would serialize). Reclaim needs no client
of its own: the read loop issues `XAUTOCLAIM` between its own reads, when that
connection is idle by construction. **Client: `redis` v6 (node-redis)** — proven in-repo by
`streams-connector` for exactly these ops (`XAUTOCLAIM`/`XPENDING`), and keeping
one Redis client across the monorepo avoids dependency sprawl. (If hard cluster /
sentinel resilience later demands it, `ioredis` is the battle-tested fallback —
revisit per-adapter, not now.)

**Binary reads (don't corrupt non-UTF-8 payloads).** node-redis v6 defaults to
RESP3 and returns **strings** for blob replies, so a binary `Uint8Array` wire is
not free: read clients must map blob strings to `Buffer`
(`withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })`) and the stream commands
need `unstableResp3: true` (or pin `RESP: 2`), or `XREADGROUP` transforms throw.
Skip this and a JSON payload survives by luck, but a msgpack/protobuf codec gets
silently UTF-8-mangled — the exact feature we advertise. M2 must include a
**non-UTF-8 round-trip test** (e.g. bytes `0xFF 0xFE`); JSON-only tests won't catch it.

**Retry timing.** Redis Streams has no native per-message delay. A `nack`'d
message is redelivered when the reclaim loop next picks it up after `minIdleTime`.
So retry *cadence* is **broker configuration** (reclaim `minIdleTime` / `interval`),
not a per-subscription promise — which is exactly why `RetryPolicy` carries only
`maxAttempts` in v1 (§5). A precise per-message backoff curve would need a
scheduler (BullMQ-style delayed sets) and is a deferred enhancement, not v1.

**Attempt accounting (and the slow-consumer hazard).** Pin to **non-`JUSTID`**
`XAUTOCLAIM`, which increments the delivery count as it claims. Mapping: fresh
delivery = attempt 1 (count 1); each reclaim = the next attempt, count already
incremented by the claim. Rule: in the reclaim path, `deliveryCount > maxAttempts`
→ dead-letter (don't invoke); else invoke. That yields exactly `maxAttempts`
handler invocations — **verify the boundary in M1 unit tests (`maxAttempts` 1 and
2).** The hazard: because the *act of reclaiming* bumps the count, reclaiming a
**slow-but-healthy** in-flight message (not a failed one) inflates its count and
could dead-letter work that never failed. Two mitigations, both required: set
`minIdleTime` safely above the **max expected handler duration**, and **gate
reclaim on local throughput** (as `streams-connector` does — only reclaim when
this consumer is underloaded, i.e. the message is likely abandoned, not in-flight).

**No Lua, and provider compatibility.** Everything above is a plain native
command — **no `EVAL`** (see §1/§2). Where two writes must both land (dead-letter
= `XADD` to the dead stream, then `XACK` the original), we lean on
**at-least-once** instead of a Lua/`MULTI` transaction: a crash between the two
just redelivers the message, which re-dead-letters it — consistent with our
guarantees, dedupable, and far cheaper than blocking the server. Two
compatibility notes: `XAUTOCLAIM` needs **Redis ≥ 6.2**, and the blocking
`XREADGROUP` loop needs a **TCP Redis that supports `BLOCK`** — a pure
HTTP/serverless Redis would force a polling fallback (open Q §15).

**Retention / trimming — at-least-once safety.** `MAXLEN ~` trimming on a *live*
topic stream is **unsafe**: it deletes entries by age/count regardless of whether
every consumer group has read them, so a slow handler's group can lose unread
messages — breaking at-least-once (with per-handler groups, the slowest group
sets the floor). Therefore **live topic streams are not `MAXLEN`-trimmed by
default.** Safe reclamation, when needed, trims by `XTRIM … MINID <id>` where the
id is the **minimum last-delivered id across all groups** (`XINFO GROUPS`) — never
above what some group still needs. The **dead-letter** stream *may* use
`MAXLEN ~` (it is already a terminal, loss-tolerant sink). The cost we accept:
unbounded live-stream growth without a reaper; the MINID reaper is the sanctioned
mitigation, not naive `MAXLEN`.

**Broadcast group lifecycle.** Broadcast uses a **per-instance** group, so a dead
instance (autoscale-down, redeploy, crash) leaves an **orphaned group** whose
last-delivered-id freezes forever. Two failures: orphan groups accumulate on hot
streams (memory + `XINFO GROUPS` bloat), and — worse — a frozen group **pins the
MINID reaper** (the min last-delivered-id across groups never advances), silently
disabling all live-stream trimming. So broadcast requires a group reaper:
heartbeat/TTL per instance, `XGROUP DESTROY` for groups whose heartbeat expired,
and the MINID computation must **exclude dead/expired groups**. Design this before
broadcast ships (M3) — without it, broadcast is a slow memory leak in any elastic
fleet. (Competing mode is unaffected: siblings reclaim a dead consumer's PEL
within the shared group.)

---

## 9. Multi-machine / scaling semantics

This was called out as a first-class concern. Most of it is handled by the
broker adapter, but the contract the core guarantees:

- **Competing consumers (default).** Instances of the same handler share one
  consumer group → each event is processed once across the fleet. Add machines →
  throughput scales. Each process must use a **unique consumer name** (default:
  a fresh UUID, overridable) so reclaim can steal from crashed instances.
- **Broadcast (opt-in).** Each instance gets its own group → every instance
  processes every event. For cache invalidation / fanout. Per-instance groups
  **must be reaped** (§8 *Broadcast group lifecycle*) — orphaned groups otherwise
  leak and freeze the MINID reaper.
- **Crash recovery.** Messages stuck in a dead consumer's pending set are
  reclaimed by survivors after `minIdleTime` → at-least-once preserved.
- **Producer/consumer split.** The API tier constructs a `Dispatcher` (Publisher
  only); the worker tier constructs a `Worker` (Consumer + Publisher for DLQ).
  One process can do both. This replaces bee's `enableListeners`/`enableWorkers`
  booleans with explicit object composition.
- **No global ordering** across instances; **at-least-once**, so **handlers must
  be idempotent**. Stated loudly because it's the #1 correctness footgun.
- **Effect identity.** `Event.id` remains stable across redelivery and replay of
  the original frame. A host can combine it with the intended effect's identity
  in its atomic receipt or use an idempotent downstream operation.
- **Connection cost of per-handler groups (a hard limit, not a TODO).** Each
  subscription runs its own blocking `XREADGROUP` (which monopolizes a
  connection), plus the shared write client — so a worker holds
  `≈ subscriptions + 1` connections, per instance. This **cannot** be multiplexed
  away: one `XREADGROUP` reads many streams but only for a single group, and our
  groups are per-handler. At ~40 handlers × 20 instances that's ~820 connections —
  check it against your managed-Redis connection cap. It's a real ceiling on
  handlers-per-worker, stated as such (not a deferred optimization).

---

## 10. Configuration (indicative)

- **Flume (app-level):** `namespace` is the stable service identity for both
  publish IDs and subscription addresses.
- **Broker (Redis):** connection options, `instanceId` / consumer name,
  `readTimeout`, `readCount`, reclaim `interval` / `minIdleTime`. Retry *cadence*
  lives here (reclaim timing), not on `RetryPolicy`. **No `MAXLEN` on live
  streams** (§8); optional dead-letter `maxLen` and an optional MINID-reaper
  interval.
- **Per subscription:** `topic`, `name` (durable group identity, **unique per
  topic**), `retry` (`maxAttempts` only), `delivery` (Competing | Broadcast),
  `startFrom` (`"new"` default | `"beginning"`).
- **Codec:** `JsonCodec` default; swap for any `Codec` implementation. The
  versioned envelope framing (§6) is core-owned and not swappable.

---

## 11. Observability

A core `Probe` port declares business-relevant events: `dispatched`,
`dispatchFailed`, `processed` (carrying a `ProcessingTiming` — handler duration +
dispatch→process latency), `failed`, `ackFailed`, and `deadLettered`. Production
wiring emits metrics/logs (`LoggingProbe`); tests use a no-op/recording fake.
Keeps observability decoupled from the processing logic.

`ackFailed` is the infrastructure counterpart of `failed`: the handler (or the
dead-letter publish) succeeded and the broker refused the ack. The `Worker`
reports it and **rethrows** — no nack, no `processed`/`deadLettered` — so the
rejection reaches the adapter's read loop, where its failure pacing/reporting
sees it (flume-redis: `consecutiveReadFailures`/`consumerStalled`).
`LoggingProbe` logs it at `warn`: the error-level symptom path in core is
`flume.dead_lettered`, reached once redelivery exhausts the budget — after the
outage heals, since a dead write client blocks the dead-letter ack too. While
the outage persists, the loud signal is the adapter's stall reporting
(flume-redis: `flume.broker.consumer_stalled` at `error`), fed by the very
rejection this member rethrows. The
retry budget is *not* protected from it: `deliveryCount` is broker-owned and no
broker distinguishes redelivery-after-failed-ack from redelivery-after-nack, so
after an ack outage heals, a message whose acks failed through `maxAttempts`
dead-letters without a further attempt — spurious parking of completed work,
recoverable by redrive, accepted on PKGS-27.

The **adapter** operational plane is a *separate*, adapter-owned `BrokerProbe`
port (one per adapter — Redis and NATS each have their own), so Redis/NATS
mechanics never leak through the core port. The core `Probe` reports domain
events; the `BrokerProbe` reports infrastructure events (connection lifecycle,
reclaim/reaper counts and failures, redrive results, delivery failures).
Saturation **gauges** are an on-demand *query* (`RedisStreamsBroker.sampleSaturation()`),
not a probe push — gauges are pull-shaped and a sampling timer would put
continuous Redis load on the system even when unobserved (see §11.1).

**Best-effort observation.** The core calls each probe after the broker operation
and contains synchronous exceptions and promise rejections. Async callbacks can
finish independently of the next publish or delivery. A subscription snapshot
identifies the topic, namespace, name, delivery mode and start position. A delivery
snapshot records the topic, broker ID, delivery count and broadcast instance.
Both snapshots and processing timing are frozen. Failure metadata preserves an
error's name and message or describes a thrown value. Publish failures propagate to the publisher's caller. A handler failure triggers a nack and a failure observation. A successful nack completes the delivery callback. Each adapter guards its own operational probe.

**One rule sets every `BrokerProbe` signature: a member carrying more than one
field takes a readonly record; a member carrying zero or one field stays
positional.** It exists because a published port's positional arguments of the
same type are silently swappable at a call site and cannot grow a field without a
breaking release. It governs the adapter-owned `BrokerProbe` ports only. The core
`Probe` is deliberately exempt: its multi-argument members take mutually
unassignable types (`SubscriptionObservation`, `DeliveryObservation`, `ProcessingTiming`), so a
swap is already a compile error and the rule would buy nothing.

### 11.1 Coverage status (audited 2026-06-23)

The five gaps from the prior audit are now closed. Golden signals (latency, errors,
traffic, saturation) plus queue-specific signals (backlog depth, pending, lag,
reclaim/reaper health) are observable:

1. **Swallowed adapter failures — surfaced, and the maintenance plane is bounded.**
   `flume-redis`'s `reap()`/`heartbeat()` timers route rejections to
   `BrokerProbe.reapFailed`/`heartbeatFailed`, and a failing reclaim turn is classified in
   the consumer's read loop and routed to `reclaimFailed` (no more `.catch(() => {})`).
   `flume-nats`'s `handle()` routes delivery failures to `BrokerProbe.deliveryFailed`;
   `drain()` stays silent (it only fires on expected shutdown teardown). A throwing-probe
   test proves messaging is unaffected in both adapters. Each of the two Redis timers runs
   **at most one sweep at a time**: a tick arriving while its predecessor is in flight is
   skipped and counted, and the guard is released even when the sweep rejects. `reap()` reads
   **one bounded `SSCAN` page** of the broadcast-group registry per stream per sweep, with the
   cursor kept per stream, so the reply is bounded by the page rather than by the fleet and a
   crowded registry cannot starve the streams behind it. A second `connect()` is **refused** with
   `BrokerAlreadyConnectedError` rather than silently replacing the clients and timers.
2. **Latency — instrumented.** `Worker` is `Clock`-injected and times the handler;
   `processed(sub, msg, timing)` carries `handlerDurationMs` and `endToEndLatencyMs`
   (`end − envelope.dispatchedAt`, un-clamped — clock skew is a real signal).
   `LoggingProbe` logs both, so p50/p95/p99 is derivable downstream.
3. **Produce-side failure — instrumented.** `dispatchFailed(topic, error)` on the
   core `Probe`; `Dispatcher` emits it when `publish` throws, then rethrows (guarded).
4. **Adapter operational plane — observed.** `BrokerProbe` (adapter-owned, guarded,
   no-op + logging impls): Redis emits `reclaimed`/`reclaimFailed`, `reaped`/`reapFailed`,
   `heartbeatFailed`, `redrove({redriven, skipped})`, and `connected`/`disconnected`/
   `reconnected` (via the write client's lifecycle); NATS emits the NATS-shaped subset
   (`connected`/`disconnected`/`reconnected` + `deliveryFailed`).
5. **Saturation / backlog — exposed.** `RedisStreamsBroker.sampleSaturation()` returns
   per-consumer `streamDepth` (XLEN), `pendingCount` + `consumerLag` (one `XINFO GROUPS`
   per stream) and `throughputPerSecond` (that consumer's own in-memory `Throughput`, the
   number its reclaim gate reads), broker-wide `throughputPerSecond` (a second
   `Throughput`, this process across every consumer), and
   `reapSweepsSkipped` / `heartbeatSweepsSkipped` — the ticks each maintenance timer dropped
   because its previous sweep was still running. A rising skip count is the operator-visible
   statement that maintenance is not keeping up; both are in-memory and cost no Redis call.

**Remaining (tracked, lower priority):**
- **No metrics sink ships.** Only logging impls (`LoggingProbe`, `LoggingBrokerProbe`)
  and recording fakes exist. A `MetricsProbe` / `MetricsBrokerProbe` (counter / gauge /
  histogram) is now *unblocked* — every signature carries the durations, counts, and
  results a backend needs — but is not built.
- **NATS has no saturation-gauge analog.** `sampleSaturation()` is Redis-only; a NATS
  version would read consumer `num_pending` / `num_ack_pending` / `num_redelivered`
  from JetStream consumer info. Tracked.

---

## 12. Testing strategy

- **Core (fast, no infra):** unit tests with an in-memory **`FakeBroker`**, a
  **`FakeClock`**, and a recording **`FakeProbe`**. The `FakeBroker` must let a
  test drive **fresh delivery (count 1) and redelivery (count N) distinctly** (§5)
  and assert `ack`/`nack` — not just "push a message", or the suite encodes
  semantics the Redis adapter can't honor. These cover dispatch, fresh vs.
  redelivery processing, attempt-accounting boundaries (`maxAttempts` 1 and 2,
  §8), dead-letter routing, duplicate-name rejection, and **a throwing `FakeProbe`
  that must not break ack/nack/dispatch** (§11) — the actual domain rules, without
  Docker. Hand-written fakes only; no `vi.fn()` for domain deps.
- **Redis adapter (integration):** tests against real Redis via
  `docker compose` (`pretest`/`posttest`), mirroring `bee` and
  `streams-connector`. Needs its **own host port to coexist** — `bee` uses 6380,
  `streams-connector` uses 6379, so Flume → **6381**.
- The bee test scenarios are the acceptance bar for behavior: "only processes
  when delivered", "each handler processed independently", "a failing handler
  doesn't affect others", "exhausted handler dead-letters and acks".

---

## 13. Package layout, module boundaries & dependencies

v1 ships as **one package** (`@joaofnds/flume`) but with a **hard boundary**
between core and adapter, surfaced as **separate entry points**, so extracting
`@joaofnds/flume-redis` / `@joaofnds/flume-nats` later is a lift-and-shift, not a
refactor.

```
packages/flume/
  src/
    domain/        Topic, Event, RetryPolicy, DeliveryMode, Subscription, EventHandler
    application/   Dispatcher, Worker, Flume (facade)
    ports/         Publisher, Consumer, Codec, Clock, Probe
    codec/         JsonCodec        (dependency-free, core default)
    clock/         SystemClock      (dependency-free, core default)
    testing/       FakeBroker, FakeClock, FakeProbe
    adapters/
      redis/       RedisStreamsBroker (Publisher + Consumer)   ← isolated
    index.ts       core entry  — exports domain / application / ports / codec / clock
    redis.ts       adapter entry — exports the Redis adapter only
  test/            integration tests (docker compose Redis on 6381)
  compose.yaml
```

**Entry points (`exports` map in `package.json`):**

- `@joaofnds/flume` → core. **Zero runtime dependencies; never `require`s a
  broker client.** This is exactly what a future `flume-nats` would depend on.
- `@joaofnds/flume/redis` → the Redis Streams adapter; the **only** path that
  pulls in `redis`.
- `@joaofnds/flume/testing` → fakes, for consumers' own tests.

**Dependency rule, made physical:** `adapters/redis` imports only from `ports/`
and `domain/`; nothing in `domain/` `application/` `ports/` `codec/` `clock/`
may import from `adapters/`. The core never learns a broker exists. This is the
precondition for splitting packages cleanly — and a lint/boundary check should
enforce it so the arrow can't silently reverse.

- **Core** (`.`): zero runtime deps — pure TypeScript.
- **`redis` is an *optional `peerDependency`*** of `@joaofnds/flume`, not a
  regular `dependency`. Subpath exports stop runtime *loading*, but a normal
  `dependency` would still **install** `redis` for every consumer — including
  core-only and future NATS users — so "zero runtime deps" would be false at
  install time. As an optional peer, only apps that import `@joaofnds/flume/redis`
  install it. (The package also lists `redis` as a `devDependency` so its own
  integration tests run.) When the adapter is later extracted to
  `@joaofnds/flume-redis`, `redis` becomes that package's own direct dependency.
- **`@joaofnds/throughput` gets the *same* optional-peer treatment.** The Redis
  adapter gates its reclaim loop on local throughput (§8 slow-but-healthy
  mitigation), so it depends on `@joaofnds/throughput` — but only under `./redis`.
  Making it a regular `dependency` would install it for core-only/NATS consumers
  too, so it is an **optional `peerDependency`** (+ `devDependency` for the
  tests/benchmark), exactly like `redis`. It also becomes a direct dependency of
  `@joaofnds/flume-redis` on extraction.
- `JsonCodec`, `SystemClock`: dependency-free, shipped as core defaults.

**Future split.** Publishing `@joaofnds/flume-redis` / `@joaofnds/flume-nats`
turns each adapter into its own package that depends on `@joaofnds/flume` (core)
and declares its own client dep (`redis`, `nats`, …). Because the boundary
already holds, the move is: relocate the adapter folder, repoint the import
specifier, add a `package.json`. No core changes. The NATS adapter is the
intended **second** implementation — its real job is to prove the broker port is
genuinely transport-agnostic, not Redis-shaped.

---

## 14. Milestones

1. **M1 — Core + fakes.** Domain model, ports, `Dispatcher`, `Worker` (retry +
   dead-letter policy), `FakeBroker`/`FakeClock`/`FakeProbe`, full unit suite. No
   real infra. *This is where the design is validated.*
2. **M2 — Redis Streams adapter.** The `@joaofnds/flume/redis` entry point (§13):
   Publisher + Consumer with per-handler groups, reclaim, dead-letter; integration
   tests against Redis on 6381. **Plus a throughput benchmark vs a BullMQ
   baseline** (reuse `@joaofnds/throughput`) to test the "leaner than Bull"
   hypothesis with numbers, not assertions.
3. **M3 — Scaling, ops & ergonomics.** Broadcast mode **+ its group reaper** (§8),
   unique consumer-name defaults, producer/consumer-split wiring docs, `Probe`
   production impl, and a DLQ redrive utility that copies stored frames to
   the original live topic.
4. **M4 (later) — NestJS adapter.** Driving adapter: a module that wires
   `Dispatcher`/`Worker` into DI and (optionally) restores decorator ergonomics
   on top of the OOP core.
5. **M5 (later) — More brokers.** NATS (JetStream maps cleanly: ack/nak/term +
   delivery count), then RabbitMQ, then Kafka (the impedance mismatch — see §16).

---

## 15. Open questions

1. **Dead-letter topology.** A subscription has a parking address derived from
   its typed identity, including its instance for broadcast.
2. **Retry backoff — RESOLVED.** `RetryPolicy` is `maxAttempts`-only in v1; retry
   *cadence* is broker reclaim config (§8). Precise per-message backoff needs a
   scheduler and is deferred — the port has no delay primitive.
3. **Facade subscribe signature — RESOLVED.** Canonical `on(topic, name, handler,
   opts)` (explicit stable name). The group identity uses all subscription
   address parts. `Worker.register` rejects intra-process duplicates (§5). `Dispatcher`/`Worker`
   stay public under the facade.
4. **Wire envelope.** The v2 frame includes the producer scope, logical event ID,
   dispatch timestamp and encoded payload (§6). The core owns framing.
5. **`Bytes` type — RESOLVED.** `Uint8Array` at the codec/port boundary — runtime-
   neutral (Node + edge), binary-clean for msgpack/protobuf. Adapters convert at
   the edge (Redis ↔ Buffer/string); `JsonCodec` uses `TextEncoder`/`TextDecoder`.
6. **Redis client — RESOLVED.** `redis` v6 (node-redis) — proven in-repo for these
   exact Streams ops, no second Redis client in the monorepo. `ioredis` is the
   fallback if cluster/sentinel resilience later forces it (§8).
7. **Serverless / HTTP Redis — RESOLVED.** v1 targets **TCP Redis** only (blocking
   `XREADGROUP` holds). An HTTP/serverless polling consumer is out of scope for
   v1; revisit per-adapter if a REST-only provider becomes a target later.

---

## 16. Future adapters & known impedance mismatches

Each future broker ships as its **own package** depending on the core (§13) —
`@joaofnds/flume-nats`, `@joaofnds/flume-rabbit`, …. The broker port assumes
**per-message ack + a broker-tracked delivery count + redelivery**. This fits
Redis Streams, NATS JetStream, and RabbitMQ well. **Kafka is the outlier**: offset-based commits, no per-message ack, no native per-message
delivery count, and "dead letter" means producing to another topic. When the
Kafka adapter is built it will likely need a different retry strategy (e.g.
offset-tracking + a side structure for attempt counts, or a retry-topic ladder).
We deliberately **do not** generalize the port for Kafka now (YAGNI) — we note it
so the v1 port shape isn't mistaken for the final word.
