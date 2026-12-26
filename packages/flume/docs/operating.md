# Operating Flume

The server holds each topic's and subscription's settings, so changing them in code
changes nothing until a deploy step applies them. Events that ran out of attempts wait
on the server until you act on them. Alert on every `error` line Flume writes.

## A change in code needs a deploy step

The first `start()` that names a topic or a subscription writes its settings to a
record on the server. From then on that record decides, so every instance applies the
same values during a rolling deploy. A difference with your code is reported as drift
and changes nothing. `slots` and `handlerDeadlineMs` are not recorded, so each instance
takes those from its own code.

```ts
const deploy = new Flume({
  namespace: "billing",
  broker: redisBroker({ url: "redis://localhost:6379" }),
});
const target = { topic: "order.placed", subscription: "charge-card" };

deploy.topic("order.placed");
deploy.on(target, new ChargeCard(), { retry: { maxAttempts: 8 } });

await deploy.declare({ reconcile: true });
await deploy.retire([{ topic: "order.placed", subscription: "send-receipt" }]);
await deploy.stop();
```

- `declare()` creates what is missing and starts nothing. A subscription can be declared
  before the service that owns its topic is deployed.
- `declare({ reconcile: true })` writes your settings over the recorded ones. Running
  instances apply them within a minute. A topic's strategy and a subscription's
  delivery mode never change, so use a new name for those.
- `declare({ recreate: [target] })` creates again, empty, something that was deleted
  from the server by other means. Until then its subscription ends as `lost`. It also
  brings back a subscription you retired, for example to roll a deploy back. Plain
  `declare()` refuses that one with a `DeclarationIncompleteError`.
- `retire([target])` ends a subscription your code no longer registers and deletes its
  position. Leave `subscription` out to retire a topic you own, once each of its
  subscriptions is retired. A `subscription` that is undefined is refused, and so is a
  name that was never declared. A `RetireRejectedError` says what to do first, such as
  which subscriptions still use the topic. A subscription nobody retires holds events until
  their age. A subscription to a misspelled topic leaves an empty topic that no service
  owns. To remove it, name it with `topic()`, run `declare()`, then retire both. Do so
  only for a name no other service will use, since this service goes on owning it.

All of them run on an instance that has not started.

A service can also start with `flume.start({ declare: "verify" })`, after a deploy step ran
`declare()`. It then creates no topic and no shared subscription. One that was never
declared, or whose topic was not, ends as `not-declared`. It still creates the position of
its own instance on a broadcast subscription, so its credentials need that right.

## Why an emit failed

`emit` rejects with one of three errors. The error says whether the event was stored, and
its `reason` says why.

A `PublishRefusedError` stored nothing, and the same emit can succeed later.

| `reason` | Meaning | Response |
| --- | --- | --- |
| `disconnected` | The connection is down. | Emit again. Flume reconnects by itself. |
| `unavailable` | The server answered that it cannot store events now, such as while it loads or fails over. | Emit again. |
| `window-full` | 1,024 emits or 2 MiB were unanswered until this one's deadline. | Await your emits, or run more instances. |
| `full` | The topic holds as many events or bytes as its retention allows. | Find the subscription that fell behind, or raise the limit. |
| `memory` | The server is close to its memory limit. | Free memory on the server or give it more. |
| `eviction-policy` | The server's policy can delete events to make room. | Set the policy your adapter's guide asks for. |
| `record-unavailable` | The topic's record, or how much the topic holds, could not be read. | Emit again. If it stays, look at the `cause`. |

A `PublishRejectedError` stored nothing, and the same emit fails until you fix the cause.

