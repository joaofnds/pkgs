import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	Broker,
	Bytes,
	Codec,
	DeadLetter,
	DeliveredMessage,
	DeliveryMode,
	Envelope,
	Flume,
	JsonCodec,
	PreparedConsumer,
	PublishOutcomeError,
	RetryPolicy,
	RunningConsumer,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { FakeBroker, FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { BroadcastIdentityError } from "../src/broadcast-identity-error";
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
import { UnquietLedgerError } from "../src/unquiet-ledger-error";
import { UnwatchedTopicError } from "../src/unwatched-topic-error";

const ORDERS = "orders";
const REFUNDS = "refunds";
const CHARGE = "charge";
const ORDER = "order-1";
const SECOND_ORDER = "order-2";
const codec = new JsonCodec();

abstract class ForwardingBroker implements Broker {
	constructor(protected readonly inner: FakeBroker) {}

	get lifetime() {
		return this.inner.lifetime;
	}

	abstract publish(topic: Topic, body: Bytes): Promise<void>;

	prepare(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(sub, deliver);
	}

	consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		return this.inner.consume(sub, deliver);
	}
}

class RefusingBroker extends ForwardingBroker {
	constructor(private readonly failure: PublishOutcomeError) {
		super(new FakeBroker());
	}

	publish(): Promise<void> {
		return Promise.reject(this.failure);
	}
}

class ReplyLosingBroker extends ForwardingBroker {
	constructor(
		inner: FakeBroker,
		private readonly lostReply: Error,
	) {
		super(inner);
	}

	async publish(topic: Topic, body: Bytes): Promise<void> {
		await this.inner.publish(topic, body);
		throw this.lostReply;
	}
}

class HeldBroker extends ForwardingBroker {
	private readonly gate = Promise.withResolvers<void>();

	async publish(topic: Topic, body: Bytes): Promise<void> {
		await this.gate.promise;
		await this.inner.publish(topic, body);
	}

	release(): void {
		this.gate.resolve();
	}
}

function ledgerRecordCodec(): Codec {
	const records = new JsonCodec({ allowPlainObjects: true });
	return {
		decode: (bytes) => records.decode(bytes),
		encodeInto(value, destination) {
			if (
				value === null ||
				typeof value !== "object" ||
				!("ledgerKey" in value)
			)
				throw new TypeError("Expected a ledger record");

			return records.encodeInto(value, destination);
		},
	};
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

function parked(
	destination: LedgerDestination,
	recordId = "parked-1",
): LedgerObservation {
	return { kind: "parking", destination, key: ORDER, recordId };
}

function deliverPublished(
	broker: FakeBroker,
	options: { sub?: Subscription; from?: string; index?: number } = {},
) {
	const sub = options.sub ?? route();
	const { body } = broker.publishedTo(options.from ?? sub.topic)[
		options.index ?? 0
	];

	return broker.deliverFresh(sub, { id: `record-${options.index ?? 0}`, body });
}

function parkedPayload(
	broker: FakeBroker,
	sub: Subscription,
	instance?: string,
) {
	const [{ body }] = broker.publishedTo(sub.parkingTopic(instance));

	return codec.decode(Envelope.parse(DeadLetter.parse(body).body).payload);
}

function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(error: unknown) => error,
	);
}

function missingAt(label: string, keys: string[]): LostEventsError {
	return new LostEventsError(new Map([[label, keys]]));
}

function unquietFor(quietFor: number) {
	return expect.objectContaining({
		constructor: UnquietLedgerError,
		quietFor,
	});
}

const CHARGE_LABEL = '"charge" on "orders" in "ns"';
const AUDIT_LABEL = '"audit" on "orders" in "ns"';

