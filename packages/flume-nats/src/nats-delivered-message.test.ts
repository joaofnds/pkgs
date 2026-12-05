import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { Status } from "@nats-io/transport-node";
import { DeliveryLease } from "./delivery-lease";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { NatsConnectionState } from "./nats-connection-state";
import { NatsDeliveredMessage } from "./nats-delivered-message";
import { NoopBrokerProbe } from "./noop-broker-probe";
import { FakeJetStreamDelivery } from "./test-support/fake-jet-stream-delivery";
import { StatusFeed } from "./test-support/status-feed";

const LEASE_MS = 6_000;
const TWO_THIRDS_MS = 4_000;
const disconnect: Status = { type: "disconnect", server: "127.0.0.1:4222" };
const reconnect: Status = { type: "reconnect", server: "127.0.0.1:4222" };

describe(NatsDeliveredMessage, () => {
	let clock: FakeClock;
	let statuses: StatusFeed;
	let connection: NatsConnectionState;
	let flushes: PromiseWithResolvers<void>[];
	let delivery: FakeJetStreamDelivery;

	function pulled(): NatsDeliveredMessage {
		return new NatsDeliveredMessage(
			new Topic("orders"),
			delivery,
			new DeliveryLease({
				pull: { sentAtMs: clock.monotonicNow(), drops: connection.drops },
				leaseMs: LEASE_MS,
				clock,
				connection,
				flush: () => {
					const flush = Promise.withResolvers<void>();
					flushes.push(flush);
					return flush.promise;
				},
			}),
		);
	}

	async function confirmed(extension: Promise<unknown>): Promise<void> {
		for (const flush of flushes.splice(0)) flush.resolve();
		await extension;
	}

	beforeEach(() => {
		clock = new FakeClock();
		statuses = new StatusFeed();
		connection = new NatsConnectionState(
			statuses,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);
		flushes = [];
		delivery = new FakeJetStreamDelivery();
	});

	it("extends a delivery until two thirds of its lease have passed since its pull", async () => {
		const msg = pulled();
		clock.advance(TWO_THIRDS_MS);

		const extension = msg.extend();
		await confirmed(extension);

		expect(await extension).toBe("held");
		expect(delivery.workings).toBe(1);
	});

	it("hands back a delivery it holds after its retry delay", async () => {
		const msg = pulled();

		const hold = await msg.nack(250);

		expect(hold).toBe("held");
		expect(delivery.naks).toEqual([250]);
	});

	it("measures two thirds of the lease again from an extension the server confirmed", async () => {
		const msg = pulled();
		clock.advance(3_000);
		await confirmed(msg.extend());
		clock.advance(TWO_THIRDS_MS);

		const extension = msg.extend();
		await confirmed(extension);

		expect(await extension).toBe("held");
		expect(delivery.workings).toBe(2);
	});

	it("acknowledges a delivery it finds fenced, since its work is done", async () => {
		const msg = pulled();
		clock.advance(TWO_THIRDS_MS + 1);

		await msg.ack();

		expect(delivery.acks).toBe(1);
	});

	describe("when more than two thirds of its lease passed since its pull", () => {
		it("neither extends nor hands back the delivery", async () => {
			const msg = pulled();
			clock.advance(TWO_THIRDS_MS + 1);

			const holds = [await msg.extend(), await msg.nack()];

			expect(holds).toEqual(["fenced", "fenced"]);
			expect([delivery.workings, delivery.naks]).toEqual([0, []]);
		});

		it("finds it fenced when that long passed since a confirmed extension was sent, however late it was confirmed", async () => {
			const msg = pulled();
			clock.advance(3_000);
			const extension = msg.extend();
			clock.advance(1_000);
			await confirmed(extension);
			clock.advance(TWO_THIRDS_MS - 1_000 + 1);

			const hold = await msg.nack();

			expect(hold).toBe("fenced");
		});

		it("still finds it fenced while an extension sent before then is unconfirmed", async () => {
			const msg = pulled();
			clock.advance(3_000);
			void msg.extend();
			clock.advance(1_001);

			const hold = await msg.nack();

			expect(hold).toBe("fenced");
		});
	});

	describe("when its connection dropped since its pull", () => {
		it("neither extends nor hands back the delivery, though the connection is back", async () => {
			const msg = pulled();
			await statuses.push(disconnect);
			await statuses.push(reconnect);

			const holds = [await msg.extend(), await msg.nack()];

			expect(holds).toEqual(["fenced", "fenced"]);
			expect([delivery.workings, delivery.naks]).toEqual([0, []]);
		});

		it("finds it fenced after an extension whose confirmation came over the new connection", async () => {
			const msg = pulled();
			const extension = msg.extend();
			await statuses.push(disconnect);
			await statuses.push(reconnect);
			await confirmed(extension);

			expect(await msg.extend()).toBe("fenced");
		});
	});
});
