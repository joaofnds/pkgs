import { describe, expect, it } from "bun:test";
import {
	Broker,
	DeliveryMode,
	EventHandler,
	JsonCodec,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import { DeliveryLedger, LedgerInstance } from "../src/delivery-ledger";
import { LossyNetwork } from "../src/lossy-network";
import { LostEventsError } from "../src/lost-events-error";
import { ReusedKeyError } from "../src/reused-key-error";
import { UnwatchedTopicError } from "../src/unwatched-topic-error";

const ORDERS = "orders";
const REFUNDS = "refunds";

class HungHandler implements EventHandler {
	readonly started: Promise<void>;
	private markStarted = (): void => {};

	constructor() {
		this.started = new Promise((resolve) => {
			this.markStarted = resolve;
		});
	}

	handle(): Promise<void> {
		this.markStarted();
		return new Promise(() => {});
	}
}

const rejecting: EventHandler = {
	async handle() {
		throw new Error("handler failed");
	},
};

function instance(ledger: DeliveryLedger, broker: Broker): LedgerInstance {
	return ledger.instance({
		namespace: "ns",
		broker,
		codec: new JsonCodec(),
		clock: new SystemClock(),
	});
}

function route(
	topic: string,
	name: string,
	delivery = DeliveryMode.Competing,
): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name: `ns:${name}`,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery,
	});
}

async function deliverAll(
	broker: FakeBroker,
	sub: Subscription,
): Promise<void> {
	for (const [index, { body }] of broker
		.publishedTo(sub.topic.name)
		.entries()) {
		await broker.deliverFresh(sub, { id: String(index), body });
	}
}