describe(DeliveryLedger, () => {
	let clock: FakeClock;
	let ledger: DeliveryLedger;
	let broker: FakeBroker;
	let running: Flume[];

	beforeEach(() => {
		clock = new FakeClock();
		ledger = new DeliveryLedger({ clock, random: new FakeRandom() });
		broker = new FakeBroker();
		running = [];
	});

	afterEach(async () => {
		await Promise.all(running.map((flume) => flume.stop()));
	});

	function instance(
		on: Broker = broker,
		instanceId?: string,
		withCodec: Codec = codec,
	): LedgerInstance {
		return ledger.instance({
			namespace: "ns",
			broker: on,
			codec: withCodec,
			instanceId,
		});
	}

	async function start(app: LedgerInstance): Promise<void> {
		running.push(app.flume);
		await app.flume.start();
	}

	describe("emit", () => {
		it("refuses a key another concurrent emit has reserved", async () => {
			const app = instance();
			app.subscribe(ORDERS, CHARGE);

			const [, second] = await Promise.allSettled([
				app.emit(ORDERS, ORDER),
				app.emit(ORDERS, ORDER),
			]);

			expect(second).toEqual({
				status: "rejected",
				reason: expect.any(ReusedKeyError),
			});
		});

		it("publishes a concurrently emitted key once", async () => {
			const app = instance();
			app.subscribe(ORDERS, CHARGE);

			await Promise.allSettled([
				app.emit(ORDERS, ORDER),
				app.emit(ORDERS, ORDER),
			]);

			expect(broker.publishedTo(ORDERS)).toHaveLength(1);
		});

		it("refuses a reused topic key after confirmation", async () => {
			const app = instance();
			app.subscribe(ORDERS, CHARGE);
			await app.emit(ORDERS, ORDER);

			const reused = app.emit(ORDERS, ORDER);

			await expect(reused).rejects.toBeInstanceOf(ReusedKeyError);
		});

		it("refuses an unwatched topic before publication", async () => {
			const app = instance();
			app.subscribe(ORDERS, CHARGE);

			const unwatched = app.emit(REFUNDS, ORDER);

			await expect(unwatched).rejects.toBeInstanceOf(UnwatchedTopicError);
			expect(broker.published).toHaveLength(0);
		});

		it("accepts the synthetic evidence fields in a caller codec's input representation", async () => {
			const app = instance(broker, undefined, ledgerRecordCodec());
			const charge = app.subscribe(ORDERS, CHARGE);
			await start(app);
			await app.emit(ORDERS, ORDER, {
				payload: { ledgerTopic: ORDERS, ledgerKey: ORDER },
			});
			await deliverPublished(broker);

			ledger.observe(committed(charge));

			await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		});
	});

	describe.each(["refused", "rejected", "unknown"] as const)(
		"when the broker reports a %s publish",
		(outcome) => {
			const cause = new Error(outcome);
			let emitted: Promise<void>;

			beforeEach(async () => {
				const app = instance(
					new RefusingBroker(new PublishOutcomeError(outcome, cause)),
				);
				app.subscribe(ORDERS, CHARGE);
				emitted = app.emit(ORDERS, ORDER);
				await Promise.allSettled([emitted]);
			});

			it("rethrows the publish failure", async () => {
				await expect(emitted).rejects.toBeInstanceOf(PublishOutcomeError);
				await expect(emitted).rejects.toMatchObject({ outcome, cause });
			});

			it("records the outcome", () => {
				expect(ledger.outcome(ORDERS, ORDER)).toBe(outcome);
			});

			it("expects no evidence for the event", async () => {
				await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
			});
		},
	);

	describe("when the caller classifies a publish failure", () => {
		const cause = new Error("custom refusal");
		let classified: unknown[];
		let emitted: Promise<void>;

		beforeEach(async () => {
			classified = [];
			const app = instance(
				new RefusingBroker(new PublishOutcomeError("unknown", cause)),
			);
			app.subscribe(ORDERS, CHARGE);
			emitted = app.emit(ORDERS, ORDER, {
				classifyFailure(error) {
					classified.push(error);
					return "refused";
				},
			});
			await Promise.allSettled([emitted]);
		});

		it("records the caller's classification", () => {
			expect(ledger.outcome(ORDERS, ORDER)).toBe("refused");
		});

		it("rethrows the exact publish failure", async () => {
			await expect(emitted).rejects.toBeInstanceOf(PublishOutcomeError);
			await expect(emitted).rejects.toMatchObject({
				outcome: "unknown",
				cause,
			});
		});

		it("hands the classifier the publish failure", async () => {
			const failure = await rejectionOf(emitted);

			expect(classified).toEqual([failure]);
		});
	});

	describe("when the caller's classifier throws", () => {
		const classification = new Error("classifier failed");
		let classified: unknown[];
		let emitted: Promise<void>;

		beforeEach(async () => {
			classified = [];
			const app = instance(
				new RefusingBroker(
					new PublishOutcomeError("rejected", new Error("capacity")),
				),
			);
			app.subscribe(ORDERS, CHARGE);
			emitted = app.emit(ORDERS, ORDER, {
				classifyFailure(error) {
					classified.push(error);
					throw classification;
				},
			});
			await Promise.allSettled([emitted]);
		});

		it("records the outcome as unknown", () => {
			expect(ledger.outcome(ORDERS, ORDER)).toBe("unknown");
		});

		it("hands the classifier the publish failure", () => {
			expect(classified).toEqual([expect.any(PublishOutcomeError)]);
		});

		it("rejects with both failures", async () => {
			const failure = await rejectionOf(emitted);

			expect(failure).toBeInstanceOf(AggregateError);
			expect(failure).toMatchObject({
				cause: classified[0],
				errors: [classified[0], classification],
			});
		});
	});

	describe("while a publish is pending", () => {
		let held: HeldBroker;
		let publishing: Promise<void>;

		beforeEach(() => {
			held = new HeldBroker(broker);
			const app = instance(held);
			app.subscribe(ORDERS, CHARGE);
			publishing = app.emit(ORDERS, ORDER);
		});

		afterEach(async () => {
			held.release();
			await publishing;
		});

		it("reports the publish as pending", () => {
			expect(ledger.outcome(ORDERS, ORDER)).toBe("pending");
		});

		it("counts the pending event as lost", async () => {
			await expect(ledger.verify({ within: 0 })).rejects.toMatchObject(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
		});

		it("refuses a tail enrollment the publish could still cross", () => {
			const late = instance();

			const enroll = () => late.subscribe(ORDERS, "new");

			expect(enroll).toThrow(LedgerEvidenceError);
		});

		it("records the publish confirmed once it completes", async () => {
			held.release();

			await publishing;

			expect(ledger.outcome(ORDERS, ORDER)).toBe("confirmed");
		});
	});

	describe("when an unknown publish reaches its subscribers", () => {
		const lostReply = new Error("lost publish reply");
		let audit: LedgerDestination;
		let emitted: Promise<void>;

		beforeEach(async () => {
			const app = instance(new ReplyLosingBroker(broker, lostReply));
			const charge = app.subscribe(ORDERS, CHARGE);
			audit = app.subscribe(ORDERS, "audit");
			await start(app);
			emitted = app.emit(ORDERS, ORDER);
			await Promise.allSettled([emitted]);
			await deliverPublished(broker);
			ledger.observe(committed(charge));
		});

		it("rejects the emit as an unknown outcome", async () => {
			await expect(emitted).rejects.toBeInstanceOf(PublishOutcomeError);
			await expect(emitted).rejects.toMatchObject({
				outcome: "unknown",
				cause: lostReply,
			});
		});

		it("names the subscriber whose effect is unobserved", async () => {
			await expect(ledger.verify({ within: 0 })).rejects.toMatchObject(
				missingAt(AUDIT_LABEL, [ORDER]),
			);
		});

		it("verifies once every subscriber's effect is observed", async () => {
			await deliverPublished(broker, { sub: route(ORDERS, "audit") });

			ledger.observe(committed(audit));

			await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		});

		it("keeps the publish outcome unknown", () => {
			expect(ledger.outcome(ORDERS, ORDER)).toBe("unknown");
		});
	});

	describe("after a delivery is acknowledged", () => {
		let charge: LedgerDestination;

		beforeEach(async () => {
			const app = instance();
			charge = app.subscribe(ORDERS, CHARGE);
			await start(app);
			await app.emit(ORDERS, ORDER);
			await deliverPublished(broker);
		});

		it("counts the event lost until its effect is observed", async () => {
			await expect(ledger.verify({ within: 0 })).rejects.toMatchObject(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
		});

		it("verifies once the effect is observed", async () => {
			ledger.observe(committed(charge));

			await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		});

		it("counts one delivery and one effect", () => {
			ledger.observe(committed(charge));

			expect(ledger.counts(charge, ORDER)).toEqual({
				deliveries: 1,
				effects: 1,
				parking: 0,
			});
		});
	});

	describe("across a consumer restart", () => {
		let charge: LedgerDestination;
		let payloads: unknown[];

		beforeEach(async () => {
			payloads = [];
			const receipts: LedgerObservation[] = [];
			const first = instance();
			charge = first.subscribe(ORDERS, CHARGE, {
				handler: {
					async handle(event) {
						payloads.push(event.payload);
						receipts.push(committed(charge));
					},
				},
			});
			await start(first);
			await first.emit(ORDERS, ORDER);
			await deliverPublished(broker);
			await first.flume.stop();
			const successor = instance();
			successor.subscribe(ORDERS, CHARGE);
			await start(successor);
			ledger.observe(receipts[0]);
			ledger.observe(receipts[0]);
		});

		it("hands the handler the ledger's synthetic payload", () => {
			expect(payloads).toEqual([{ ledgerTopic: ORDERS, ledgerKey: ORDER }]);
		});

		it("verifies an effect committed before the restart", async () => {
			await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		});

		it("counts a reread effect once", () => {
			expect(ledger.counts(charge, ORDER).effects).toBe(1);
		});
	});

	describe("when a consumer stops mid-delivery", () => {
		let release: PromiseWithResolvers<void>;
		let oldDelivery: Promise<unknown>;
		let charge: LedgerDestination;

		beforeEach(async () => {
			release = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const first = instance();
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
			oldDelivery = deliverPublished(broker);
			await entered.promise;
			await first.flume.stop();
			const successor = instance();
			charge = successor.subscribe(ORDERS, CHARGE, {
				handler: {
					async handle() {
						ledger.observe(committed(charge));
					},
				},
			});
			await start(successor);
			await broker.redeliver(route(), { id: "record-0", body, count: 2 });
		});

		afterEach(async () => {
			release.resolve();
			await Promise.allSettled([oldDelivery]);
		});

		it("verifies the successor's receipt", async () => {
			await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		});

		it("counts both deliveries and one effect", () => {
			expect(ledger.counts(charge, ORDER)).toEqual({
				deliveries: 2,
				effects: 1,
				parking: 0,
			});
		});
	});

	describe("under a declared fault", () => {
		let charge: LedgerDestination;

		beforeEach(async () => {
			const app = instance();
			charge = app.subscribe(ORDERS, CHARGE, {
				retry: new RetryPolicy({ maxAttempts: 1 }),
			});
			await start(app);
			await app.emit(ORDERS, ORDER, { allowRedelivery: true });
			const [{ body }] = broker.publishedTo(ORDERS);
			await broker.redeliver(route(), { id: "original", body, count: 2 });
			await broker.redeliver(route(), { id: "original", body, count: 3 });
		});

		it("parks the ledger's synthetic payload", () => {
			expect(parkedPayload(broker, route())).toEqual({
				ledgerTopic: ORDERS,
				ledgerKey: ORDER,
			});
		});

		it("counts the event lost until its parked records are observed", async () => {
			await expect(ledger.verify({ within: 0 })).rejects.toBeInstanceOf(
				LostEventsError,
			);
		});

		it("accepts two parked records for one event", async () => {
			ledger.observe(parked(charge));

			ledger.observe(parked(charge, "parked-2"));

			await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		});

		it("counts both deliveries and both parked records", () => {
			ledger.observe(parked(charge));

			ledger.observe(parked(charge, "parked-2"));

			expect(ledger.counts(charge, ORDER)).toEqual({
				deliveries: 2,
				effects: 0,
				parking: 2,
			});
		});

		it("still reports distinct committed effects", async () => {
			ledger.observe(committed(charge));

			ledger.observe(committed(charge, ORDER, "commit-2"));

			await expect(ledger.verify({ within: 0 })).rejects.toMatchObject({
				name: "LedgerEvidenceError",
				destination: charge,
				key: ORDER,
				reason: "multiple committed effects",
			});
		});
	});

	it("reports delivery to the wrong topic even when the key exists there", async () => {
		const app = instance();
		app.subscribe(ORDERS, CHARGE);
		const notify = app.subscribe(REFUNDS, "notify");
		await start(app);
		await app.emit(ORDERS, ORDER);
		await app.emit(REFUNDS, ORDER);

		await deliverPublished(broker, {
			sub: route(REFUNDS, "notify"),
			from: ORDERS,
		});

		await expect(ledger.verify({ within: 0 })).rejects.toMatchObject({
			name: "LedgerEvidenceError",
			destination: notify,
			key: ORDER,
			reason: "misrouted from orders via refunds",
		});
	});

	it("limits a new subscription's entitlement to events after enrollment", async () => {
		const app = instance();
		const charge = app.subscribe(ORDERS, CHARGE);
		await app.emit(ORDERS, ORDER);
		const audit = app.subscribe(ORDERS, "audit");
		await app.emit(ORDERS, SECOND_ORDER);

		ledger.observe(committed(charge));
		ledger.observe(committed(charge, SECOND_ORDER));
		ledger.observe(committed(audit, SECOND_ORDER));

		await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
	});

	it("refuses a broadcast destination without the broker instance identity", () => {
		const app = instance();

		const subscribe = () =>
			app.subscribe(ORDERS, "audit", { delivery: DeliveryMode.Broadcast });

		expect(subscribe).toThrow(BroadcastIdentityError);
		expect(subscribe).toThrow(
			expect.objectContaining({ topic: ORDERS, subscription: "audit" }),
		);
	});

	it("reports separately missing destinations with similar labels", async () => {
		const app = instance(broker, "second");
		app.subscribe("orders at instance second", "audit");
		app.subscribe(ORDERS, "audit", { delivery: DeliveryMode.Broadcast });
		await app.emit("orders at instance second", "competing-lost");
		await app.emit(ORDERS, "broadcast-lost");

		const verifying = ledger.verify({ within: 0 });

		await expect(verifying).rejects.toMatchObject(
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

	describe("with broadcast instances", () => {
		const audit = route(ORDERS, "audit", DeliveryMode.Broadcast);
		let firstBroker: FakeBroker;
		let secondBroker: FakeBroker;
		let firstCopy: LedgerDestination;
		let secondCopy: LedgerDestination;

		beforeEach(async () => {
			firstBroker = new FakeBroker("first");
			secondBroker = new FakeBroker("second");
			const first = instance(firstBroker, "first");
			const second = instance(secondBroker, "second");
			const broadcast = { delivery: DeliveryMode.Broadcast };
			const charge = first.subscribe(ORDERS, CHARGE);
			firstCopy = first.subscribe(ORDERS, "audit", broadcast);
			secondCopy = second.subscribe(ORDERS, "audit", broadcast);
			await start(first);
			await start(second);
			await first.emit(ORDERS, ORDER);
			await deliverPublished(firstBroker);
			await deliverPublished(firstBroker, { sub: audit });
			ledger.observe(committed(charge));
			ledger.observe(committed(firstCopy));
		});

		async function deliverSecondCopy(): Promise<void> {
			const [{ body }] = firstBroker.publishedTo(ORDERS);
			await secondBroker.deliverFresh(audit, { id: "record-0", body });
		}

		it("names the instance whose copy is unobserved", async () => {
			await expect(ledger.verify({ within: 0 })).rejects.toMatchObject(
				missingAt('"audit" on "orders" in "ns" at instance "second"', [ORDER]),
			);
		});

		it("verifies once every instance's copy is observed", async () => {
			await deliverSecondCopy();

			ledger.observe(committed(secondCopy));

			await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		});

		it("counts each instance's delivery separately", async () => {
			await deliverSecondCopy();

			ledger.observe(committed(secondCopy));

			expect([
				ledger.counts(firstCopy, ORDER).deliveries,
				ledger.counts(secondCopy, ORDER).deliveries,
			]).toEqual([1, 1]);
		});
	});

	describe("when one broadcast instance parks its copy", () => {
		const sub = route(ORDERS, CHARGE, DeliveryMode.Broadcast);
		let firstBroker: FakeBroker;
		let failing: FakeBroker;
		let firstCopy: LedgerDestination;
		let secondCopy: LedgerDestination;

		beforeEach(async () => {
			firstBroker = new FakeBroker("first");
			failing = new FakeBroker("second");
			const first = instance(firstBroker, "first");
			const second = instance(failing, "second");
			const broadcast = {
				delivery: DeliveryMode.Broadcast,
				retry: new RetryPolicy({ maxAttempts: 1 }),
			};
			firstCopy = first.subscribe(ORDERS, CHARGE, broadcast);
			secondCopy = second.subscribe(ORDERS, CHARGE, broadcast);
			await start(first);
			await start(second);
			await first.emit(ORDERS, ORDER);
			const [{ body }] = firstBroker.publishedTo(ORDERS);
			await deliverPublished(firstBroker, { sub });
			ledger.observe(committed(firstCopy));
			await failing.redeliver(sub, { id: "record-0", body, count: 2 });
			ledger.observe(parked(secondCopy));
		});

		it("parks the ledger's synthetic payload at that instance", () => {
			expect(parkedPayload(failing, sub, "second")).toEqual({
				ledgerTopic: ORDERS,
				ledgerKey: ORDER,
			});
		});

		it("verifies the handled copy and the parked copy", async () => {
			await expect(ledger.verify({ within: 0 })).resolves.toBeUndefined();
		});

		it("counts the parked record only at the instance that parked it", () => {
			expect([
				ledger.counts(firstCopy, ORDER),
				ledger.counts(secondCopy, ORDER),
			]).toEqual([
				{ deliveries: 1, effects: 1, parking: 0 },
				{ deliveries: 1, effects: 0, parking: 1 },
			]);
		});
	});

	describe("verify", () => {
		it.each([
			["a negative deadline", { within: -1 }],
			["a fractional deadline", { within: 0.5 }],
			["a negative quiet window", { within: 20, quietFor: -1 }],
		])("refuses %s", async (_, bounds) => {
			const verifying = ledger.verify(bounds);

			await expect(verifying).rejects.toBeInstanceOf(RangeError);
		});

		it("refuses a quiet window that leaves no time to observe completion", async () => {
			const verifying = ledger.verify({ within: 20, quietFor: 20 });

			await expect(verifying).rejects.toBeInstanceOf(RangeError);
		});

		describe("when an event awaits its effect", () => {
			let app: LedgerInstance;
			let charge: LedgerDestination;

			beforeEach(async () => {
				app = instance();
				charge = app.subscribe(ORDERS, CHARGE);
				await start(app);
				await app.emit(ORDERS, ORDER);
				await deliverPublished(broker);
			});

			it("resolves as soon as the effect is observed without a quiet window", async () => {
				const verifying = ledger.verify({ within: 50 });

				ledger.observe(committed(charge));

				expect(await verifying).toBeUndefined();
			});

			it("rejects at the deadline naming the missing event", async () => {
				const verifying = ledger.verify({ within: 50 });

				clock.advance(50);

				await expect(verifying).rejects.toMatchObject(
					missingAt(CHARGE_LABEL, [ORDER]),
				);
			});

			it("rejects at the deadline when the evidence has not stayed complete for the quiet window", async () => {
				const verifying = ledger.verify({ within: 60, quietFor: 40 });
				clock.advance(30);
				ledger.observe(committed(charge));

				clock.advance(30);

				await expect(verifying).rejects.toEqual(unquietFor(40));
			});

			it("resolves when the quiet window ends exactly at the deadline", async () => {
				const verifying = ledger.verify({ within: 60, quietFor: 40 });
				clock.advance(20);
				ledger.observe(committed(charge));

				clock.advance(40);

				await expect(verifying).resolves.toBeUndefined();
			});
		});

		describe("when the evidence is complete", () => {
			let app: LedgerInstance;
			let charge: LedgerDestination;

			beforeEach(async () => {
				app = instance();
				charge = app.subscribe(ORDERS, CHARGE);
				await start(app);
				await app.emit(ORDERS, ORDER);
				await deliverPublished(broker);
				ledger.observe(committed(charge));
			});

			it("resolves once the quiet window elapses", async () => {
				const verifying = ledger.verify({ within: 41, quietFor: 40 });

				clock.advance(41);

				await expect(verifying).resolves.toBeUndefined();
			});

			it("restarts the quiet window when a new emission arrives", async () => {
				const verifying = ledger.verify({ within: 60, quietFor: 40 });
				clock.advance(30);
				await app.emit(ORDERS, SECOND_ORDER);
				await deliverPublished(broker, { index: 1 });
				ledger.observe(committed(charge, SECOND_ORDER));

				clock.advance(30);

				await expect(verifying).rejects.toEqual(unquietFor(40));
			});

			it("rejects a duplicate delivered inside the quiet window before the deadline", async () => {
				const verifying = ledger.verify({ within: 100, quietFor: 40 });

				await deliverPublished(broker);
				clock.advance(99);

				await expect(verifying).rejects.toBeInstanceOf(LedgerEvidenceError);
			});
		});
	});

	describe("on the deliberately lossy network", () => {
		let network: LossyNetwork;
		let entered: PromiseWithResolvers<void>;
		let held: PromiseWithResolvers<void>;
		let first: LedgerInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			network = new LossyNetwork(clock);
			entered = Promise.withResolvers<void>();
			held = Promise.withResolvers<void>();
			first = instance(network.broker("a"));
			charge = first.subscribe(ORDERS, CHARGE, {
				handler: {
					async handle() {
						entered.resolve();
						await held.promise;
					},
				},
			});
			await start(first);
			await first.emit(ORDERS, ORDER);
		});

		afterEach(() => {
			held.resolve();
		});

		it("delivers nothing until the clock advances", () => {
			expect(ledger.counts(charge, ORDER).deliveries).toBe(0);
		});

		it("delivers once the clock advances", () => {
			clock.advance(0);

			expect(ledger.counts(charge, ORDER).deliveries).toBe(1);
		});

		describe("when the consumer stops holding a delivery", () => {
			beforeEach(async () => {
				clock.advance(0);
				await entered.promise;
				await first.flume.stop();
				const successor = instance(network.broker("b"));
				successor.subscribe(ORDERS, CHARGE);
				await start(successor);
			});

			it("names the record lost at the stop cut point", async () => {
				const verifying = ledger.verify({ within: 30 });

				clock.advance(30);

				await expect(verifying).rejects.toMatchObject(
					missingAt(CHARGE_LABEL, [ORDER]),
				);
			});

			it("counts the one delivery the stopped consumer took", () => {
				expect(ledger.counts(charge, ORDER)).toEqual({
					deliveries: 1,
					effects: 0,
					parking: 0,
				});
			});
		});
	});
});
