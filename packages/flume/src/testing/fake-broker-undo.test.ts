import { beforeEach, describe, expect, it } from "bun:test";

import { PublishRefusedError, PublishRejectedError } from "../index";
import { BrokerCalls } from "../test-support/broker-calls";
import { connectedBroker } from "../test-support/connected-broker";
import { consumeDeclared } from "../test-support/consume-declared";
import { ordersSubscription } from "../test-support/orders-subscription";
import { rejectionOf } from "../test-support/rejection-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { FakeBroker } from "./fake-broker";
import { FakeClock } from "./fake-clock";
import { FakeDeliveredMessage } from "./fake-delivered-message";
import { FakeRandom } from "./fake-random";
import { FakeServer } from "./fake-server";

describe(FakeBroker, () => {
	const charge = ordersSubscription("charge");
	const unbounded = new AbortController().signal;
	const failed = new Error("connection reset");
	let broker: FakeBroker;
	let calls: BrokerCalls;
	let idle: FakeBroker;
	let delivery: FakeDeliveredMessage;

	beforeEach(async () => {
		const clock = new FakeClock();

		broker = await connectedBroker(new FakeServer(), { clock });
		calls = new BrokerCalls(broker);
		idle = await connectedBroker(new FakeServer(), { clock });
		await consumeDeclared(broker, charge, async () => {});
		delivery = await broker.deliverFresh(charge, {
			id: "1",
			body: Uint8Array.of(1),
		});
	});

	describe("when the test undoes a failure it injected", () => {
		it.each([
			[
				"every topology call",
				() => broker.failTopologyCallsWith(failed),
				() => calls.readTime(),
			],
			[
				"reads of the server's time",
				() => broker.failTimeReadsWith(failed),
				() => calls.readTime(),
			],
			[
				"reads of a topic's length",
				() => broker.failLengthReadsWith(failed),
				() => calls.readLength(),
			],
			[
				"reads of an entry",
				() => broker.failEntryReadsWith(failed, { topic: "orders" }),
				() => calls.readEntry(),
			],
			["sweeps", () => broker.failSweepsWith(failed), () => calls.sweep()],
			[
				"parks",
				() => broker.failParksWith(failed),
				() => delivery.park(Uint8Array.of(1), unbounded),
			],
			[
				"the acknowledgement of a park",
				() => broker.failParkAcknowledgementsWith(failed),
				() => delivery.park(Uint8Array.of(1), unbounded),
			],
			[
				"acknowledgements",
				() => broker.failAcksWith(failed),
				() => delivery.ack(),
			],
			[
				"one delivery's acknowledgements",
				() => delivery.failAcksWith(failed),
				() => delivery.ack(),
			],
			[
				"hand backs",
				() => broker.failHandBacksWith(failed),
				() => delivery.nack(0),
			],
			[
				"one delivery's extensions",
				() => delivery.failExtensionsWith(failed),
				() => delivery.extend(),
			],
			[
				"preparations",
				() => broker.failPrepares(() => true, failed),
				() => calls.prepare(),
			],
			[
				"closes",
				() => idle.failClosesWith(failed),
				() => idle.close(unbounded),
			],
		])("answers %s again", async (_, fail, call) => {
			const undo = fail();
			const whileFailing = await rejectionOf(call());

			undo();
			await call();

			expect(whileFailing).toBe(failed);
		});

		it.each([
			[
				"refused",
				() => broker.refusePublishes("full"),
				expect.any(PublishRefusedError),
			],
			[
				"rejected",
				() => broker.rejectPublishes("not-declared"),
				expect.any(PublishRejectedError),
			],
		])("stores the next publish after a %s one", async (_, fail, failure) => {
			const undo = fail();
			const whileFailing = await rejectionOf(calls.publish());

			undo();
			await calls.publish();

			expect(whileFailing).toEqual(failure);
			expect(broker.published).toHaveLength(1);
		});

		it("leaves in place a failure injected after it", async () => {
			const later = new Error("later");
			const undo = broker.failTopologyCallsWith(failed);
			broker.failTopologyCallsWith(later);

			undo();

			expect(await rejectionOf(calls.readTime())).toBe(later);
		});
	});

	describe("when the test releases calls it held", () => {
		it.each([
			[
				"topology calls",
				() => broker.holdTopologyCalls(),
				() => calls.readTime(),
			],
			[
				"parking calls",
				() => broker.holdParkingCalls(),
				() => calls.listParked(),
			],
			["sweeps", () => broker.holdSweeps(), () => calls.sweep()],
			["publishes", () => broker.holdPublishes(), () => calls.publish()],
			[
				"parks",
				() => broker.holdParks(),
				() => delivery.park(Uint8Array.of(1), unbounded),
			],
			[
				"one delivery's extensions",
				() => delivery.holdExtensions(),
				() => delivery.extend(),
			],
			[
				"preparations",
				() => broker.holdPrepares(() => true),
				() => calls.prepare(),
			],
			["closes", () => idle.holdCloses(), () => idle.close(unbounded)],
		])("answers the held %s", async (_, hold, call) => {
			const release = hold();
			const held = call();
			const whileHeld = await settlesWithinATurn(held);

			release();
			await held;

			expect(whileHeld).toBe(false);
		});

		it("stops the held consumers", async () => {
			const consumer = await consumeDeclared(broker, charge, async () => {});
			const release = broker.holdConsumerStops();
			const stopping = consumer.stop();
			const whileHeld = await settlesWithinATurn(stopping);

			release();
			await stopping;

			expect(whileHeld).toBe(false);
		});

		it("stores the next publish without holding it", async () => {
			const release = broker.holdPublishes();

			release();
			await calls.publish();

			expect(broker.published).toHaveLength(1);
		});
	});

	describe("when it dials", () => {
		let dialling: FakeBroker;

		beforeEach(() => {
			dialling = new FakeServer().connect({
				id: "0000000000000001",
				clock: new FakeClock(),
				random: new FakeRandom(),
			});
		});

		it.each([
			["held", () => dialling.holdConnects()],
			["failed", () => dialling.failDialsWith(failed)],
		])("connects once the test undoes the %s dial", async (_, inject) => {
			const undo = inject();
			const connecting = dialling.connect(unbounded);
			const before = dialling.connected;

			undo();
			await connecting;

			expect([before, dialling.connected]).toEqual([false, true]);
		});
	});

	describe("when it closed after the test dropped its connection", () => {
		it("stays disconnected though the test restores the connection", async () => {
			const restore = idle.dropConnection();
			await idle.close(unbounded);

			restore();

			expect(idle.connected).toBe(false);
		});
	});
});