| `reason` | Meaning | Response |
| --- | --- | --- |
| `not-declared` | No service has declared the topic. | Check the topic's name. The service that owns it registers it with `topic()` and starts or runs `declare()`. |
| `retired` | A deploy step retired the topic. | Stop emitting to it. |
| `lost` | The topic was declared, and something other than Flume deleted it. | Run `declare({ recreate: [{ topic }] })` from the service that owns it. |
| `frame-too-large` | The payload is over 60 KiB. | Store it elsewhere and emit a reference. |
| `permission` | The credentials do not allow it. | Grant the rights your adapter's guide lists. |
| `unsupported-record-version` | A newer Flume wrote the topic's record. | Upgrade this service. |
| `invalid-record` | Flume cannot read the topic's record. | Something else wrote to Flume's keys. Look at the `cause`. |

A `PublishUnknownError` may have stored the event. Emit it again with the same `id`.

| `reason` | Meaning |
| --- | --- |
| `deadline` | Nothing confirmed the event within `publishDeadlineMs`. |
| `unclassified` | The publish failed in a way that does not say. The `cause` holds the error. |

With [`outageBufferMs`](../README.md#an-emit-can-wait-out-an-outage) set, Flume itself
emits again after `disconnected`, `unavailable`, `window-full`, `record-unavailable`,
`deadline` and `unclassified`. While the outage lasts it tries one held event of each topic
at a time, at most about once a second. Once that one is stored it sends the others. The
emit rejects once the time is up, the buffer is full, the instance stops, or the server
refuses the event for any other reason. It rejects with its last failure, or as a
`PublishUnknownError` when an earlier attempt may have stored the event. Nothing is logged
about an event while it is held.

A full buffer takes more memory than the events in it. With 10,000 events of 1 KB it is
about 65 MB on Node and 45 MB on Bun.

## Why a subscription ended

A subscription that ends stays ended in that instance, and the others go on. Fix the cause,
then restart the service. A competing subscription goes on where it was, since its events
stay on the server until their age. One you bring back with `recreate` may miss what it
had not handled. A broadcast subscription starts at new events, so it misses what was sent
while it was down.

| `reason` | Meaning | Response |
| --- | --- | --- |
| `permission` | The credentials lack a right it needs. | Grant the rights your adapter's guide lists. |
| `lost` | Something other than Flume deleted the topic, or what the server kept for the subscription. | Run `declare({ recreate: [target] })` from this service. When the topic is gone too, the service that owns it recreates it first. |
| `retired` | A deploy step retired it or its topic. | Remove the `on()` call, or bring it back with `recreate`. When the topic was retired too, the service that owns it recreates it first. |
| `not-declared` | The service started with `declare: "verify"`, and nothing had declared it or its topic. | Run `declare()` in a deploy step of this service, and of the one that owns the topic. |
| `unsupported-record-version` | A newer Flume wrote its record or its topic's. | Upgrade this service. |
| `invalid-record` | Flume cannot read its record or its topic's. | Something else wrote to Flume's keys. The `cause` names the damaged part. |
| `failed` | Any other failure that trying again cannot fix. | Look at the `cause`. |

## Parked events wait for you

```ts
for (const message of await flume.parked(target, { limit: 100 })) {
  if (message.kind === "undecodable") console.log(message.error);
  else console.log(message.eventId, message.cause, message.payload);
}

const { moved, skipped } = await flume.redrive(target, { limit: 100 });
console.log(moved, skipped.length);
```

`payload` is what your codec reads from the event, and `cause` says why it was parked. The
error of each failed attempt is in the `flume.failed` log lines with the same `eventId`.

| `cause` | Meaning | Response |
| --- | --- | --- |
| `exhausted` | The last attempt failed. | Fix what failed, then redrive it. |
| `permanent-failure` | The handler threw `PermanentFailure`, or the topic's `parse` refused the payload. | Fix what it names, then redrive it. |
| `retention-deadline` | An attempt failed, and the topic would remove the event before the next. | Fix what failed, then redrive it. |
| `delivery-limit` | It was delivered as often as allowed, and the last run never reported, as when its instance crashed. | Look for a crash or a lost connection, then redrive it. |
| `codec-failure` | Your codec cannot read its payload. It is parked at once, with a `codecError` in place of `payload` and the bytes in `body`. | Deploy a codec that reads it, then redrive it. |
| `unsupported-envelope-version` | A newer Flume wrote it, so it is listed without its `eventId`. | Upgrade this service, then redrive it. |
| `invalid-envelope` | Flume did not write it. It has no `eventId`, and `body` holds the bytes as they were stored. | Find what wrote to the topic. `redrive` never moves it. |

`redrive` hands parked events back to the subscription that parked them, with their
original ids. One call looks at up to `limit` messages, 100 at most, and leaves parked any
it cannot read. To move the ones behind those, pass the last skipped `position` as
`after`. `parked` takes the last `position` you saw as `after` to read the next page. Both
need a started instance, and reject with a `ParkingRejectedError` when the subscription has
nothing to list, such as one that is `retired`, `not-declared` or `broadcast`.

## What to watch

`flume.status()` answers from memory with `connected`, any `drift`, and the `state` and
`dropped` count of each of this instance's `subscriptions`. `on()` returns the health of one
subscription, whose `ended` promise resolves once it ends. The `status` it resolves with is
`stopped` after a stop you asked for, and `terminal`, with the
[`reason`](#why-a-subscription-ended), after any other end.

Its `backlog` and `gaps` cover every service's subscriptions on the topics this instance
declares, subscribes to or has emitted to, since any one of them can fill a topic. In
`backlog`, `lag` counts the events a subscription was never sent and `parked` the ones it
parked. `lag` is missing while the server cannot count it, and a broadcast subscription has
no entry. Events that a redrive moved and that still wait for a handler are in neither
count. Both lists are read from the server once a minute, or ten times within the age of a
topic that keeps events for less than ten minutes, so they can be that far behind.

The default probe writes a JSON line to the console when something goes wrong, and nothing
for an event that was published or handled. Each adapter adds the lines its own guide
lists.

Every line carries its `level`, its `time` and its `event`. When something threw or was
refused, `error` holds that message, and `reason` or `cause` holds one of a fixed set of
words you can filter on.

A line about a delivery names the event by the `eventId` and `producer` it was emitted with,
and the server's copy of it by `messageId`. An event emitted twice has two copies. A message
Flume could not read has only a `messageId`.

| Level | `event` | Response |
| --- | --- | --- |
| `error` | `flume.publish_failed`, `flume.parked`, `flume.dropped`, `flume.park_failed`, `flume.gap`, `flume.parked_expired`, `flume.subscription_ended`, `flume.topology_reread_failed`, `flume.read_failed` | Act now. |
| `error` | `flume.sweep_failed` | Flume could not remove a topic's old events or refresh its counts. No event is lost, and it tries again by itself. Act when it repeats, since the topic grows until it succeeds. A `reason` of `permission` needs a service with the missing right, which `error` names. |
| `warn` | `flume.failed`, `flume.ack_failed`, `flume.hand_back_failed`, `flume.lease_extension_failed` | Flume is handling it. An `error` follows if it cannot. |
| `warn` | `flume.subscription_waiting` | The subscription runs by itself once a service owns its topic, or once the server has memory for its position. Check the topic's name if no owner is about to start. |
| `warn` | `flume.topology_drift` | Your code and the server's record differ, and the record is in force. This is expected on the old instances while a deploy that changes settings rolls out. If it stays, run `declare({ reconcile: true })` to apply your code, or put the recorded value back in the code. A drift whose `field` is `owner` means another service owns the topic. Take the `topic()` call out of this one. |

A worker whose only job is handling events should report itself unready while `connected`
is false. A web service should not. Never restart an instance because it is disconnected,
unless your adapter's guide says to for a line it logged. It reconnects by itself, and a
restart loses what its outage buffer holds. Never wait for every subscription to be
`running`, since one that was retired, or whose topic has no owner yet, would keep a
healthy instance out of service.
