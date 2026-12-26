# @joaofnds/streams-connector

Send events between NestJS apps by emitting them. An event that one app emits on its
`EventEmitter2` appears on the `EventEmitter2` of another, by way of a Redis stream:

- App A listens to the event and writes it to a stream.
- App B reads the stream and emits the event.

![Screen Shot 2022-04-19 at 11 27 39 AM](https://user-images.githubusercontent.com/9938253/164041574-8f459d3a-e833-48fb-b945-3ec909431e32.png)

## Install

Packages are on GitHub Packages, so [set up its registry](../../README.md#install) first.

```sh
bun add @joaofnds/streams-connector @nestjs/event-emitter
```

## Configuring

```ts
import {
  StreamsConnectorModule,
  StreamsConnectorOptions,
} from "@joaofnds/streams-connector";
import { Module } from "@nestjs/common";
import { EventEmitter2, EventEmitterModule } from "@nestjs/event-emitter";

@Module({
  imports: [
    EventEmitterModule.forRoot(),
    StreamsConnectorModule.registerAsync({
      inject: [EventEmitter2],
      useFactory: (eventEmitter: EventEmitter2) => {
        return new StreamsConnectorOptions({
          eventEmitter,
          redis: {
            name: "myapp",
            url: "redis://localhost:6379",
          },
          stream: {
            group: "myapp",
            consumer: "myapp-consumer",
            readTimeout: 5000,
            maxLen: 10000,
            deadMaxLen: 10000,
          },
          reclaim: {
            count: 10,
            interval: 60000,
            maxDeliveries: 5,
            throughputThreshold: 10,
            minIdleTime: 30000,
          },
          sendEvents: [
            {
              name: "my_event",
              serialize: (event) => JSON.stringify(event),
            },
          ],
          receiveEvents: [
            {
              name: "my_other_event",
              deserialize: (str) => JSON.parse(str),
            },
          ],
        });
      },
    }),
  ],
})
export class AppModule {}
```

The [guide to Redis streams](https://redis.io/docs/latest/develop/data-types/streams/)
explains groups, consumers and pending entries.

The connector delivers failed events again only while it receives fewer events a second
than `throughputThreshold`.

`readTimeout`, `interval` and the `timeout` in `redis.commandOptions` must be whole numbers
above zero, and `minIdleTime` and the `pingInterval` in `redis` can also be zero. The app does
not start with another value, nor with a time longer than 2^30 - 1 milliseconds, which is
about 12 days. `count`, `maxLen` and `deadMaxLen` must be whole numbers above zero too,
because Redis would drop each event at once with a `maxLen` of zero.

`maxDeliveries` and `throughputThreshold` can be any number above zero, `Infinity` included.
With a `throughputThreshold` of zero no failed event would be delivered again. The app does
not start when one is missing, nor when it is `NaN`, which is what `Number` makes of an
environment variable that is not set, nor when it is text, which is what Nest's
`ConfigService` returns for a variable.

An app cannot list one event under both `sendEvents` and `receiveEvents`. It emits each event it
receives, so it would send that event again without end, and it does not start.

The connector takes nothing but the `timeout` from `redis.commandOptions`, and the app does not
start with one of these settings:

- `typeMapping` in `redis.commandOptions`, because the connector reads the replies of Redis
  itself and always gives `deserialize` text
- `keyPrefix` in `redis`, because an event would arrive under a name that no handler has
- `commandsQueueMaxLength` in `redis`, because a full queue refuses the ping that tells
  whether Redis is there

On the streams the app receives, the Redis user needs `XGROUP CREATE`, `XREADGROUP`, `XACK`,
`XPENDING` and `XCLAIM`, on the ones it sends `XADD`, and on the `dead:` streams `XADD`,
`XRANGE` and `XINFO STREAM`. Extend a narrower user before you upgrade, because versions up
to 0.6.13 used `XAUTOCLAIM` instead of `XCLAIM`, and versions up to 0.6.12 needed only
`XADD` on the `dead:` streams.

## Handling events

Turn `suppressErrors` off on every `@OnEvent` handler of a received event:

```ts
import { Injectable } from "@nestjs/common";
import { OnEvent } from "@nestjs/event-emitter";

interface MyOtherEvent {
  orderId: string;
}

@Injectable()
export class Shipping {
  @OnEvent("my_other_event", { suppressErrors: false })
  async ship(event: MyOtherEvent) {
    console.log(`shipping ${event.orderId}`);
  }
}
```

Nest hides the error of an `@OnEvent` handler by default, so the connector acknowledges
an event whose handler failed, and the event is lost. With the option off, the event stays
pending, a later reclaim delivers it again, and it becomes a dead letter at
`maxDeliveries`. A listener added with `eventEmitter.on` is retried without any option.

When the app stops, the connector finishes the read it waits on, which can still bring an
event, and waits for the handlers that still run. It gives up on both after `readTimeout`
plus five seconds, and the event of a handler that takes longer stays pending and is
delivered again. All of that happens in `beforeApplicationShutdown`, after `onModuleDestroy`,
so close what a handler needs in `onApplicationShutdown`. Call `app.enableShutdownHooks()`,
because Nest does not stop its modules on `SIGTERM` without it.

## When Redis is away

The connector logs the failure, reconnects by itself and then receives the events that were
stored before the outage and after it. If Redis lost the consumer group, the connector
creates it again and receives every event the stream holds. An event can arrive twice that
way when only the group was lost. A group that does not exist yet when the app starts
receives the events sent from then on.

An event the app emits meanwhile waits for Redis to confirm it, for up to five seconds unless
you set another `timeout` in `redis.commandOptions`. Send with `emitAsync`, which rejects
when Redis did not confirm the event, and handle the error:

```ts
@Injectable()
export class Orders {
  constructor(private readonly eventEmitter: EventEmitter2) {}

  async place(orderId: string) {
    await this.eventEmitter.emitAsync("my_event", { orderId });
  }
}
```

Redis can have stored the event even so, when only its answer did not arrive. With `emit`,
an event Redis did not confirm is only logged.

An app does not start while Redis is away, and its process ends when your
`reconnectStrategy` gives up, so let a supervisor restart it.

The connector pings Redis every five seconds and replaces a connection on which the answer
takes longer than `timeout`. It notices a Redis host that vanished without closing its
connections within about ten seconds, and within `readTimeout` more on the connection that
receives events. A process that was paused keeps its connections, because a pause of any
length uses up only a fifth of `timeout`. Set `pingInterval` in `redis` to change how often
it asks, or to 0 to turn that off. The pings start once a connection is ready, so it is the
operating system that notices a host that vanishes just before.

An event that takes longer than `timeout` to cross the connection may never arrive, and it
crosses after the events sent before it. Raise `timeout` when you send large events, or many
at once, over a slow link.

When Redis Cloud or Redis Software moves a database during maintenance, the connector
reconnects as it does after any other outage. It turns off
[smart client handoffs](https://redis.io/docs/latest/develop/clients/sch), which do not work
with the connection that receives events, so `maintNotifications` in `redis` has no effect.
Maintenance can also slow Redis down, and the connector keeps to your `timeout` meanwhile.
Raise it if events are rejected then.

Remove the `socketTimeout` that this section advised up to version 0.6.13. It closes healthy
connections after a pause, and the default `reconnectStrategy` then ends the process.

A Redis that is frozen still accepts connections. The connector goes on as soon as Redis
answers, and an app that starts meanwhile waits for that. Over TLS that start fails after
five seconds, unless you set another `connectTimeout` in the `socket` of `redis`. If you put
another Redis behind the same address, end the frozen one, because the connector keeps
waiting on its connections.

## Dead letters

An event whose delivery count reaches `maxDeliveries` moves to the stream
`dead:my_other_event`, which keeps about the last `deadMaxLen` of them. Once it is stored,
the app that moved it also emits `dead:my_other_event` locally with
`{ stream, messageID, message }`.

Each entry has the fields of the event and a `messageID`, the id the event had in the
stream it came from. The id of the entry itself is usually the same. It is a higher one
when a later event moved first, because Redis only accepts growing ids. An entry without
`messageID` was written by an older version, and its own id is the id of the event.

While Redis refuses to store an event, the event stays pending, and a reclaim tries it again
each time it has been idle for `minIdleTime`. After the first refusal, which is logged, a
reclaim stores no other event of that stream. The event is lost if `maxLen` trims it from
its own stream first.

A crash or a lost connection can make a dead letter arrive twice, in the stream or as the
local event, and so can two groups that give up on the same event. Compare `messageID`
before you handle one again.
