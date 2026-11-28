import { afterEach, describe, expect, it } from "bun:test";
import {
	Broker,
	DeadLetter,
	DeliveryMode,
	Envelope,
	EventHandler,
	Flume,
	JsonCodec,
	PublishOutcomeError,
	RetryPolicy,
	SettlementUnconfirmedError,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import {
	DeliveryLedger,
	LedgerInstance,
	LedgerObservation,
} from "../src/delivery-ledger";
import { LedgerDestination } from "../src/ledger-destination";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LossyNetwork } from "../src/lossy-network";
import { LostEventsError } from "../src/lost-events-error";
import { ReusedKeyError } from "../src/reused-key-error";
import { UnwatchedTopicError } from "../src/unwatched-topic-error";

const ORDERS = "orders";
const REFUNDS = "refunds";
const CHARGE = "charge";
const ORDER = "order-1";
const codec = new JsonCodec();

function instance(
	ledger: DeliveryLedger,
	broker: Broker,
	instanceId?: string,
): LedgerInstance {
	return ledger.instance({
		namespace: "ns",
		broker,
		codec,
		clock: new SystemClock(),
		instanceId,
	});
}

function rejectingBroker(failure: PublishOutcomeError): Broker {
	const broker = new FakeBroker();
	broker.publish = async () => {
		throw failure;
	};
	return broker;
}

function route(
	topic = ORDERS,
	name = CHARGE,
	delivery = DeliveryMode.Competing,
): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		namespace: "ns",
		name,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery,
	});
}

function committed(
	destination: LedgerDestination,
	key = ORDER,
	recordId = "commit-1",
): LedgerObservation {
	return { kind: "effect", destination, key, recordId };
}

async function deliverOrder(broker: FakeBroker, sub = route()) {
	const [{ body }] = broker.publishedTo(ORDERS);

	return broker.deliverFresh(sub, { id: "record-1", body });
}

function observeParkedWrite(
	ledger: DeliveryLedger,
	broker: FakeBroker,
	destination: LedgerDestination,
): void {
	const [{ body }] = broker.publishedTo(
		route(
			destination.topic,
			destination.subscription,
			destination.instanceId === undefined
				? DeliveryMode.Competing
				: DeliveryMode.Broadcast,
		).parkingTopic(destination.instanceId),
	);
	const parked = DeadLetter.parse(body);
	const payload = codec.decode(Envelope.parse(parked.body).payload);
	expect(payload).toEqual({ ledgerTopic: ORDERS, ledgerKey: ORDER });

	ledger.observe({
		kind: "parking",
		destination,
		key: ORDER,
		recordId: "parked-1",
	});
}

