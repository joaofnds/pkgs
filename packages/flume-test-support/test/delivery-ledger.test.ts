import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	Broker,
	Codec,
	DeliveryMode,
	EventId,
	Flume,
	JsonCodec,
	PermanentFailure,
	PublishRefusedError,
	PublishRejectedError,
	PublishUnknownError,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import {
	DEFAULT_LEASE_MS,
	DeadLetter,
	Envelope,
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import {
	DeliveryLedger,
	LedgerInstance,
	LedgerObservation,
} from "../src/delivery-ledger";
import { LedgerDestination } from "../src/ledger-destination";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LostEventsError } from "../src/lost-events-error";
import { overridingSettlements } from "../src/overriding-settlements";
import { ReusedKeyError } from "../src/reused-key-error";
import { tappedBroker } from "../src/tapped-broker";
import { UnquietLedgerError } from "../src/unquiet-ledger-error";
import { UnresolvedEnrollmentError } from "../src/unresolved-enrollment-error";
import { UnwatchedTopicError } from "../src/unwatched-topic-error";
import { AckOnReceiptBroker } from "./ack-on-receipt-broker";
import { anError } from "./an-error";
import { emitPastDeadline } from "./emit-past-deadline";
import { ForgettingBroker } from "./forgetting-broker";
import { HeldBroker } from "./held-broker";
import { HeldStoredEvents, StoredEventsHold } from "./held-stored-events";
import { landHeldPublish } from "./land-held-publish";
import { ledgerRecordCodec } from "./ledger-record-codec";
import { microtasksDrained } from "./microtasks-drained";
import { microtasksPassed } from "./microtasks-passed";
import { RefusingBroker } from "./refusing-broker";
import { rejectionOf } from "./rejection-of";
import { RelabellingBroker } from "./relabelling-broker";
import { ReplyLosingBroker } from "./reply-losing-broker";
import { runOnClock } from "./run-on-clock";
import { ServerStoredEvents } from "./server-stored-events";
import { StoringReplyLosingBroker } from "./storing-reply-losing-broker";
import { StubStoredEvents } from "./stub-stored-events";

const STOP_CUTOFF_MS = 29_000;
const ORDERS = "orders";
const REFUNDS = "refunds";
const CHARGE = "charge";
const ORDER = "order-1";
const SECOND_ORDER = "order-2";
const codec = new JsonCodec();

