import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SettlementUnconfirmedError, Subscription } from "../adapter";
import { MAX_PARKING_FRAME_BYTES } from "../domain/frame-limits";
import { PermanentFailure } from "../domain/permanent-failure";
import { SubscriptionAddress } from "../domain/subscription-address";
import {
	type Bytes,
	type EventHandler,
	JsonCodec,
	TopologyReadRefusedError,
} from "../index";
import { agedSettings } from "../test-support/aged-settings";
import { connectedBroker } from "../test-support/connected-broker";
import { DecodingCodec } from "../test-support/decoding-codec";
import { envelopeBytes } from "../test-support/envelope-bytes";
import { JSON_EVENT_ID, jsonEnvelope } from "../test-support/json-envelope";
import { nextTurn } from "../test-support/next-turn";
import { oversizedFrame } from "../test-support/oversized-frame";
import { parkedRecord } from "../test-support/parked-record";
import { RejectingHandler } from "../test-support/rejecting-handler";
import { rejectionOf } from "../test-support/rejection-of";
import { RunningWorkers } from "../test-support/running-workers";
import { sendEmail } from "../test-support/send-email";
import { settlementOf } from "../test-support/settlement-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { ThrowingHandler } from "../test-support/throwing-handler";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { Worker } from "./worker";

const PARKED = { acked: false, nacked: false, parked: true };
const PENDING = { acked: false, nacked: false, parked: false };