describe(DeliveryLedger, () => {
	const running: Flume[] = [];

	async function start(app: LedgerInstance): Promise<void> {
		running.push(app.flume);
		await app.flume.start();
	}

	afterEach(async () => {
		await Promise.all(running.splice(0).map((flume) => flume.stop()));
	});

	it("requires time to observe completion in addition to the quiet window", async () => {
		const ledger = new DeliveryLedger();

		await expect(
			ledger.verify({ within: 20, quietFor: 20 }),
		).rejects.toBeInstanceOf(RangeError);
	});

	it("reserves a key before another concurrent emit can publish it", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		app.subscribe(ORDERS, CHARGE);

		const accepted = app.emit(ORDERS, ORDER);
		const rejected = app.emit(ORDERS, ORDER);

		await expect(rejected).rejects.toBeInstanceOf(ReusedKeyError);
		await accepted;
		expect(broker.publishedTo(ORDERS)).toHaveLength(1);
	});

	it("accepts the synthetic evidence fields in a caller codec's input representation", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const records = new JsonCodec({ allowPlainObjects: true });
		const app = ledger.instance({
			namespace: "ns",
			broker,
			codec: {
				decode: (bytes) => records.decode(bytes),
				encodeInto(value, destination) {
					if (
						value === null ||
						typeof value !== "object" ||
						!("ledgerKey" in value)
					) {
						throw new TypeError("Expected a ledger record");
					}
					return records.encodeInto(value, destination);
				},
			},
			clock: new SystemClock(),
		});
		const destination = app.subscribe(ORDERS, CHARGE);
		await start(app);
		await app.emit(ORDERS, ORDER, {
			payload: { ledgerTopic: ORDERS, ledgerKey: ORDER },
		});
		await deliverOrder(broker);
		ledger.observe(committed(destination));

		await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
	});

	it("rejects a reused topic key after confirmation", async () => {
		const ledger = new DeliveryLedger();
		const app = instance(ledger, new FakeBroker());
		app.subscribe(ORDERS, CHARGE);
		await app.emit(ORDERS, ORDER);

		await expect(app.emit(ORDERS, ORDER)).rejects.toBeInstanceOf(
			ReusedKeyError,
		);
	});

	it("rejects an unwatched topic before publication", async () => {
		const ledger = new DeliveryLedger();
		const app = instance(ledger, new FakeBroker());
		app.subscribe(ORDERS, CHARGE);

		await expect(app.emit(REFUNDS, ORDER)).rejects.toBeInstanceOf(
			UnwatchedTopicError,
		);
	});

	it.each(["refused", "rejected", "unknown"] as const)(
		"records the %s publish outcome separately",
		async (outcome) => {
			const failure = new Error(outcome);
			const ledger = new DeliveryLedger();
			const app = instance(
				ledger,
				rejectingBroker(new PublishOutcomeError(outcome, failure)),
			);
			app.subscribe(ORDERS, CHARGE);

			await expect(app.emit(ORDERS, ORDER)).rejects.toMatchObject({
				outcome,
				cause: failure,
			});

			expect(ledger.outcome(ORDERS, ORDER)).toBe(outcome);
			await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		},
	);

	it("uses the caller's classification while rethrowing the exact publish failure", async () => {
		const cause = new Error("custom refusal");
		const broker = rejectingBroker(new PublishOutcomeError("unknown", cause));
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		app.subscribe(ORDERS, CHARGE);
		let observed: unknown;
		const failure = await app
			.emit(ORDERS, ORDER, {
				classifyFailure(error) {
					observed = error;
					return "refused";
				},
			})
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(PublishOutcomeError);
		expect(failure).toMatchObject({ outcome: "unknown", cause });
		expect(observed).toBe(failure);
		expect(ledger.outcome(ORDERS, ORDER)).toBe("refused");
	});

	it("records unknown and preserves both failures when the caller's classifier throws", async () => {
		const broker = rejectingBroker(
			new PublishOutcomeError("rejected", new Error("capacity")),
		);
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		app.subscribe(ORDERS, CHARGE);
		const classification = new Error("classifier failed");
		let observed: unknown;
		const failure = await app
			.emit(ORDERS, ORDER, {
				classifyFailure(error) {
					observed = error;
					throw classification;
				},
			})
			.catch((error: unknown) => error);

		expect(observed).toBeInstanceOf(PublishOutcomeError);
		expect(failure).toBeInstanceOf(AggregateError);
		expect(failure).toMatchObject({
			cause: observed,
			errors: [observed, classification],
		});
		expect(ledger.outcome(ORDERS, ORDER)).toBe("unknown");
	});

	it("keeps a pending publish visible until it completes", async () => {
		const broker = new FakeBroker();
		const pending = Promise.withResolvers<void>();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, {
			publish: async () => {
				await pending.promise;
			},
			lifetime: broker.lifetime,
			prepare: broker.prepare.bind(broker),
			consume: broker.consume.bind(broker),
		});
		app.subscribe(ORDERS, CHARGE);
		const publishing = app.emit(ORDERS, ORDER);

		expect(ledger.outcome(ORDERS, ORDER)).toBe("pending");
		try {
			await expect(ledger.verify({ within: 0 })).rejects.toBeInstanceOf(
				LostEventsError,
			);
		} finally {
			pending.resolve();
			await publishing;
		}
		expect(ledger.outcome(ORDERS, ORDER)).toBe("confirmed");
	});

	it("requires every entitled effect when an unknown publish is observed in delivery", async () => {
		const broker = new FakeBroker();
		const lostReply = new Error("lost publish reply");
		const ledger = new DeliveryLedger();
		const app = instance(ledger, {
			async publish(topic, body) {
				await broker.publish(topic, body);
				throw lostReply;
			},
			lifetime: broker.lifetime,
			prepare: broker.prepare.bind(broker),
			consume: broker.consume.bind(broker),
		});
		const charge = app.subscribe(ORDERS, CHARGE);
		const audit = app.subscribe(ORDERS, "audit");
		await start(app);
		await expect(app.emit(ORDERS, ORDER)).rejects.toMatchObject({
			outcome: "unknown",
			cause: lostReply,
		});

		await deliverOrder(broker);
		ledger.observe(committed(charge));

		await expect(ledger.verify({ within: 0 })).rejects.toMatchObject(
			new LostEventsError(new Map([['"audit" on "orders" in "ns"', [ORDER]]])),
		);

		await deliverOrder(broker, route(ORDERS, "audit"));
		ledger.observe(committed(audit));
		await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		expect(ledger.outcome(ORDERS, ORDER)).toBe("unknown");
	});

	it("requires an observed effect even after the delivery was acknowledged", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		const charge = app.subscribe(ORDERS, CHARGE);
		await start(app);
		await app.emit(ORDERS, ORDER);

		await deliverOrder(broker);

		await expect(ledger.verify({ within: 0 })).rejects.toMatchObject(
			new LostEventsError(new Map([['"charge" on "orders" in "ns"', [ORDER]]])),
		);

		ledger.observe(committed(charge));

		await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		expect(ledger.counts(charge, ORDER)).toEqual({
			deliveries: 1,
			effects: 1,
			parking: 0,
		});
	});

	it("reads independently committed effects after a consumer restart", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const commits: LedgerObservation[] = [];
		const first = instance(ledger, broker);
		const handler: EventHandler = {
			async handle(event) {
				expect(event.payload).toEqual({
					ledgerTopic: ORDERS,
					ledgerKey: ORDER,
				});
				commits.push(committed(charge));
			},
		};
		const charge = first.subscribe(ORDERS, CHARGE, { handler });
		await start(first);
		await first.emit(ORDERS, ORDER);
		await deliverOrder(broker);
		await first.flume.stop();
		const successor = instance(ledger, broker);
		successor.subscribe(ORDERS, CHARGE);

		await start(successor);
		for (const receipt of commits) {
			ledger.observe(receipt);
			ledger.observe(receipt);
		}

		await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		expect(ledger.counts(charge, ORDER).effects).toBe(1);
	});

	it("reports distinct committed effects even for declared redelivery", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		const charge = app.subscribe(ORDERS, CHARGE);
		await app.emit(ORDERS, ORDER, { allowRedelivery: true });

		ledger.observe(committed(charge));
		ledger.observe(committed(charge, ORDER, "commit-2"));

		await expect(ledger.verify({ within: 0 })).rejects.toMatchObject({
			destination: charge,
			key: ORDER,
			reason: "multiple committed effects",
		});
	});

	it("catches a later duplicate inside the observation window", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		const charge = app.subscribe(ORDERS, CHARGE);
		await start(app);
		await app.emit(ORDERS, ORDER);
		await deliverOrder(broker);
		ledger.observe(committed(charge));

		const verifying = ledger.verify({ within: 100, quietFor: 40 });
		await deliverOrder(broker);

		await expect(verifying).rejects.toBeInstanceOf(LedgerEvidenceError);
	});

	it("keeps repeated deliveries and parking distinct under a declared fault", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		const charge = app.subscribe(ORDERS, CHARGE, {
			retry: new RetryPolicy({ maxAttempts: 1 }),
		});
		await start(app);
		await app.emit(ORDERS, ORDER, { allowRedelivery: true });
		const [{ body }] = broker.publishedTo(ORDERS);

		await broker.redeliver(route(), { id: "original", body, count: 2 });
		await broker.redeliver(route(), { id: "original", body, count: 3 });
		await expect(ledger.verify({ within: 0 })).rejects.toBeInstanceOf(
			LostEventsError,
		);
		observeParkedWrite(ledger, broker, charge);
		ledger.observe({
			kind: "parking",
			destination: charge,
			key: ORDER,
			recordId: "parked-2",
		});

		await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		expect(ledger.counts(charge, ORDER)).toEqual({
			deliveries: 2,
			effects: 0,
			parking: 2,
		});
		expect(broker.publishedTo(route().parkingTopic())).toHaveLength(2);
	});

	it("reports delivery to the wrong topic even when the key exists there", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const app = instance(ledger, broker);
		app.subscribe(ORDERS, CHARGE);
		const notify = app.subscribe(REFUNDS, "notify");
		await start(app);
		await app.emit(ORDERS, ORDER);
		await app.emit(REFUNDS, ORDER);

		await deliverOrder(broker, route(REFUNDS, "notify"));

		await expect(ledger.verify({ within: 0 })).rejects.toMatchObject({
			destination: notify,
			key: ORDER,
			reason: "misrouted from orders via refunds",
		});
	});

	it("keeps independent subscriptions and broadcast instances separately entitled", async () => {
		const ledger = new DeliveryLedger();
		const firstBroker = new FakeBroker("first");
		const secondBroker = new FakeBroker("second");
		const first = instance(ledger, firstBroker, "first");
		const second = instance(ledger, secondBroker, "second");
		const broadcast = { delivery: DeliveryMode.Broadcast };
		const charge = first.subscribe(ORDERS, CHARGE);
		const firstCopy = first.subscribe(ORDERS, "audit", broadcast);
		const secondCopy = second.subscribe(ORDERS, "audit", broadcast);
		await start(first);
		await start(second);
		await first.emit(ORDERS, ORDER);
		const [{ body }] = firstBroker.publishedTo(ORDERS);
		const audit = route(ORDERS, "audit", DeliveryMode.Broadcast);

		await deliverOrder(firstBroker);
		await deliverOrder(firstBroker, audit);
		ledger.observe(committed(charge));
		ledger.observe(committed(firstCopy));

		await expect(ledger.verify({ within: 0 })).rejects.toMatchObject(
			new LostEventsError(
				new Map([
					['"audit" on "orders" in "ns" at instance "second"', [ORDER]],
				]),
			),
		);

		await secondBroker.deliverFresh(audit, { id: "record-1", body });
		ledger.observe(committed(secondCopy));

		await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		expect(ledger.counts(firstCopy, ORDER).deliveries).toBe(1);
		expect(ledger.counts(secondCopy, ORDER).deliveries).toBe(1);
	});

	it("requires the broker instance identity for a broadcast destination", () => {
		const ledger = new DeliveryLedger();
		const app = instance(ledger, new FakeBroker());

		expect(() =>
			app.subscribe(ORDERS, "audit", { delivery: DeliveryMode.Broadcast }),
		).toThrow("explicit instanceId");
	});

	it("reports separately missing destinations with similar labels", async () => {
		const ledger = new DeliveryLedger();
		const app = instance(ledger, new FakeBroker(), "second");
		app.subscribe("orders at instance second", "audit");
		app.subscribe(ORDERS, "audit", { delivery: DeliveryMode.Broadcast });

		await app.emit("orders at instance second", "competing-lost");
		await app.emit(ORDERS, "broadcast-lost");

		await expect(ledger.verify({ within: 0 })).rejects.toMatchObject(
			new LostEventsError(
				new Map([
					[
						'"audit" on "orders at instance second" in "ns"',
						["competing-lost"],
					],
					[
						'"audit" on "orders" in "ns" at instance "second"',
						["broadcast-lost"],
					],
				]),
			),
		);
	});

	it("limits a new subscription's entitlement to events after enrollment", async () => {
		const ledger = new DeliveryLedger();
		const app = instance(ledger, new FakeBroker());
		const charge = app.subscribe(ORDERS, CHARGE);
		await app.emit(ORDERS, ORDER);
		const audit = app.subscribe(ORDERS, "audit");
		await app.emit(ORDERS, "order-2");

		ledger.observe(committed(charge));
		ledger.observe(committed(charge, "order-2"));
		ledger.observe(committed(audit, "order-2"));

		await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
	});

	it("counts only the broadcast destination whose broker retains the parked frame", async () => {
		const ledger = new DeliveryLedger();
		const good = new FakeBroker("first");
		const failing = new FakeBroker("second");
		const first = instance(ledger, good, "first");
		const second = instance(ledger, failing, "second");
		const broadcast = {
			delivery: DeliveryMode.Broadcast,
			retry: new RetryPolicy({ maxAttempts: 1 }),
		};
		const firstCopy = first.subscribe(ORDERS, CHARGE, broadcast);
		const secondCopy = second.subscribe(ORDERS, CHARGE, broadcast);
		await start(first);
		await start(second);
		await first.emit(ORDERS, ORDER);
		const [{ body }] = good.publishedTo(ORDERS);
		const sub = route(ORDERS, CHARGE, DeliveryMode.Broadcast);

		await deliverOrder(good, sub);
		ledger.observe(committed(firstCopy));
		await failing.redeliver(sub, { id: "record-1", body, count: 2 });
		observeParkedWrite(ledger, failing, secondCopy);

		await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		expect(ledger.counts(firstCopy, ORDER)).toEqual({
			deliveries: 1,
			effects: 1,
			parking: 0,
		});
		expect(ledger.counts(secondCopy, ORDER)).toEqual({
			deliveries: 1,
			effects: 0,
			parking: 1,
		});
	});

	it("rejects tail enrollment while a publish can still cross the boundary", async () => {
		const broker = new FakeBroker();
		const held = Promise.withResolvers<void>();
		const ledger = new DeliveryLedger();
		const publisher = instance(ledger, {
			publish: async (topic, body) => {
				await held.promise;
				await broker.publish(topic, body);
			},
			lifetime: broker.lifetime,
			prepare: broker.prepare.bind(broker),
			consume: broker.consume.bind(broker),
		});
		publisher.subscribe(ORDERS, CHARGE);
		const late = instance(ledger, broker);
		const emitting = publisher.emit(ORDERS, ORDER);

		try {
			expect(() => late.subscribe(ORDERS, "new")).toThrow(LedgerEvidenceError);
		} finally {
			held.resolve();
			await emitting;
		}
	});

	it("credits a redelivery and one receipt after the first consumer stops", async () => {
		const broker = new FakeBroker();
		const ledger = new DeliveryLedger();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const first = instance(ledger, broker);
		first.subscribe(ORDERS, CHARGE, {
			handler: {
				async handle() {
					entered.resolve();
					await release.promise;
					throw new Error("interrupted");
				},
			},
		});
		await start(first);
		await first.emit(ORDERS, ORDER, { allowRedelivery: true });
		const [{ body }] = broker.publishedTo(ORDERS);
		const oldDelivery = deliverOrder(broker);
		try {
			await entered.promise;
			await first.flume.stop();
			const successor = instance(ledger, broker);
			const receipts: LedgerObservation[] = [];
			const charge = successor.subscribe(ORDERS, CHARGE, {
				handler: {
					async handle() {
						receipts.push(committed(charge));
					},
				},
			});
			await start(successor);

			await broker.redeliver(route(), { id: "record-1", body, count: 2 });
			for (const receipt of receipts) ledger.observe(receipt);
			release.resolve();
			await expect(oldDelivery).rejects.toBeInstanceOf(
				SettlementUnconfirmedError,
			);

			await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
			expect(ledger.counts(charge, ORDER)).toEqual({
				deliveries: 2,
				effects: 1,
				parking: 0,
			});
		} finally {
			release.resolve();
			await Promise.allSettled([oldDelivery]);
		}
	});

	it("names a record lost by the deliberately lossy broker at the stop cut point", async () => {
		const network = new LossyNetwork();
		const ledger = new DeliveryLedger();
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const first = instance(ledger, network.broker("a"));
		const charge = first.subscribe(ORDERS, CHARGE, {
			handler: {
				async handle() {
					entered.resolve();
					await held.promise;
				},
			},
		});
		await start(first);
		try {
			await first.emit(ORDERS, ORDER);
			await entered.promise;
			await first.flume.stop();
			const successor = instance(ledger, network.broker("b"));
			successor.subscribe(ORDERS, CHARGE);

			await start(successor);

			await expect(ledger.verify({ within: 30 })).rejects.toMatchObject(
				new LostEventsError(
					new Map([['"charge" on "orders" in "ns"', [ORDER]]]),
				),
			);
			expect(ledger.counts(charge, ORDER)).toEqual({
				deliveries: 1,
				effects: 0,
				parking: 0,
			});
		} finally {
			held.resolve();
		}
	});
});