function route(
	topic = ORDERS,
	name = CHARGE,
	delivery: DeliveryMode = DeliveryMode.Competing,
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

interface TestInstance extends LedgerInstance {
	readonly broker: FakeBroker;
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

function parkedPayload(server: FakeServer, sub: Subscription) {
	const [{ body }] = server.publishedTo(sub.parkingAddress());

	return codec.decode(Envelope.parse(DeadLetter.parse(body).body).payload);
}

function missingAt(label: string, keys: string[]): LostEventsError {
	return anError(LostEventsError, { missing: new Map([[label, keys]]) });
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
	let server: FakeServer;
	let running: Flume[];

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer();
		ledger = new DeliveryLedger({
			clock,
			random: new FakeRandom(),
			storedEvents: new ServerStoredEvents(server),
		});
		running = [];
	});

	afterEach(async () => {
		await runOnClock(clock, Promise.all(running.map((flume) => flume.stop())));
	});

	function instance(
		options: {
			wrap?: (inner: FakeBroker) => Broker;
			codec?: Codec;
			on?: FakeServer;
		} = {},
	): TestInstance {
		const { wrap = (inner) => inner, on = server } = options;
		const app = ledger.instance({
			namespace: "ns",
			broker: (flume) => wrap(on.connect(flume)),
			codec: options.codec ?? codec,
		});
		app.flume.topic(ORDERS);
		app.flume.topic(REFUNDS);
		return { ...app, broker: on.broker(app.flume.instanceId) };
	}

	async function start(app: LedgerInstance): Promise<void> {
		running.push(app.flume);
		await app.flume.start();
	}

	it("shows the memory use the broker reports in an instance's status", async () => {
		const app = instance();
		app.broker.memory = { usedBytes: 10, maxBytes: 100 };
		await start(app);

		expect(app.flume.status().memory).toEqual({ usedBytes: 10, maxBytes: 100 });
	});

	describe("emit", () => {
		it("refuses a key another concurrent emit has reserved", async () => {
			const app = instance();
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);

			const [, second] = await Promise.allSettled([
				app.emit({ topic: ORDERS, key: ORDER }),
				app.emit({ topic: ORDERS, key: ORDER }),
			]);

			expect(second).toEqual({
				status: "rejected",
				reason: expect.any(ReusedKeyError),
			});
		});

		it("publishes a concurrently emitted key once", async () => {
			const app = instance();
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);

			await Promise.allSettled([
				app.emit({ topic: ORDERS, key: ORDER }),
				app.emit({ topic: ORDERS, key: ORDER }),
			]);

			expect(server.publishedTo(ORDERS)).toHaveLength(1);
		});

		it("refuses a reused topic key after confirmation", async () => {
			const app = instance();
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			await app.emit({ topic: ORDERS, key: ORDER });

			const reused = app.emit({ topic: ORDERS, key: ORDER });

			expect(await rejectionOf(reused)).toEqual(
				anError(ReusedKeyError, { topic: ORDERS, key: ORDER }),
			);
		});

		it("refuses an unwatched topic before publication", async () => {
			const app = instance();
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);

			const unwatched = app.emit({ topic: REFUNDS, key: ORDER });

			expect(await rejectionOf(unwatched)).toEqual(
				anError(UnwatchedTopicError, { topic: REFUNDS }),
			);
			expect(server.published).toHaveLength(0);
		});

		it("accepts the synthetic evidence fields in a caller codec's input representation", async () => {
			const app = instance({ codec: ledgerRecordCodec() });
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			await app.emit(
				{ topic: ORDERS, key: ORDER },
				{
					payload: { ledgerTopic: ORDERS, ledgerKey: ORDER },
				},
			);
			await app.broker.idle();

			ledger.observe(committed(charge));

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});
	});

	describe.each([
		[
			"refused",
			(eventId: EventId) => new PublishRefusedError("disconnected", eventId),
			anError(PublishRefusedError, { reason: "disconnected" }),
		],
		[
			"rejected",
			(eventId: EventId) => new PublishRejectedError("not-declared", eventId),
			anError(PublishRejectedError, { reason: "not-declared" }),
		],
		[
			"unknown",
			(eventId: EventId) => new PublishUnknownError("deadline", eventId),
			anError(PublishUnknownError, { reason: "deadline" }),
		],
	] as const)(
		"when the broker reports a %s publish",
		(outcome, failure, rethrown) => {
			let emitted: Promise<void>;

			beforeEach(async () => {
				const app = instance({
					wrap: (inner) => new RefusingBroker(inner, failure),
				});
				app.subscribe({ topic: ORDERS, name: CHARGE });
				await start(app);
				emitted = app.emit({ topic: ORDERS, key: ORDER });
				await Promise.allSettled([emitted]);
			});

			it("rethrows the publish failure", async () => {
				expect(await rejectionOf(emitted)).toEqual(rethrown);
			});

			it("records the outcome", () => {
				expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe(outcome);
			});

			it("expects no evidence for the event", async () => {
				expect(await ledger.verify({ within: 0 })).toBeUndefined();
			});
		},
	);

	describe("when the caller classifies a publish failure", () => {
		const cause = new Error("custom refusal");
		let classified: unknown[];
		let emitted: Promise<void>;

		beforeEach(async () => {
			classified = [];
			const app = instance({
				wrap: (inner) =>
					new RefusingBroker(
						inner,
						(eventId) =>
							new PublishUnknownError("unclassified", eventId, cause),
					),
			});
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			emitted = app.emit(
				{ topic: ORDERS, key: ORDER },
				{
					classifyFailure(error) {
						classified.push(error);
						return "refused";
					},
				},
			);
			await Promise.allSettled([emitted]);
		});

		it("records the caller's classification", () => {
			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("refused");
		});

		it("rethrows the exact publish failure", async () => {
			expect(await rejectionOf(emitted)).toEqual(
				expect.objectContaining({
					constructor: PublishUnknownError,
					reason: "unclassified",
					cause,
				}),
			);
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
			const app = instance({
				wrap: (inner) =>
					new RefusingBroker(
						inner,
						(eventId) => new PublishRejectedError("not-declared", eventId),
					),
			});
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			emitted = app.emit(
				{ topic: ORDERS, key: ORDER },
				{
					classifyFailure(error) {
						classified.push(error);
						throw classification;
					},
				},
			);
			await Promise.allSettled([emitted]);
		});

		it("records the outcome as unknown", () => {
			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("unknown");
		});

		it("hands the classifier the publish failure", () => {
			expect(classified).toEqual([expect.any(PublishRejectedError)]);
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

	describe("when the broker read of an unknown publish fails", () => {
		const unread = new Error("broker unreachable");
		let emitted: Promise<void>;

		beforeEach(async () => {
			const storedEvents = new StubStoredEvents();
			storedEvents.failReadsWith(unread);
			ledger = new DeliveryLedger({
				clock,
				random: new FakeRandom(),
				storedEvents,
			});
			const app = instance({
				wrap: (inner) =>
					new RefusingBroker(
						inner,
						(eventId) => new PublishUnknownError("deadline", eventId),
					),
			});
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			emitted = app.emit({ topic: ORDERS, key: ORDER });
			await Promise.allSettled([emitted]);
		});

		it("records the outcome as unknown", () => {
			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("unknown");
		});

		it("rejects with the publish failure and the read's", async () => {
			const failure = await rejectionOf(emitted);

			expect(failure).toBeInstanceOf(AggregateError);
			expect(failure).toMatchObject({
				cause: anError(PublishUnknownError, { reason: "deadline" }),
				errors: [anError(PublishUnknownError, { reason: "deadline" }), unread],
			});
		});
	});

	describe("while the broker read of an unknown publish is in flight", () => {
		let read: StoredEventsHold;
		let emitted: Promise<void>;

		beforeEach(async () => {
			const storedEvents = new HeldStoredEvents(new ServerStoredEvents(server));
			read = storedEvents.hold();
			ledger = new DeliveryLedger({
				clock,
				random: new FakeRandom(),
				storedEvents,
			});
			const app = instance({
				wrap: (inner) =>
					new StoringReplyLosingBroker(
						inner,
						server,
						new Error("lost publish reply"),
					),
			});
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			emitted = app.emit({ topic: ORDERS, key: ORDER });
			await read.reading;
		});

		afterEach(async () => {
			read.release();
			await Promise.allSettled([emitted]);
		});

		it("counts the event as lost", async () => {
			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
		});
	});

	describe("while a publish is pending", () => {
		let held: HeldBroker;
		let publishing: Promise<void>;

		beforeEach(async () => {
			const app = instance({
				wrap: (inner) => {
					held = new HeldBroker(inner);
					return held;
				},
			});
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			publishing = app.emit({ topic: ORDERS, key: ORDER });
		});

		afterEach(async () => {
			held.release();
			await publishing;
		});

		it("reports the publish as pending", () => {
			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("pending");
		});

		it("counts the pending event as lost", async () => {
			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
		});

		it("refuses a tail enrollment the publish could still cross", () => {
			const late = instance();

			const enroll = () => late.subscribe({ topic: ORDERS, name: "new" });

			expect(enroll).toThrow(
				anError(UnresolvedEnrollmentError, {
					destination: { topic: ORDERS, namespace: "ns", subscription: "new" },
				}),
			);
		});

		it("records the publish confirmed once it completes", async () => {
			held.release();

			await publishing;

			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("confirmed");
		});
	});

	describe("when an unknown publish reaches its subscribers", () => {
		const lostReply = new Error("lost publish reply");
		let audit: LedgerDestination;
		let emitted: Promise<void>;

		beforeEach(async () => {
			const app = instance({
				wrap: (inner) => new ReplyLosingBroker(inner, lostReply),
			});
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			audit = app.subscribe({ topic: ORDERS, name: "audit" });
			await start(app);
			emitted = app.emit({ topic: ORDERS, key: ORDER });
			await Promise.allSettled([emitted]);
			await app.broker.idle();
			ledger.observe(committed(charge));
		});

		it("rejects the emit as an unknown outcome", async () => {
			expect(await rejectionOf(emitted)).toEqual(
				expect.objectContaining({
					constructor: PublishUnknownError,
					reason: "unclassified",
					cause: lostReply,
				}),
			);
		});

		it("names the subscriber whose effect is unobserved", async () => {
			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(AUDIT_LABEL, [ORDER]),
			);
		});

		it("verifies once every subscriber's effect is observed", async () => {
			ledger.observe(committed(audit));

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("records the publish as found once a broker read finds its event", () => {
			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("found");
		});
	});

	describe("when an unknown publish is stored and then lost", () => {
		beforeEach(async () => {
			const app = instance({
				wrap: (inner) =>
					new StoringReplyLosingBroker(
						inner,
						server,
						new Error("lost publish reply"),
					),
			});
			app.subscribe({ topic: ORDERS, name: CHARGE });
			app.subscribe({ topic: ORDERS, name: "audit" });
			await start(app);
			await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
		});

		it("names every subscriber the stored event never reached", async () => {
			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LostEventsError, {
					missing: new Map([
						[CHARGE_LABEL, [ORDER]],
						[AUDIT_LABEL, [ORDER]],
					]),
				}),
			);
		});
	});

	describe("when an unknown publish reached its subscribers and the broker holds it no longer", () => {
		let app: TestInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			ledger = new DeliveryLedger({
				clock,
				random: new FakeRandom(),
				storedEvents: new StubStoredEvents(),
			});
			app = instance({
				wrap: (inner) =>
					new ReplyLosingBroker(inner, new Error("lost publish reply")),
			});
			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			app.subscribe({ topic: ORDERS, name: "audit" });
			await start(app);
		});

		it("names the subscriber whose effect is unobserved", async () => {
			await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
			await app.broker.idle();
			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(AUDIT_LABEL, [ORDER]),
			);
		});

		it("expects no evidence from the other subscriber when a fault could lose the event", async () => {
			await ledger.duringFault({ losesUnconfirmed: true }, async () => {
				await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
			});
			await app.broker.idle();
			ledger.observe(committed(charge));

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("expects no evidence from the other subscriber when a fault that began before the emit settled could lose the event", async () => {
			const emitting = app.emit({ topic: ORDERS, key: ORDER });
			await ledger.duringFault({ losesUnconfirmed: true }, async () => {
				await rejectionOf(emitting);
			});
			await app.broker.idle();
			ledger.observe(committed(charge));

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("names the subscriber whose effect is unobserved when the fault that began before the emit settled loses nothing", async () => {
			const emitting = app.emit({ topic: ORDERS, key: ORDER });
			await ledger.duringFault({}, async () => {
				await rejectionOf(emitting);
			});
			await app.broker.idle();
			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(AUDIT_LABEL, [ORDER]),
			);
		});

		it("names the subscriber whose effect is unobserved when the emit started in a fault that loses nothing", async () => {
			await ledger.duringFault({}, async () => {
				await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
			});
			await app.broker.idle();
			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(AUDIT_LABEL, [ORDER]),
			);
		});

		it("names the subscriber whose effect is unobserved when the emit started after the fault that could lose it", async () => {
			await ledger.duringFault({ losesUnconfirmed: true }, async () => {});
			await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
			await app.broker.idle();
			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(AUDIT_LABEL, [ORDER]),
			);
		});
	});

	describe("when an unknown publish lands while the broker read runs", () => {
		it.each([{ losesUnconfirmed: false }, { losesUnconfirmed: true }])(
			"records the publish as found, under a fault with %o",
			async (fault) => {
				const storedEvents = new HeldStoredEvents(
					new ServerStoredEvents(server),
				);
				const read = storedEvents.hold();
				ledger = new DeliveryLedger({
					clock,
					random: new FakeRandom(),
					storedEvents,
				});
				const app = instance();
				app.subscribe({ topic: ORDERS, name: CHARGE });
				await start(app);
				const emitted = await ledger.duringFault(fault, () =>
					emitPastDeadline(app, { topic: ORDERS, key: ORDER }, clock),
				);
				await read.reading;
				await landHeldPublish(app.broker);
				read.release();

				await rejectionOf(emitted.settled);

				expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("found");
			},
		);
	});

	describe("when an unknown publish lands as a broker read answers that it found nothing", () => {
		it.each([0, 1, 2, 3, 4, 5, 6])(
			"records the publish as found, %i microtasks after the answer",
			async (microtasks) => {
				const storedEvents = new HeldStoredEvents(
					new ServerStoredEvents(server),
				);
				const read = storedEvents.hold();
				ledger = new DeliveryLedger({
					clock,
					random: new FakeRandom(),
					storedEvents,
				});
				const app = instance();
				app.subscribe({ topic: ORDERS, name: CHARGE });
				await start(app);
				const emitted = await emitPastDeadline(
					app,
					{ topic: ORDERS, key: ORDER },
					clock,
				);
				await read.reading;

				read.release();
				await microtasksPassed(microtasks);
				await landHeldPublish(app.broker);
				await rejectionOf(emitted.settled);

				expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("found");
			},
		);
	});

	describe("when an unknown publish lands after a broker read that found nothing", () => {
		let app: TestInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			app = instance();
			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			app.subscribe({ topic: ORDERS, name: "audit" });
			await start(app);
			const emitted = await emitPastDeadline(
				app,
				{ topic: ORDERS, key: ORDER },
				clock,
			);
			await rejectionOf(emitted.settled);
			await landHeldPublish(app.broker);
		});

		it("names the subscriber whose effect is unobserved", async () => {
			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(AUDIT_LABEL, [ORDER]),
			);
		});

		it("records the publish as found", () => {
			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("found");
		});
	});

	describe("when the broker lost a confirmed publish no subscription received", () => {
		it("still counts the event as lost at the deadline", async () => {
			const app = instance({ wrap: (inner) => new ForgettingBroker(inner) });
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			await app.emit({ topic: ORDERS, key: ORDER });
			const verifying = ledger.verify({ within: 50 });
			await microtasksDrained();

			clock.advance(50);

			expect(await rejectionOf(verifying)).toEqual(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
		});
	});

	describe("when a broker read found nothing of an unknown publish no subscription received", () => {
		let storedEvents: StubStoredEvents;
		let charge: LedgerDestination;

		beforeEach(async () => {
			storedEvents = new StubStoredEvents();
			ledger = new DeliveryLedger({
				clock,
				random: new FakeRandom(),
				storedEvents,
			});
			const app = instance({
				wrap: (inner) =>
					new RefusingBroker(
						inner,
						(eventId) => new PublishUnknownError("deadline", eventId),
					),
			});
			app.subscribe({ topic: REFUNDS, name: "refund" });
			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			app.subscribe({ topic: ORDERS, name: "audit" });
			await start(app);
			await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));
		});

		it("names every subscriber the event never reached once the verification finds it stored", async () => {
			storedEvents.findEveryEvent();
			const verifying = ledger.verify({ within: 50 });
			await microtasksDrained();

			clock.advance(50);

			expect(await rejectionOf(verifying)).toEqual(
				anError(LostEventsError, {
					missing: new Map([
						[CHARGE_LABEL, [ORDER]],
						[AUDIT_LABEL, [ORDER]],
					]),
				}),
			);
		});

		it("expects no evidence for the event when the verification finds nothing either", async () => {
			expect(await ledger.verify({ within: 50 })).toBeUndefined();
		});

		it("fails the verification when it cannot read the broker again", async () => {
			const unread = new Error("broker unreachable");
			storedEvents.failReadsWith(unread);

			expect(await rejectionOf(ledger.verify({ within: 50 }))).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "unsettled-outcome",
					cause: unread,
				}),
			);
		});
	});

	describe("when an unknown publish a fault could lose lands after a broker read that found nothing", () => {
		let storedEvents: HeldStoredEvents;
		let app: TestInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			storedEvents = new HeldStoredEvents(new ServerStoredEvents(server));
			ledger = new DeliveryLedger({
				clock,
				random: new FakeRandom(),
				storedEvents,
			});
			app = instance();
			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			const emitted = await ledger.duringFault({ losesUnconfirmed: true }, () =>
				emitPastDeadline(app, { topic: ORDERS, key: ORDER }, clock),
			);
			await rejectionOf(emitted.settled);
		});

		it("counts the event as lost until the broker is read again", async () => {
			const read = storedEvents.hold();
			await landHeldPublish(app.broker);
			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
			read.release();
		});

		it("ends a waiting verification once the broker is read again", async () => {
			const read = storedEvents.hold();
			await landHeldPublish(app.broker);
			ledger.observe(committed(charge));
			const verified = ledger.verify({ within: 1_000 });

			read.release();

			expect(await verified).toBeUndefined();
		});

		it("records the publish as found", async () => {
			await landHeldPublish(app.broker);

			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("found");
		});
	});

	describe("when the broker read after an unknown publish a fault could lose landed fails", () => {
		it("fails the verification with the read's failure", async () => {
			const unread = new Error("broker unreachable");
			const storedEvents = new StubStoredEvents();
			ledger = new DeliveryLedger({
				clock,
				random: new FakeRandom(),
				storedEvents,
			});
			const app = instance();
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			const emitted = await ledger.duringFault({ losesUnconfirmed: true }, () =>
				emitPastDeadline(app, { topic: ORDERS, key: ORDER }, clock),
			);
			await rejectionOf(emitted.settled);
			storedEvents.failReadsWith(unread);

			await landHeldPublish(app.broker);

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LedgerEvidenceError, {
					key: ORDER,
					problem: "unsettled-outcome",
					cause: unread,
				}),
			);
		});
	});

	describe("after a delivery is acknowledged", () => {
		let charge: LedgerDestination;

		beforeEach(async () => {
			const app = instance();
			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			await app.emit({ topic: ORDERS, key: ORDER });
			await app.broker.idle();
		});

		it("counts the event lost until its effect is observed", async () => {
			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
		});

		it("verifies once the effect is observed", async () => {
			ledger.observe(committed(charge));

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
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
			charge = first.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					handler: {
						async handle(event) {
							payloads.push(event.payload);
							receipts.push(committed(charge));
						},
					},
				},
			);
			await start(first);
			await first.emit({ topic: ORDERS, key: ORDER });
			await first.broker.idle();
			await first.flume.stop();
			const successor = instance();
			successor.subscribe({ topic: ORDERS, name: CHARGE });
			await start(successor);
			ledger.observe(receipts[0]);
			ledger.observe(receipts[0]);
		});

		it("hands the handler the ledger's synthetic payload", () => {
			expect(payloads).toEqual([{ ledgerTopic: ORDERS, ledgerKey: ORDER }]);
		});

		it("verifies an effect committed before the restart", async () => {
			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("counts a reread effect once", () => {
			expect(ledger.counts(charge, ORDER).effects).toBe(1);
		});
	});

	describe("when a consumer stops mid-delivery", () => {
		let release: PromiseWithResolvers<void>;
		let first: TestInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			release = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			first = instance();
			first.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					handler: {
						async handle() {
							entered.resolve();
							await release.promise;
							throw new Error("interrupted");
						},
					},
				},
			);
			await start(first);
			await first.emit({ topic: ORDERS, key: ORDER });
			await entered.promise;
			await ledger.duringFault({}, async () => {
				const stopping = first.flume.stop();
				clock.advance(STOP_CUTOFF_MS);
				await stopping;
			});
			const successor = instance();
			const observed = Promise.withResolvers<void>();
			charge = successor.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					handler: {
						async handle() {
							ledger.observe(committed(charge));
							observed.resolve();
						},
					},
				},
			);
			await start(successor);
			await observed.promise;
		});

		afterEach(async () => {
			release.resolve();
			await first.broker.idle();
		});

		it("keeps the publish confirmed when the event is delivered again", () => {
			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("confirmed");
		});

		it("verifies the successor's receipt", async () => {
			expect(await ledger.verify({ within: 0 })).toBeUndefined();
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
			charge = app.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					retry: new RetryPolicy({ maxAttempts: 1 }),
				},
			);
			await start(app);
			app.broker.failAcksWith(new Error("acknowledgement lost"));
			await ledger.duringFault({}, async () => {
				await app.emit({ topic: ORDERS, key: ORDER });
				await microtasksDrained();
			});
			clock.advance(DEFAULT_LEASE_MS);
			await microtasksDrained();
			clock.advance(DEFAULT_LEASE_MS);
			await microtasksDrained();
		});

		it("parks the ledger's synthetic payload", () => {
			expect(parkedPayload(server, route())).toEqual({
				ledgerTopic: ORDERS,
				ledgerKey: ORDER,
			});
		});

		it("counts the event lost until its parked records are observed", async () => {
			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(CHARGE_LABEL, [ORDER]),
			);
		});

		it("accepts two parked records for one event", async () => {
			ledger.observe(parked(charge));

			ledger.observe(parked(charge, "parked-2"));

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("counts the handled delivery, the redelivery its park settled and both parked records", () => {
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

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "multiple-effects",
				}),
			);
		});
	});

	describe("when an event comes again", () => {
		let app: TestInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			app = instance();
			charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
		});

		async function emitted(): Promise<void> {
			await app.emit({ topic: ORDERS, key: ORDER });
			await microtasksDrained();
			ledger.observe(committed(charge));
		}

		async function deliveredAgain(): Promise<void> {
			void deliverPublished(app.broker);
			await microtasksDrained();
		}

		function repeated() {
			return anError(LedgerEvidenceError, {
				destination: charge,
				key: ORDER,
				problem: "repeated-delivery",
			});
		}

		it("reports a repeat of a delivery the broker settled before the fault", async () => {
			await emitted();
			await ledger.duringFault({}, async () => {});

			await deliveredAgain();

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				repeated(),
			);
		});

		it("accepts a repeat of an event whose settlement at that destination the broker lost in the fault", async () => {
			await emitted();
			await ledger.duringFault(
				{
					holdsSettled: ({ subscription }, key) =>
						subscription !== CHARGE || key !== ORDER,
				},
				async () => {},
			);

			await deliveredAgain();

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("reports a repeat of a delivery parked before the fault", async () => {
			await app.flume.stop();
			const parking = instance();
			charge = parking.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					handler: {
						async handle() {
							throw new PermanentFailure("no such card");
						},
					},
				},
			);
			await start(parking);
			await parking.emit({ topic: ORDERS, key: ORDER });
			await parking.broker.idle();
			await ledger.duringFault({}, async () => {});

			await deliverPublished(parking.broker);

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				repeated(),
			);
		});

		it("accepts one repeat of a delivery unsettled as the fault began", async () => {
			app.broker.failAcksWith(new Error("acknowledgement lost"));
			await emitted();
			await ledger.duringFault({}, async () => {});

			await deliveredAgain();

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("accepts one repeat of a delivery unsettled as the fault began that the broker settled while it ran", async () => {
			await app.flume.stop();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const holding = instance();
			charge = holding.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					handler: {
						async handle() {
							entered.resolve();
							await release.promise;
						},
					},
				},
			);
			await start(holding);
			await holding.emit({ topic: ORDERS, key: ORDER });
			await entered.promise;
			await ledger.duringFault({}, async () => {
				release.resolve();
				await holding.broker.idle();
			});
			ledger.observe(committed(charge));

			await deliverPublished(holding.broker);

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("accepts one repeat of a delivery whose park found it fenced", async () => {
			await app.flume.stop();
			const fenced = instance({
				wrap: (inner) =>
					tappedBroker(inner, {
						delivered: (_sub, message) =>
							overridingSettlements(message, { park: async () => "fenced" }),
					}),
			});
			charge = fenced.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					handler: {
						async handle() {
							throw new PermanentFailure("no such card");
						},
					},
				},
			);
			await start(fenced);
			await fenced.emit({ topic: ORDERS, key: ORDER });
			await fenced.broker.idle();
			await ledger.duringFault({}, async () => {});
			ledger.observe(parked(charge));

			await deliverPublished(fenced.broker);

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("reports a repeat of a delivery whose settlement went unconfirmed when the broker holds the event settled", async () => {
			app.broker.failAcksWith(new Error("acknowledgement lost"));
			await emitted();
			await ledger.duringFault({ holdsSettled: () => true }, async () => {});

			await deliveredAgain();

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				repeated(),
			);
		});

		it("accepts one repeat after each of two faults that lost its settlement", async () => {
			await emitted();
			await ledger.duringFault({ holdsSettled: () => false }, async () => {});
			app.broker.failAcksWith(new Error("acknowledgement lost"));
			await deliveredAgain();
			await ledger.duringFault({}, async () => {});

			await deliveredAgain();

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("reports a repeat of a delivery made and settled while the fault ran", async () => {
			await ledger.duringFault({}, emitted);

			await deliveredAgain();

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				repeated(),
			);
		});

		it("accepts each repeat made while the fault runs of a delivery left unsettled", async () => {
			app.broker.failAcksWith(new Error("acknowledgement lost"));

			await ledger.duringFault({}, async () => {
				await emitted();
				await deliveredAgain();
				await deliveredAgain();
			});

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("accepts one repeat of a delivery left unsettled as the fault ended", async () => {
			app.broker.failAcksWith(new Error("acknowledgement lost"));
			await ledger.duringFault({}, emitted);

			await deliveredAgain();

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
		});

		it("reports a second repeat once the fault is over, though none was settled", async () => {
			app.broker.failAcksWith(new Error("acknowledgement lost"));
			await ledger.duringFault({}, emitted);
			await deliveredAgain();

			await deliveredAgain();

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				repeated(),
			);
		});

		it("reports it once the fault has failed the run it covers", async () => {
			await rejectionOf(
				ledger.duringFault({}, async () => {
					throw new Error("the server never came back");
				}),
			);
			await emitted();

			await deliveredAgain();

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				repeated(),
			);
		});
	});

	it("reports delivery to the wrong topic even when the key exists there", async () => {
		const app = instance();
		app.subscribe({ topic: ORDERS, name: CHARGE });
		const notify = app.subscribe({ topic: REFUNDS, name: "notify" });
		await start(app);
		await app.emit({ topic: ORDERS, key: ORDER });
		await app.emit({ topic: REFUNDS, key: ORDER });

		await deliverPublished(app.broker, {
			sub: route(REFUNDS, "notify"),
			from: ORDERS,
		});

		expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
			anError(LedgerEvidenceError, {
				destination: notify,
				key: ORDER,
				problem: "misrouted",
			}),
		);
	});

	it("limits a new subscription's entitlement to events after enrollment", async () => {
		const app = instance();
		const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
		await start(app);
		await app.emit({ topic: ORDERS, key: ORDER });
		const audit = instance().subscribe({ topic: ORDERS, name: "audit" });
		await app.emit({ topic: ORDERS, key: SECOND_ORDER });

		ledger.observe(committed(charge));
		ledger.observe(committed(charge, SECOND_ORDER));
		ledger.observe(committed(audit, SECOND_ORDER));

		expect(await ledger.verify({ within: 0 })).toBeUndefined();
	});

	it("reports separately missing destinations with similar labels", async () => {
		const app = instance();
		const { instanceId } = app.flume;
		app.flume.topic(`orders.at.instance.${instanceId}`);
		app.subscribe({ topic: `orders.at.instance.${instanceId}`, name: "audit" });
		app.subscribe(
			{ topic: ORDERS, name: "audit" },
			{ delivery: DeliveryMode.Broadcast },
		);
		await start(app);
		await app.emit({
			topic: `orders.at.instance.${instanceId}`,
			key: "competing-lost",
		});
		await app.emit({ topic: ORDERS, key: "broadcast-lost" });

		const verifying = ledger.verify({ within: 0 });

		expect(await rejectionOf(verifying)).toEqual(
			anError(LostEventsError, {
				missing: new Map([
					[
						`"audit" on "orders.at.instance.${instanceId}" in "ns"`,
						["competing-lost"],
					],
					[
						`"audit" on "orders" in "ns" at instance "${instanceId}"`,
						["broadcast-lost"],
					],
				]),
			}),
		);
	});

	describe("when the evidence contradicts the run", () => {
		it("reports evidence for a refused publish", async () => {
			const app = instance({
				wrap: (inner) =>
					new RefusingBroker(
						inner,
						(eventId) => new PublishRefusedError("disconnected", eventId),
					),
			});
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			await rejectionOf(app.emit({ topic: ORDERS, key: ORDER }));

			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "evidence-for-failed-publish",
				}),
			);
		});

		it("reports an effect and a parked record outside a declared fault", async () => {
			const app = instance();
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			await app.emit({ topic: ORDERS, key: ORDER });

			ledger.observe(committed(charge));
			ledger.observe(parked(charge));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "effect-and-parking",
				}),
			);
		});

		it("reports two parked records outside a declared fault", async () => {
			const app = instance();
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);
			await app.emit({ topic: ORDERS, key: ORDER });

			ledger.observe(parked(charge));
			ledger.observe(parked(charge, "parked-2"));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "multiple-parked-records",
				}),
			);
		});

		it("reports evidence at a destination the key was never published to", async () => {
			const app = instance();
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });

			ledger.observe(committed(charge));

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: ORDER,
					problem: "no-entitlement",
				}),
			);
		});

		it("reports a delivery it cannot read, by its record id", async () => {
			const app = instance();
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await start(app);

			await app.broker.deliverFresh(route(), {
				id: "record-x",
				body: Uint8Array.of(0),
			});

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LedgerEvidenceError, {
					destination: charge,
					key: "record-x",
					problem: "unreadable-delivery",
				}),
			);
		});

		it("reports a broadcast delivery labelled with another instance", async () => {
			const app = instance({
				wrap: (inner) => new RelabellingBroker(inner, "0123456789abcdef"),
			});
			const audit = app.subscribe(
				{ topic: ORDERS, name: "audit" },
				{
					delivery: DeliveryMode.Broadcast,
				},
			);
			await start(app);
			await app.emit({ topic: ORDERS, key: ORDER });

			await deliverPublished(app.broker, {
				sub: route(ORDERS, "audit", DeliveryMode.Broadcast),
			});

			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				anError(LedgerEvidenceError, {
					destination: audit,
					key: ORDER,
					problem: "foreign-instance",
				}),
			);
		});
	});

	describe("with broadcast instances", () => {
		const audit = route(ORDERS, "audit", DeliveryMode.Broadcast);
		let firstBroker: FakeBroker;
		let secondBroker: FakeBroker;
		let second: TestInstance;
		let firstCopy: LedgerDestination;
		let secondCopy: LedgerDestination;

		beforeEach(async () => {
			const first = instance({ on: new FakeServer() });
			second = instance({ on: new FakeServer() });
			firstBroker = first.broker;
			secondBroker = second.broker;
			const broadcast = { delivery: DeliveryMode.Broadcast };
			const charge = first.subscribe({ topic: ORDERS, name: CHARGE });
			firstCopy = first.subscribe({ topic: ORDERS, name: "audit" }, broadcast);
			secondCopy = second.subscribe(
				{ topic: ORDERS, name: "audit" },
				broadcast,
			);
			await start(first);
			await start(second);
			await first.emit({ topic: ORDERS, key: ORDER });
			await firstBroker.idle();
			ledger.observe(committed(charge));
			ledger.observe(committed(firstCopy));
		});

		async function deliverSecondCopy(): Promise<void> {
			const [{ body }] = firstBroker.publishedTo(ORDERS);
			await secondBroker.deliverFresh(audit, { id: "record-0", body });
		}

		it("names the instance whose copy is unobserved", async () => {
			expect(await rejectionOf(ledger.verify({ within: 0 }))).toEqual(
				missingAt(
					`"audit" on "orders" in "ns" at instance "${second.flume.instanceId}"`,
					[ORDER],
				),
			);
		});

		it("verifies once every instance's copy is observed", async () => {
			await deliverSecondCopy();

			ledger.observe(committed(secondCopy));

			expect(await ledger.verify({ within: 0 })).toBeUndefined();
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

	describe("verify", () => {
		it.each([
			["a negative deadline", { within: -1 }],
			["a fractional deadline", { within: 0.5 }],
			["a negative quiet window", { within: 20, quietFor: -1 }],
		])("refuses %s", async (_, bounds) => {
			const verifying = ledger.verify(bounds);

			expect(await rejectionOf(verifying)).toBeInstanceOf(RangeError);
		});

		it("refuses a quiet window that leaves no time to observe completion", async () => {
			const verifying = ledger.verify({ within: 20, quietFor: 20 });

			expect(await rejectionOf(verifying)).toBeInstanceOf(RangeError);
		});

		describe("when an event awaits its effect", () => {
			let app: TestInstance;
			let charge: LedgerDestination;

			beforeEach(async () => {
				app = instance();
				charge = app.subscribe({ topic: ORDERS, name: CHARGE });
				await start(app);
				await app.emit({ topic: ORDERS, key: ORDER });
				await app.broker.idle();
			});

			it("resolves as soon as the effect is observed without a quiet window", async () => {
				const verifying = ledger.verify({ within: 50 });

				ledger.observe(committed(charge));

				expect(await verifying).toBeUndefined();
			});

			it("rejects at the deadline naming the missing event", async () => {
				const verifying = ledger.verify({ within: 50 });

				clock.advance(50);

				expect(await rejectionOf(verifying)).toEqual(
					missingAt(CHARGE_LABEL, [ORDER]),
				);
			});

			it("rejects at the deadline when the evidence has not stayed complete for the quiet window", async () => {
				const verifying = ledger.verify({ within: 60, quietFor: 40 });
				clock.advance(30);
				ledger.observe(committed(charge));

				clock.advance(30);

				expect(await rejectionOf(verifying)).toEqual(unquietFor(40));
			});

			it("resolves when the quiet window ends exactly at the deadline", async () => {
				const verifying = ledger.verify({ within: 60, quietFor: 40 });
				clock.advance(20);
				ledger.observe(committed(charge));

				clock.advance(40);

				expect(await verifying).toBeUndefined();
			});
		});

		describe("when the evidence is complete", () => {
			let app: TestInstance;
			let charge: LedgerDestination;

			beforeEach(async () => {
				app = instance();
				charge = app.subscribe({ topic: ORDERS, name: CHARGE });
				await start(app);
				await app.emit({ topic: ORDERS, key: ORDER });
				await app.broker.idle();
				ledger.observe(committed(charge));
			});

			it("resolves once the quiet window elapses", async () => {
				const verifying = ledger.verify({ within: 41, quietFor: 40 });

				clock.advance(41);

				expect(await verifying).toBeUndefined();
			});

			it("restarts the quiet window when a new emission arrives", async () => {
				const verifying = ledger.verify({ within: 60, quietFor: 40 });
				clock.advance(30);
				await app.emit({ topic: ORDERS, key: SECOND_ORDER });
				await app.broker.idle();
				ledger.observe(committed(charge, SECOND_ORDER));

				clock.advance(30);

				expect(await rejectionOf(verifying)).toEqual(unquietFor(40));
			});

			it("rejects a duplicate delivered inside the quiet window before the deadline", async () => {
				const verifying = ledger.verify({ within: 100, quietFor: 40 });

				await deliverPublished(app.broker);
				clock.advance(99);

				expect(await rejectionOf(verifying)).toEqual(
					anError(LedgerEvidenceError, {
						destination: charge,
						key: ORDER,
						problem: "repeated-delivery",
					}),
				);
			});
		});
	});

	describe("on a broker that acknowledges each delivery on receipt", () => {
		let entered: PromiseWithResolvers<void>;
		let held: PromiseWithResolvers<void>;
		let first: LedgerInstance;
		let charge: LedgerDestination;

		beforeEach(async () => {
			entered = Promise.withResolvers<void>();
			held = Promise.withResolvers<void>();
			first = instance({ wrap: (inner) => new AckOnReceiptBroker(inner) });
			charge = first.subscribe(
				{ topic: ORDERS, name: CHARGE },
				{
					handler: {
						async handle() {
							entered.resolve();
							await held.promise;
						},
					},
				},
			);
			await start(first);
			await first.emit({ topic: ORDERS, key: ORDER });
		});

		afterEach(() => {
			held.resolve();
		});

		describe("when the consumer stops holding a delivery", () => {
			beforeEach(async () => {
				await entered.promise;
				const stopping = first.flume.stop();
				clock.advance(STOP_CUTOFF_MS);
				await stopping;
				const successor = instance();
				successor.subscribe({ topic: ORDERS, name: CHARGE });
				await start(successor);
			});

			it("names the record lost at the stop cut point", async () => {
				const verifying = ledger.verify({ within: 30 });

				clock.advance(30);

				expect(await rejectionOf(verifying)).toEqual(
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