describe(Worker, () => {
	let broker: FakeBroker;
	let clock: FakeClock;
	let probe: FakeProbe;
	let handler: RecordingHandler;
	let workers: RunningWorkers;

	beforeEach(async () => {
		clock = new FakeClock();
		broker = await connectedBroker(new FakeServer(), { clock });
		probe = new FakeProbe();
		handler = new RecordingHandler();
		workers = RunningWorkers.over(broker, { clock, probe });
	});

	afterEach(() => workers.stop());

	it("parks a delivery whose handler fails at its last attempt, with cause exhausted", async () => {
		handler.fail();
		const sub = sendEmail({ handler, maxAttempts: 5 });
		await workers.running(sub);

		const msg = await broker.redeliver(sub, {
			id: "1",
			body: jsonEnvelope({}),
			count: 5,
		});

		expect(parkedRecord(broker, sub).details).toMatchObject({
			source: { cause: "exhausted" },
			deliveryCount: 5,
		});
		expect([handler.events.length, settlementOf(msg)]).toEqual([1, PARKED]);
	});

	it.each<[string, EventHandler]>([
		["rejected", new RejectingHandler(new PermanentFailure("account closed"))],
		[
			"thrown before the handler returns",
			new ThrowingHandler(new PermanentFailure("account closed")),
		],
	])(
		"parks a permanent handler failure %s on its first invocation with the event's original bytes and identity",
		async (_, permanent) => {
			const sub = sendEmail({ handler: permanent });
			await workers.running(sub);
			const body = jsonEnvelope({ order: 42 });

			const delivery = await broker.deliverFresh(sub, { id: "native-9", body });

			expect(settlementOf(delivery)).toEqual(PARKED);
			expect(parkedRecord(broker, sub)).toEqual(
				expect.objectContaining({
					envelope: expect.objectContaining({ id: JSON_EVENT_ID }),
					body,
					details: {
						source: { cause: "permanent-failure" },
						destination: new SubscriptionAddress(sub),
						deliveryCount: 1,
						parkedAt: clock.now(),
					},
				}),
			);
		},
	);

	describe("when a malformed frame is redelivered", () => {
		const body = Uint8Array.of(3);
		let sub: Subscription;
		let redelivered: FakeDeliveredMessage;

		beforeEach(async () => {
			sub = sendEmail({ handler, maxAttempts: 1 });
			await workers.running(sub);

			redelivered = await broker.redeliver(sub, { id: "7", body, count: 2 });
		});

		it("parks it with its message id and no logical ID", () => {
			expect(parkedRecord(broker, sub)).toEqual(
				expect.objectContaining({
					envelope: undefined,
					body,
					details: {
						source: { cause: "invalid-envelope", messageId: "7", size: 1 },
						destination: new SubscriptionAddress(sub),
						deliveryCount: 2,
						parkedAt: clock.now(),
					},
				}),
			);
		});

		it("settles it through the park alone", () => {
			expect(settlementOf(redelivered)).toEqual(PARKED);
		});

		it("never runs the handler", () => {
			expect(handler.events).toHaveLength(0);
		});
	});

	describe("when the adapter marks a native record invalid", () => {
		let sub: Subscription;
		let body: Bytes;
		let delivery: FakeDeliveredMessage;

		beforeEach(async () => {
			sub = sendEmail({ handler });

			body = jsonEnvelope({ x: 1 });
			await workers.running(sub);

			delivery = await broker.deliverFresh(sub, {
				id: "619",
				body,
				invalidFrame: {
					cause: new Error("native message exceeds live frame limit"),
				},
			});
		});

		it("parks its native bytes under its message id", () => {
			expect(parkedRecord(broker, sub)).toEqual(
				expect.objectContaining({
					envelope: undefined,
					body,
					details: {
						source: {
							cause: "invalid-envelope",
							messageId: "619",
							size: body.byteLength,
						},
						destination: new SubscriptionAddress(sub),
						deliveryCount: 1,
						parkedAt: clock.now(),
					},
				}),
			);
		});

		it("settles it through the park alone", () => {
			expect(settlementOf(delivery)).toEqual(PARKED);
		});

		it("never runs the handler", () => {
			expect(handler.events).toHaveLength(0);
		});
	});

	describe.each([
		[
			"a payload that is not UTF-8",
			new JsonCodec(),
			Uint8Array.of(0x22, 0xff, 0x22),
		],
		[
			"a decoder throwing PermanentFailure",
			new DecodingCodec(() => {
				throw new PermanentFailure("codec failed");
			}),
			Uint8Array.of(0x7b, 0x7d),
		],
	])("with %s", (_, codec, payload) => {
		let sub: Subscription;
		let body: Bytes;

		beforeEach(async () => {
			sub = sendEmail({ handler });
			body = envelopeBytes(JSON_EVENT_ID, payload);
			await workers.running(sub, { codec });
		});

		it("attributes the failure to decoding before the handler", async () => {
			await broker.deliverFresh(sub, { id: "1", body });

			expect(probe.failedCalls).toMatchObject([
				{ msg: { stage: "decode", handlerInvoked: false } },
			]);
			expect(handler.events).toHaveLength(0);
		});

		it("names the event in each report, beside the message that carried it", async () => {
			await broker.deliverFresh(sub, { id: "1", body });

			const event = {
				messageId: "1",
				eventId: JSON_EVENT_ID.value,
				producer: JSON_EVENT_ID.producer,
			};
			expect({
				failed: probe.failedCalls,
				parked: probe.parkedCalls,
			}).toMatchObject({ failed: [{ msg: event }], parked: [{ msg: event }] });
		});

		it("parks a fresh delivery at once as a codec failure, under its event id", async () => {
			const delivery = await broker.deliverFresh(sub, {
				id: "1",
				body,
				storedAtServerMs: clock.now().getTime() - 60_000,
			});

			expect(settlementOf(delivery)).toEqual(PARKED);
			expect(parkedRecord(broker, sub)).toEqual(
				expect.objectContaining({
					envelope: expect.objectContaining({ id: JSON_EVENT_ID }),
					body,
					details: {
						source: { cause: "codec-failure" },
						destination: new SubscriptionAddress(sub),
						deliveryCount: 1,
						parkedAt: clock.now(),
					},
				}),
			);
		});
	});

	describe.each([
		["a malformed frame", Uint8Array.of(3), "invalid-envelope"],
		["a frame past the live frame bound", oversizedFrame(), "invalid-envelope"],
		[
			"a frame of an unsupported version",
			Uint8Array.of(2),
			"unsupported-envelope-version",
		],
	] as const)("with %s", (_, body, cause) => {
		let sub: Subscription;

		beforeEach(async () => {
			sub = sendEmail({ handler });
			await workers.running(sub);
		});

		it("attributes the failure to the envelope stage rather than the handler", async () => {
			await broker.deliverFresh(sub, { id: "1", body });

			expect(probe.failedCalls).toMatchObject([
				{ msg: { stage: "envelope", handlerInvoked: false } },
			]);
		});

		it("names the message alone, since no event can be read from it", async () => {
			await broker.deliverFresh(sub, { id: "1", body });

			expect(probe.parkedCalls).toMatchObject([
				{
					msg: { messageId: "1", eventId: undefined, producer: undefined },
				},
			]);
		});

		it("parks a fresh delivery at once with its cause and message id", async () => {
			const delivery = await broker.deliverFresh(sub, {
				id: "1",
				body,
				storedAtServerMs: clock.now().getTime() - 60_000,
			});

			expect(settlementOf(delivery)).toEqual(PARKED);
			expect(parkedRecord(broker, sub)).toEqual(
				expect.objectContaining({
					body,
					details: {
						source: { cause, messageId: "1", size: body.byteLength },
						destination: new SubscriptionAddress(sub),
						deliveryCount: 1,
						parkedAt: clock.now(),
					},
				}),
			);
		});
	});

	describe("with a frame larger than a parking frame can hold", () => {
		it("parks the part that fits, with the size of the whole", async () => {
			const sub = sendEmail({ handler });
			await workers.running(sub);
			const body = Buffer.alloc(MAX_PARKING_FRAME_BYTES * 2, "0123456789a");

			const delivery = await broker.deliverFresh(sub, { id: "1", body });

			const record = parkedRecord(broker, sub);

			expect({
				settlement: settlementOf(delivery),
				frameBytes: broker.parkedBy(sub)[0].byteLength,
				source: record.details.source,
				body: record.body,
			}).toEqual({
				settlement: PARKED,
				frameBytes: MAX_PARKING_FRAME_BYTES,
				source: {
					cause: "invalid-envelope",
					messageId: "1",
					size: MAX_PARKING_FRAME_BYTES * 2,
				},
				body: new Uint8Array(body.subarray(0, record.body.length)),
			});
		});
	});

	describe("when a sixth delivery arrives past its five attempts", () => {
		let sub: Subscription;

		beforeEach(async () => {
			sub = sendEmail({ handler, maxAttempts: 5 });
			await workers.running(sub);

			await broker.redeliver(sub, {
				id: "1",
				body: jsonEnvelope({}),
				count: 6,
			});
		});

		it("parks it with cause delivery-limit", () => {
			expect(parkedRecord(broker, sub).details).toMatchObject({
				source: { cause: "delivery-limit" },
				deliveryCount: 6,
			});
		});

		it("never runs the handler", () => {
			expect(handler.events).toHaveLength(0);
		});

		it("reports it parked at the delivery limit, without the handler having run", () => {
			expect(probe.parkedCalls).toMatchObject([
				{
					cause: "delivery-limit",
					msg: { deliveryCount: 6, handlerInvoked: false },
				},
			]);
		});
	});

	describe("when a delivery comes close to its topic's age", () => {
		const leaseMs = 5_000;
		let sub: Subscription;

		beforeEach(async () => {
			sub = sendEmail({ handler, leaseMs });

			const w = await workers.running(sub);

			w.govern({
				terms: new Map(),
				retentions: new Map([[sub.topic.name, agedSettings(60_000)]]),
			});
		});

		it("acknowledges it once its handler succeeds", async () => {
			const msg = await broker.deliverFresh(sub, {
				id: "1",
				body: jsonEnvelope({}),
				storedAtServerMs: clock.now().getTime() - 55_000,
			});

			expect(settlementOf(msg)).toEqual({
				acked: true,
				nacked: false,
				parked: false,
			});
		});

		describe("when its handler fails", () => {
			beforeEach(() => handler.fail());

			it("parks it with cause retention-deadline once its handler ran", async () => {
				const msg = await broker.deliverFresh(sub, {
					id: "1",
					body: jsonEnvelope({}),
					storedAtServerMs: clock.now().getTime() - 55_000,
				});

				expect(parkedRecord(broker, sub).details).toMatchObject({
					source: { cause: "retention-deadline" },
					deliveryCount: 1,
				});
				expect([handler.events.length, settlementOf(msg)]).toEqual([1, PARKED]);
			});

			it("retries it while its message outlasts the next retry and lease", async () => {
				const msg = await broker.deliverFresh(sub, {
					id: "1",
					body: jsonEnvelope({}),
					storedAtServerMs: clock.now().getTime() - 50_000,
				});

				expect(settlementOf(msg)).toEqual({
					acked: false,
					nacked: true,
					parked: false,
				});
			});
		});
	});

	describe("when the broker does not confirm the acknowledgement of a parked delivery", () => {
		let sub: Subscription;
		let w: Worker;
		let parking: Promise<unknown>;

		beforeEach(async () => {
			sub = sendEmail({
				handler: new RejectingHandler(new PermanentFailure("account closed")),
			});
			w = await workers.running(sub);
			broker.loseParkAcknowledgements();
			parking = rejectionOf(
				broker.deliverFresh(sub, { id: "1", body: jsonEnvelope({}) }),
			);
			await nextTurn();
		});

		it("gives up at the stop cutoff", async () => {
			const cutoff = new AbortController();
			const stopping = w.stop(cutoff.signal);
			await nextTurn();
			const beforeCutoff = probe.parkFailedCalls.length;

			cutoff.abort();
			const stopped = await settlesWithinATurn(stopping);

			expect({
				stopped,
				failures: [beforeCutoff, probe.parkFailedCalls.length],
			}).toEqual({ stopped: true, failures: [0, 1] });
		});

		it("gives up once the subscription has ended", async () => {
			w.refuse(sub, new TopologyReadRefusedError("permission"));

			expect(await parking).toBeInstanceOf(SettlementUnconfirmedError);
		});
	});

	describe("when the park fails", () => {
		const parkError = new Error("parking refused");
		let dead: FakeDeliveredMessage;
		let sub: Subscription;

		beforeEach(async () => {
			handler.fail();
			sub = sendEmail({ handler, maxAttempts: 1 });
			await workers.running(sub);
			broker.failParksWith(parkError);

			await broker.publish(sub.topic, jsonEnvelope({ x: 1 }), JSON_EVENT_ID);
			await broker.idle();
			dead = broker.deliveries[0];
		});

		it("propagates the park's refusal to the consumer", async () => {
			const delivering = broker.deliverFresh(sub, {
				id: "2",
				body: jsonEnvelope({ x: 2 }),
			});

			expect(await rejectionOf(delivering)).toBe(parkError);
		});

		it("leaves the delivery pending for a later delivery to park", () => {
			expect(settlementOf(dead)).toEqual(PENDING);
		});

		it("stores no dead letter", () => {
			expect(broker.parkedBy(sub)).toHaveLength(0);
		});

		it("reports parkFailed with the park's error", () => {
			expect(probe.parkFailedCalls).toMatchObject([
				{ error: { name: parkError.name, message: parkError.message } },
			]);
		});

		it("reports no parking", () => {
			expect(probe.parkedCalls).toEqual([]);
		});
	});
});
