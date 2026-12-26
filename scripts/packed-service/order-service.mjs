import assert from "node:assert/strict";

import { Flume } from "@joaofnds/flume";
import { natsBroker } from "@joaofnds/flume-nats";
import { redisBroker } from "@joaofnds/flume-redis";

const brokers = {
	redis: (url) => redisBroker({ url }),
	nats: (url) => natsBroker({ servers: [url], replicas: 1 }),
};
const [adapter] = process.argv.slice(2);
const order = { orderId: "ord_123", cents: 4200 };
const charges = [];
const charged = Promise.withResolvers();
const cached = Promise.withResolvers();

const flume = new Flume({
	namespace: "billing",
	broker: brokers[adapter](process.env.WORKSPACE_TEST_BROKER_URLS),
});

flume.topic("order.placed");
flume.on(
	{ topic: "order.placed", subscription: "charge-card" },
	{
		handle: async ({ payload }) => {
			charges.push(payload);
			if (charges.length === 1) throw new Error("the card reader is offline");

			charged.resolve();
		},
	},
);
flume.on(
	{ topic: "order.placed", subscription: "refresh-cache" },
	{ handle: async ({ payload }) => cached.resolve(payload) },
	{ delivery: "broadcast" },
);

await flume.start();
await flume.emit("order.placed", order);
await charged.promise;

assert.deepEqual(await cached.promise, order);
assert.deepEqual(charges, [order, order]);

await flume.stop();
