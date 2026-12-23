import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	EventId,
	PublishRefusedError,
	PublishRejectedError,
	PublishUnknownError,
} from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import { DeliveryLedger } from "../src/delivery-ledger";
import { rejectionOf } from "../src/rejection-of";
import { ReusedKeyError } from "../src/reused-key-error";
import { UnresolvedEnrollmentError } from "../src/unresolved-enrollment-error";
import { UnwatchedTopicError } from "../src/unwatched-topic-error";
import { anError } from "./an-error";
import { ORDER } from "./charged-order";
import { committed } from "./committed";
import { HeldBroker } from "./held-broker";
import { LedgerHarness, ORDERS, REFUNDS } from "./ledger-harness";
import { ledgerRecordCodec } from "./ledger-record-codec";
import { missingAt } from "./missing-at";
import { RecordingClassifier } from "./recording-classifier";
import { RefusingBroker } from "./refusing-broker";

const CHARGE = "charge";
const CHARGE_LABEL = '"charge" on "orders" in "ns"';

describe(DeliveryLedger, () => {
	let harness: LedgerHarness;
	let ledger: DeliveryLedger;
	let server: FakeServer;

	beforeEach(() => {
		harness = new LedgerHarness();
		({ ledger, server } = harness);
	});

	afterEach(() => harness.stop());

	describe("emit", () => {
		it("refuses a key another concurrent emit has reserved", async () => {
			const app = harness.instance();
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);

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
			const app = harness.instance();
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);

			await Promise.allSettled([
				app.emit({ topic: ORDERS, key: ORDER }),
				app.emit({ topic: ORDERS, key: ORDER }),
			]);

			expect(server.publishedTo(ORDERS)).toHaveLength(1);
		});

		it("refuses a reused topic key after confirmation", async () => {
			const app = harness.instance();
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			await app.emit({ topic: ORDERS, key: ORDER });

			const reused = app.emit({ topic: ORDERS, key: ORDER });

			expect(await rejectionOf(reused)).toEqual(
				anError(ReusedKeyError, { topic: ORDERS, key: ORDER }),
			);
		});

		it("refuses an unwatched topic before publication", async () => {
			const app = harness.instance();
			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);

			const unwatched = app.emit({ topic: REFUNDS, key: ORDER });

			expect(await rejectionOf(unwatched)).toEqual(
				anError(UnwatchedTopicError, { topic: REFUNDS }),
			);
			expect(server.published).toHaveLength(0);
		});

		it("accepts the synthetic evidence fields in a caller codec's input representation", async () => {
			const app = harness.instance({ codec: ledgerRecordCodec() });
			const charge = app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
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
				const app = harness.instance({
					wrap: (inner) => new RefusingBroker(inner, failure),
				});

				app.subscribe({ topic: ORDERS, name: CHARGE });
				await harness.start(app);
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
		let classifier: RecordingClassifier;
		let emitted: Promise<void>;

		beforeEach(async () => {
			classifier = new RecordingClassifier(() => "refused");

			const app = harness.instance({
				wrap: (inner) =>
					new RefusingBroker(
						inner,
						(eventId) =>
							new PublishUnknownError("unclassified", eventId, cause),
					),
			});

			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			emitted = app.emit(
				{ topic: ORDERS, key: ORDER },
				{ classifyFailure: classifier.classify },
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

			expect(classifier.classified).toEqual([failure]);
		});
	});

	describe("when the caller's classifier throws", () => {
		const classification = new Error("classifier failed");
		let classifier: RecordingClassifier;
		let emitted: Promise<void>;

		beforeEach(async () => {
			classifier = new RecordingClassifier(() => {
				throw classification;
			});

			const app = harness.instance({
				wrap: (inner) =>
					new RefusingBroker(
						inner,
						(eventId) => new PublishRejectedError("not-declared", eventId),
					),
			});

			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
			emitted = app.emit(
				{ topic: ORDERS, key: ORDER },
				{ classifyFailure: classifier.classify },
			);
			await Promise.allSettled([emitted]);
		});

		it("records the outcome as unknown", () => {
			expect(ledger.outcome({ topic: ORDERS, key: ORDER })).toBe("unknown");
		});

		it("hands the classifier the publish failure", () => {
			expect(classifier.classified).toEqual([expect.any(PublishRejectedError)]);
		});

		it("rejects with both failures", async () => {
			const failure = await rejectionOf(emitted);

			expect(failure).toBeInstanceOf(AggregateError);
			expect(failure).toMatchObject({
				cause: classifier.classified[0],
				errors: [classifier.classified[0], classification],
			});
		});
	});

	describe("while a publish is pending", () => {
		let held: HeldBroker;
		let publishing: Promise<void>;

		beforeEach(async () => {
			const app = harness.instance({
				wrap: (inner) => {
					held = new HeldBroker(inner);
					return held;
				},
			});

			app.subscribe({ topic: ORDERS, name: CHARGE });
			await harness.start(app);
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
			const late = harness.instance();

			expect(() => late.subscribe({ topic: ORDERS, name: "new" })).toThrow(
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
});
