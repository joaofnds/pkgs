import { expect } from "bun:test";
import { DeliveredMessage } from "@joaofnds/flume";
import { ContractFixture } from "../contract-fixture";

export const deliveryCases = {
	"delivers a freshly published event with delivery count 1": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		const handler = fixture.handler();
		app.on(fixture.topic, "charge", handler);
		await app.start();

		await app.emit(fixture.topic, 1);
		await fixture.until(
			"the event is handled",
			() => handler.events.items.length === 1,
		);

		expect(handler.events.items.map((event) => event.deliveryCount)).toEqual([
			1,
		]);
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

		expect(received.items[0].body).toEqual(body);
	},

	"delivers nothing to a consumer once it is stopped": async (
		fixture: ContractFixture,
	) => {
		const stopped = fixture.instance();
		const stoppedHandler = fixture.handler();
		stopped.on(fixture.topic, "charge", stoppedHandler);
		const survivor = fixture.instance();
		const survivorHandler = fixture.handler();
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

		expect(stoppedHandler.events.items).toEqual([]);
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

		expect(received.items.map((msg) => [...msg.body])).toEqual([[2]]);
	},

	"keeps what is published while a subscription has no consumer": async (
		fixture: ContractFixture,
	) => {
		const first = fixture.instance();
		first.on(fixture.topic, "charge", fixture.handler());
		await first.start();
		await first.stop();
		const successor = fixture.instance();
		const handler = fixture.handler();
		successor.on(fixture.topic, "charge", handler);

		await successor.emit(fixture.topic, 1);
		await successor.start();
		await fixture.until(
			"the successor handles the event",
			() => handler.events.items.length === 1,
		);

		expect(handler.events.items.map((event) => event.payload)).toEqual([1]);
	},

	"handles a published event exactly once": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		const handler = fixture.handler();
		app.on(fixture.topic, "charge", handler);
		await app.start();

		await app.emit(fixture.topic, 1);
		await app.emit(fixture.topic, 2);
		await fixture.until("the later event is handled", () =>
			handler.events.items.some((event) => event.payload === 2),
		);

		expect(handler.events.items.map((event) => event.payload)).toEqual([1, 2]);
	},
};