describe(DeliveryLedger, () => {
	it("passes when every emitted event reached its subscription", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		app.subscribe(ORDERS, "charge");
		await app.flume.start();
		await app.emit(ORDERS, "order-1");

		await deliverAll(broker, route(ORDERS, "charge"));

		await expect(ledger.verify({ within: 1000 })).resolves.toBeUndefined();
	});

	it("expects each subscription to handle only its own topic's events", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		app.subscribe(ORDERS, "charge");
		app.subscribe(REFUNDS, "notify");
		await app.flume.start();
		await app.emit(ORDERS, "order-1");
		await app.emit(REFUNDS, "refund-1");

		await deliverAll(broker, route(ORDERS, "charge"));
		await deliverAll(broker, route(REFUNDS, "notify"));

		await expect(ledger.verify({ within: 1000 })).resolves.toBeUndefined();
	});

	it("counts a dead-lettered event as reaching its subscription", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		app.subscribe(ORDERS, "charge", {
			retry: new RetryPolicy({ maxAttempts: 1 }),
		});
		await app.flume.start();
		await app.emit(ORDERS, "order-1");
		const [{ body }] = broker.publishedTo(ORDERS);

		await broker.redeliver(route(ORDERS, "charge"), {
			id: "1",
			body,
			count: 2,
		});

		await expect(ledger.verify({ within: 1000 })).resolves.toBeUndefined();
	});

	it("waits until its deadline for a delivery still on the way", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		app.subscribe(ORDERS, "charge");
		await app.flume.start();
		await app.emit(ORDERS, "order-1");

		const verified = ledger.verify({ within: 1000 });
		await deliverAll(broker, route(ORDERS, "charge"));

		await expect(verified).resolves.toBeUndefined();
	});

	it("expects a subscription that joined late only to handle later events", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		app.subscribe(ORDERS, "charge");
		await app.flume.start();
		await app.emit(ORDERS, "order-1");
		const late = instance(ledger, broker);
		late.subscribe(ORDERS, "audit");
		await late.flume.start();
		await app.emit(ORDERS, "order-2");
		const [, { body }] = broker.publishedTo(ORDERS);

		await deliverAll(broker, route(ORDERS, "charge"));
		await broker.deliverFresh(route(ORDERS, "audit"), { id: "2", body });

		await expect(ledger.verify({ within: 1000 })).resolves.toBeUndefined();
	});

	describe("when a subscription misses events", () => {
		it("names each missing key under the subscription that missed it", async () => {
			const broker = new FakeBroker();
			const ledger = new DeliveryLedger();
			const app = instance(ledger, broker);
			app.subscribe(ORDERS, "charge", { handler: rejecting });
			app.subscribe(ORDERS, "audit");
			await app.flume.start();
			await app.emit(ORDERS, "order-1");
			await app.emit(ORDERS, "order-2");

			await deliverAll(broker, route(ORDERS, "charge"));
			await deliverAll(broker, route(ORDERS, "audit"));

			await expect(ledger.verify({ within: 50 })).rejects.toMatchObject(
				new LostEventsError(
					new Map([["ns:charge on orders", ["order-1", "order-2"]]]),
				),
			);
		});
	});

	describe("when broadcast instances share a subscription", () => {
		async function broadcastPair(ledger: DeliveryLedger) {
			const brokers = [new FakeBroker(), new FakeBroker()];
			const [first, second] = brokers.map((broker) => {
				const app = instance(ledger, broker);
				app.subscribe(ORDERS, "charge", {
					delivery: DeliveryMode.Broadcast,
					retry: new RetryPolicy({ maxAttempts: 1 }),
				});
				return app;
			});
			await first.flume.start();
			await second.flume.start();
			await first.emit(ORDERS, "order-1");
			const [{ body }] = brokers[0].publishedTo(ORDERS);
			return { brokers, body };
		}

		const charge = route(ORDERS, "charge", DeliveryMode.Broadcast);

		it("counts a dead letter under the instance that dead-lettered it", async () => {
			const ledger = new DeliveryLedger();
			const { brokers, body } = await broadcastPair(ledger);

			await brokers[0].deliverFresh(charge, { id: "1", body });
			await brokers[1].redeliver(charge, { id: "1", body, count: 2 });

			await expect(ledger.verify({ within: 1000 })).resolves.toBeUndefined();
		});

		it("names the instance that missed an event", async () => {
			const ledger = new DeliveryLedger();
			const { brokers, body } = await broadcastPair(ledger);

			await brokers[0].deliverFresh(charge, { id: "1", body });

			await expect(ledger.verify({ within: 50 })).rejects.toMatchObject(
				new LostEventsError(
					new Map([["ns:charge on orders at instance 2", ["order-1"]]]),
				),
			);
		});
	});

	describe("when a consumer stops mid-handler and a successor takes over", () => {
		async function crashMidHandler(
			ledger: DeliveryLedger,
			broker: Broker,
			deliver: () => Promise<void>,
		): Promise<void> {
			const hung = new HungHandler();
			const crashed = instance(ledger, broker);
			crashed.subscribe(ORDERS, "charge", { handler: hung });
			await crashed.flume.start();
			await crashed.emit(ORDERS, "order-1");
			await deliver();
			await hung.started;
			await crashed.flume.stop();
		}

		it("passes against a broker that redelivers to the successor", async () => {
			const broker = new FakeBroker();
			const ledger = new DeliveryLedger();
			await crashMidHandler(ledger, broker, async () => {
				void deliverAll(broker, route(ORDERS, "charge"));
			});
			const successor = instance(ledger, broker);
			successor.subscribe(ORDERS, "charge");
			await successor.flume.start();
			const [{ body }] = broker.publishedTo(ORDERS);

			await broker.redeliver(route(ORDERS, "charge"), {
				id: "0",
				body,
				count: 2,
			});

			await expect(ledger.verify({ within: 1000 })).resolves.toBeUndefined();
		});

		it("fails against the lossy broker, naming the lost event", async () => {
			const network = new LossyNetwork();
			const ledger = new DeliveryLedger();
			await crashMidHandler(ledger, network.broker("a"), async () => {});

			const successor = instance(ledger, network.broker("b"));
			successor.subscribe(ORDERS, "charge");
			await successor.flume.start();

			await expect(ledger.verify({ within: 200 })).rejects.toMatchObject(
				new LostEventsError(new Map([["ns:charge on orders", ["order-1"]]])),
			);
		});
	});

	describe("when a key is emitted to a topic twice", () => {
		it("rejects the second emit", async () => {
			const ledger = new DeliveryLedger();
			const app = instance(ledger, new FakeBroker());
			app.subscribe(ORDERS, "charge");
			await app.emit(ORDERS, "order-1");

			await expect(app.emit(ORDERS, "order-1")).rejects.toMatchObject(
				new ReusedKeyError(ORDERS, "order-1"),
			);
		});
	});

	describe("when an event goes to a topic no subscription watches", () => {
		it("rejects the emit", async () => {
			const ledger = new DeliveryLedger();
			const app = instance(ledger, new FakeBroker());
			app.subscribe(ORDERS, "charge");

			await expect(app.emit(REFUNDS, "refund-1")).rejects.toMatchObject(
				new UnwatchedTopicError(REFUNDS),
			);
		});
	});
});
