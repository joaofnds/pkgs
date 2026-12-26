# @joaofnds/bee

Run the event handlers of a NestJS app as background jobs. Each handler gets a job of its
own for each event, stored in Redis by [BullMQ](https://docs.bullmq.io), so one that fails
is retried without running the others again, and a restart loses nothing.

## Install

Packages are on GitHub Packages, so [set up its registry](../../README.md#install) first.

```sh
bun add @joaofnds/bee @nestjs/event-emitter
```

## Handle an event in the background

Put `@OnBackgroundEvent` where you would put Nest's `@OnEvent`, and emit as before:

```ts
import { BeeModule, OnBackgroundEvent } from "@joaofnds/bee";
import { Injectable, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { EventEmitter2, EventEmitterModule } from "@nestjs/event-emitter";

interface OrderPlaced {
  orderId: string;
}

@Injectable()
class Receipts {
  @OnBackgroundEvent("order.placed")
  async send(event: OrderPlaced) {
    console.log(`receipt for ${event.orderId}`);
  }
}

@Module({
  imports: [
    EventEmitterModule.forRoot(),
    BeeModule.forRoot({ redisOptions: { host: "localhost", port: 6379 } }),
  ],
  providers: [Receipts],
})
class AppModule {}

const app = await NestFactory.createApplicationContext(AppModule);
app.enableShutdownHooks();

const events = app.get(EventEmitter2);
await events.emitAsync("order.placed", { orderId: "ord_1" });
```

`emitAsync` resolves once the jobs are stored and rejects when they can't be. `emit` does
not wait, and only logs that failure. When the connection to Redis drops, both keep trying
for a few minutes before they fail. Set `maxRetriesPerRequest: null` in `redisOptions` to
keep trying until Redis is back. An event still waiting when the process ends is lost.

A handler can run twice for one event, because the job of a process that dies
[goes to another worker](https://docs.bullmq.io/guide/jobs/stalled). Make its effect safe
to repeat.

## Payloads are JSON

A job keeps its payload as JSON, so a handler gets plain objects, with dates as text. Give
the class of its parameter a static `fromPlain` to get an instance instead:

```ts
class Price {
  constructor(readonly cents: number) {}

  static fromPlain(plain: { cents: number }) {
    return new Price(plain.cents);
  }
}

@Injectable()
export class Prices {
  @OnBackgroundEvent("price.changed")
  async refresh(price: Price) {
    console.log(price instanceof Price); //=> true
  }
}
```

This needs `emitDecoratorMetadata` in your `tsconfig.json`, which Nest's own setup has.

## Retries

A job is tried 5 times. The first retry waits 2 seconds, and each one after it twice as long
as the last. Each failed attempt is logged with its error. A completed job is kept for 7
days and removed when a later one completes. One that fails for good stays in Redis for you
to look at.

Set other [job options](https://docs.bullmq.io/guide/jobs/job-options) for every handler
with `defaultJobOptions`, or for one with `job`:

```ts
@Injectable()
export class Invoices {
  @OnBackgroundEvent("order.placed", { job: { attempts: 10 } })
  async issue(event: OrderPlaced) {
    console.log(`invoice for ${event.orderId}`);
  }
}
```

A job names the class and the method that handle it. Rename either one, and the jobs stored
before that fail.

## Separate the workers

An app both stores jobs and runs them. To do each in a process of its own, turn one side off
with `enableWorkers: false` or `enableListeners: false`.

Both processes have to import the handlers, because a handler's decorator is what makes its
event known. Only the one that runs jobs has to list them as `providers`.

`eventWorkerOptions` sets BullMQ's
[worker options](https://docs.bullmq.io/guide/workers) for one event, such as how many of
its jobs run at once:

```ts
export const worker = BeeModule.forRoot({
  redisOptions: { host: "localhost", port: 6379 },
  enableListeners: false,
  eventWorkerOptions: new Map([["order.placed", { concurrency: 20 }]]),
});
```

## Stopping

With `app.enableShutdownHooks()`, a stop on `SIGTERM` waits for the handlers that still run,
however long they take. A handler that hangs holds the stop, so give what it calls a
deadline.

The handlers end before Nest calls `beforeApplicationShutdown`. Close what they use there or
in `onApplicationShutdown`, because `onModuleDestroy` can run while they still work.

## Redis

Set Redis to `maxmemory-policy noeviction`, since any other policy can drop stored jobs.
BullMQ's guide to [going to production](https://docs.bullmq.io/guide/going-to-production)
covers persistence and the rest.

## In tests

`BeeTesting` holds jobs back until the test asks for them:

```ts
import { BeeService } from "@joaofnds/bee";
import { BeeTesting } from "@joaofnds/bee/testing";

const bee = app.get(BeeService);
const testing = new BeeTesting(bee);

await testing.pauseAllQueues();
await events.emitAsync("order.placed", { orderId: "ord_2" });
await testing.drainQueue(bee.getQueue("order.placed"));
```

`drainQueue` runs the jobs of one event to their end, retries included, and leaves its queue
paused. `cleanAllQueues` removes every job, and `resumeAllQueues` ends the pause.
