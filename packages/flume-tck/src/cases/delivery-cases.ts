import { DeliveredMessage } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

export const deliveryCases = {
	"delivers a freshly published event with delivery count 1": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		const handler = fixture.handler();
		app.topic(fixture.topic);
		app.on(fixture.topic, "charge", handler);
		await app.start();

		await app.emit(fixture.topic, 1);
		await fixture.until(
			"the event is handled",
			() => handler.events.items.length === 1,
		);

		assertClaim({
			claim: "the fresh delivery counts as attempt 1",
			actual: handler.events.items.map((event) => event.deliveryCount),
			expected: [1],
		});
	},

	"stamps a delivered message with the server time it was stored": async (
		fixture: ContractFixture,
	) => {
		const received = fixture.collector<DeliveredMessage>();
		await fixture.consume("charge", async (msg) => {
			received.add(msg);
			await msg.ack();
		});

		const beforeMs = await fixture.serverTime();
		await fixture.publish(new Uint8Array([1]));
		const afterMs = await fixture.serverTime();
		await fixture.until(
			"the message is delivered",
			() => received.items.length === 1,
		);

		assertClaim({
			claim:
				"the message's stored time falls between the server times read before and after its publish",
			actual: received.items.map(
				({ storedAtMs }) => beforeMs <= storedAtMs && storedAtMs <= afterMs,
			),
			expected: [true],
		});
	},

	"delivers a body that is not UTF-8 byte for byte": async (
		fixture: ContractFixture,
	) => {
		const body = new Uint8Array([0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80]);
		const received = fixture.collector<DeliveredMessage>();
		await fixture.consume("charge", async (msg) => {
			received.add(msg);
			await msg.ack();
		});

		await fixture.publish(body);
		await fixture.until(
			"the body is delivered",
			() => received.items.length === 1,
		);

		assertClaim({
			claim: "the body arrives byte for byte",
			actual: received.items.map((msg) => [...msg.body]),
			expected: [[...body]],
		});
	},

	"delivers nothing to a consumer once it is stopped": async (
		fixture: ContractFixture,
	) => {
		const stopped = fixture.instance();
		const stoppedHandler = fixture.handler();
		stopped.topic(fixture.topic);
		stopped.on(fixture.topic, "charge", stoppedHandler);
		const survivor = fixture.instance();
		const survivorHandler = fixture.handler();
		survivor.topic(fixture.topic);
		survivor.on(fixture.topic, "charge", survivorHandler);
		await stopped.start();
		await survivor.start();
		await stopped.stop();

		await survivor.emit(fixture.topic, 1);
		await survivor.emit(fixture.topic, 2);
		await fixture.until(
			"the survivor handles both events",
			() => survivorHandler.events.items.length === 2,
		);

		assertClaim({
			claim: "the stopped consumer handles nothing",
			actual: stoppedHandler.events.items,
			expected: [],
		});
	},

	"starts a new subscription at messages published after it": async (
		fixture: ContractFixture,
	) => {
		const received = fixture.collector<DeliveredMessage>();
		await fixture.publish(new Uint8Array([1]));
		await fixture.consume("charge", async (msg) => {
			received.add(msg);
			await msg.ack();
		});

		await fixture.publish(new Uint8Array([2]));
		await fixture.until("the later message is delivered", () =>
			received.items.some((msg) => msg.body[0] === 2),
		);

		assertClaim({
			claim: "the subscription receives only the later message",
			actual: received.items.map((msg) => [...msg.body]),
			expected: [[2]],
		});
	},

	"keeps what is published while a subscription has no consumer": async (
		fixture: ContractFixture,
	) => {
		const first = fixture.instance();
		first.topic(fixture.topic);
		first.on(fixture.topic, "charge", fixture.handler());
		await first.start();
		await first.stop();
		const producer = fixture.instance();
		await producer.start();

		await producer.emit(fixture.topic, 1);
		const successor = fixture.instance();
		const handler = fixture.handler();
		successor.topic(fixture.topic);
		successor.on(fixture.topic, "charge", handler);
		await successor.start();
		await fixture.until(
			"the successor handles the event",
			() => handler.events.items.length === 1,
		);

		assertClaim({
			claim: "the successor handles the event once",
			actual: handler.events.items.map((event) => event.payload),
			expected: [1],
		});
	},

	"handles a published event exactly once": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		const handler = fixture.handler();
		app.topic(fixture.topic);
		app.on(fixture.topic, "charge", handler);
		await app.start();

		await app.emit(fixture.topic, 1);
		await app.emit(fixture.topic, 2);
		await fixture.until("the later event is handled", () =>
			handler.events.items.some((event) => event.payload === 2),
		);

		assertClaim({
			claim: "each event is handled once",
			actual: handler.events.items.map((event) => event.payload),
			expected: [1, 2],
		});
	},
};
