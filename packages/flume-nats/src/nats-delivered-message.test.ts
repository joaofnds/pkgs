import { beforeEach, describe, expect, it } from "bun:test";
import {
	SettlementUnconfirmedError,
	SubscriptionAddress,
	Topic,
} from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { TimeoutError } from "@nats-io/transport-node";
import { DeliveryLease } from "./delivery-lease";
import { NatsDeliveredMessage } from "./nats-delivered-message";
import { ScriptedParkingPublisher } from "./test-support/scripted-parking-publisher";
import { sendingAgainOn } from "./test-support/sending-again-on";
import { SpyJetStreamDelivery } from "./test-support/spy-jet-stream-delivery";

const unbounded = new AbortController().signal;
const LEASE_MS = 6_000;
const TWO_THIRDS_MS = 4_000;
const STORED_AT_MS = 1_700_000_000_123;
const FRAME = new Uint8Array([0xff, 0xfe, 7]);
const labelPrint = new SubscriptionAddress({
	topic: new Topic("orders"),
	namespace: "shipping",
	name: "label.print",
});

describe(NatsDeliveredMessage, () => {
	let clock: FakeClock;
	let delivery: SpyJetStreamDelivery;
	let parking: ScriptedParkingPublisher;
	let unsettled: number;
	let connection: { reconnecting: boolean };
	let msg: NatsDeliveredMessage;

	beforeEach(() => {
		clock = new FakeClock();
		delivery = new SpyJetStreamDelivery();
		parking = new ScriptedParkingPublisher();
		unsettled = 0;
		connection = { reconnecting: false };
		msg = new NatsDeliveredMessage({
			topic: new Topic("orders"),
			route: "topic",
			msg: delivery,
			lease: new DeliveryLease({
				connection,
				pulledAtMs: clock.monotonicNow(),
				terms: { leaseMs: LEASE_MS },
				clock,
				random: new FakeRandom(0.5),
			}),
			parking: {
				subscription: labelPrint,
				source: "flume__orders",
				publisher: parking,
			},
			unsettled: () => {
				unsettled++;
			},
		});
	});

	it("extends a delivery until two thirds of its lease have passed since its pull", async () => {
		clock.advance(TWO_THIRDS_MS);

		const hold = await msg.extend();

		expect({ hold, extensions: delivery.extensions }).toEqual({
			hold: "held",
			extensions: 1,
		});
	});

	it("hands back a delivery it holds after its retry delay", async () => {
		const hold = await msg.nack(250);

		expect({ hold, handBacks: delivery.handBacks }).toEqual({
			hold: "held",
			handBacks: [250],
		});
	});

	it("fails a hand-back the server did not confirm", async () => {
		const failure = new TimeoutError();
		delivery.answerWith(() => Promise.reject(failure));

		expect(await rejectionOf(msg.nack())).toBe(failure);
	});

	it("hands nothing back while the connection is down, since a hand-back that lands later can take the delivery from another holder", async () => {
		connection.reconnecting = true;

		const rejection = await rejectionOf(msg.nack());

		expect({ rejection, handBacks: delivery.handBacks }).toEqual({
			rejection: expect.any(SettlementUnconfirmedError),
			handBacks: [],
		});
	});

	it("extends a delivery no more once it has handed it back, since an extension that lands later takes it again", async () => {
		await msg.nack();

		await msg.extend();

		expect(delivery.extensions).toBe(0);
	});

	it("measures two thirds of the lease again from an extension the server confirmed", async () => {
		clock.advance(3_000);
		await msg.extend();
		clock.advance(TWO_THIRDS_MS);

		const hold = await msg.extend();

		expect({ hold, extensions: delivery.extensions }).toEqual({
			hold: "held",
			extensions: 2,
		});
	});

	it("acknowledges a delivery it finds fenced, since its work is done", async () => {
		clock.advance(TWO_THIRDS_MS + 1);

		await msg.ack();

		expect(delivery.acknowledgements).toBe(1);
	});

	it("parks a delivery it holds for its subscription under the park id of its source stream and position", async () => {
		const park = msg.park(FRAME, unbounded);
		parking.confirm();

		expect(await park).toBe("held");
		expect(parking.published).toEqual([
			{
				subscription: labelPrint,
				frame: FRAME,
				messageId: `park:shipping:label.print:flume__orders@${STORED_AT_MS}:7`,
			},
		]);
	});

	it("acknowledges a delivery it parks only once the server confirmed its dead letter stored", async () => {
		const park = msg.park(FRAME, unbounded);
		await Promise.resolve();
		const acksBeforeConfirmation = delivery.acknowledgements;

		parking.confirm();
		await park;

		expect([acksBeforeConfirmation, delivery.acknowledgements]).toEqual([0, 1]);
	});

	it.each([
		{
			settlement: "an acknowledgement",
			settle: (msg: NatsDeliveredMessage) => msg.ack(),
		},
		{
			settlement: "an extension",
			settle: (msg: NatsDeliveredMessage) => msg.extend(),
		},
		{
			settlement: "a hand-back",
			settle: (msg: NatsDeliveredMessage) => msg.nack(),
		},
	])("tells its consumer of $settlement that failed", async ({ settle }) => {
		delivery.answerWith(() => Promise.reject(new Error("refused")));

		await rejectionOf(settle(msg));

		expect(unsettled).toBe(1);
	});

	describe("when the server does not confirm its acknowledgement", () => {
		const unconfirmed = new SettlementUnconfirmedError();

		beforeEach(() => {
			delivery.answerWith(() => Promise.reject(unconfirmed));
		});

		it("fails the acknowledgement", async () => {
			expect(await rejectionOf(msg.ack())).toBe(unconfirmed);
		});

		it("sends that of a parked delivery again, since its dead letter is stored", async () => {
			const park = msg.park(FRAME, unbounded);
			parking.confirm();
			await sendingAgainOn(clock);

			delivery.answerWith(async () => {});
			clock.advance(LEASE_MS / 2);

			expect([await park, delivery.acknowledgements]).toEqual(["held", 2]);
		});
	});

	describe("when its park's signal aborts before the server confirms its acknowledgement", () => {
		it("fails the park at once and sends no other acknowledgement", async () => {
			const unconfirmed = new SettlementUnconfirmedError();
			delivery.answerWith(() => Promise.reject(unconfirmed));
			const stopping = new AbortController();
			const park = rejectionOf(msg.park(FRAME, stopping.signal));
			parking.confirm();
			await sendingAgainOn(clock);

			stopping.abort();

			expect({
				rejection: await park,
				acknowledgements: delivery.acknowledgements,
				timers: clock.pendingTimers,
			}).toEqual({ rejection: unconfirmed, acknowledgements: 1, timers: 0 });
		});
	});

	describe("when its park's signal aborts before the server stored its dead letter", () => {
		it("fails the park and leaves the delivery unacknowledged", async () => {
			const stopped = new Error("stopped");
			const stopping = new AbortController();
			const park = rejectionOf(msg.park(FRAME, stopping.signal));

			stopping.abort(stopped);

			expect([await park, delivery.acknowledgements]).toEqual([stopped, 0]);
		});
	});

	describe("when the server refuses to store its dead letter", () => {
		it("fails the park with the refusal and leaves the delivery unacknowledged", async () => {
			const refusal = new Error("parking refused");
			const park = rejectionOf(msg.park(FRAME, unbounded));

			parking.refuse(refusal);

			expect([await park, delivery.acknowledgements]).toEqual([refusal, 0]);
		});
	});

	describe("when more than two thirds of its lease passed since its pull", () => {
		it("neither extends nor hands back the delivery", async () => {
			clock.advance(TWO_THIRDS_MS + 1);

			const holds = [await msg.extend(), await msg.nack()];

			expect(holds).toEqual(["fenced", "fenced"]);
			expect([delivery.extensions, delivery.handBacks]).toEqual([0, []]);
		});

		it("parks nothing and leaves the delivery unacknowledged", async () => {
			clock.advance(TWO_THIRDS_MS + 1);

			const hold = await msg.park(FRAME, unbounded);

			expect([hold, parking.published, delivery.acknowledgements]).toEqual([
				"fenced",
				[],
				0,
			]);
		});

		it("finds it fenced when that long passed since a confirmed extension was sent, however late it was confirmed", async () => {
			const confirmation = Promise.withResolvers<void>();
			delivery.answerWith(() => confirmation.promise);
			clock.advance(3_000);
			const extension = msg.extend();
			clock.advance(1_000);
			confirmation.resolve();
			await extension;
			clock.advance(TWO_THIRDS_MS - 1_000 + 1);

			const hold = await msg.nack();

			expect(hold).toBe("fenced");
		});

		it("still finds it fenced while an extension sent before then is unconfirmed", async () => {
			delivery.answerWith(() => new Promise(() => {}));
			clock.advance(3_000);
			void msg.extend();
			clock.advance(1_001);

			const hold = await msg.nack();

			expect(hold).toBe("fenced");
		});
	});
});
