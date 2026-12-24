import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { randomUUID } from "node:crypto";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { StreamsConnectorModule } from "../src";
import { FakeApp } from "./fake-app";
import { StreamDriver } from "./stream-driver";

describe(StreamsConnectorModule, () => {
	let appA: FakeApp;
	let appB: FakeApp;

	beforeEach(async () => {
		appA = new FakeApp({
			name: "a",
			send: "foo",
			receive: "bar",
			eventEmitter: new EventEmitter2(),
		});
		appB = new FakeApp({
			name: "b",
			send: "bar",
			receive: "foo",
			eventEmitter: new EventEmitter2(),
		});
		await Promise.all([appA.start(), appB.start()]);
	});

	afterEach(async () => {
		await Promise.all([appA.stop(), appB.stop()]);
	});

	it("events from one app are emitted in the other", async () => {
		appA.emit("A");
		await appB.eventEmitter.waitFor(appA.send);
		expect(appB.received).toContainEqual({ event: appA.send, args: "A" });

		appB.emit("B");
		await appA.eventEmitter.waitFor(appB.send);
		expect(appA.received).toContainEqual({ event: appB.send, args: "B" });
	});

	describe("when an app only sends events", () => {
		it("logs no error", async () => {
			const name = randomUUID();
			const app = new FakeApp({
				name,
				send: `${name}-sent`,
				receive: name,
				eventEmitter: new EventEmitter2(),
			});
			app.options.receiveEvents = [];

			await app.start();
			await app.emit("A");
			await app.stop();

			expect(app.logger.errors).toEqual([]);
		});
	});

	describe("when events were sent before an app first started", () => {
		it("receives only later ones", async () => {
			const name = randomUUID();
			const stream = new StreamDriver({
				stream: name,
				group: name,
				consumer: name,
			});
			const app = new FakeApp({
				name,
				send: `${name}-sent`,
				receive: name,
				eventEmitter: new EventEmitter2(),
			});
			await stream.connect();
			await stream.add({ payload: "A" });

			await app.start();
			const arrival = app.eventEmitter.waitFor(name);
			await stream.add({ payload: "B" });
			const received = await arrival;
			await Promise.all([app.stop(), stream.disconnect()]);

			expect(received).toEqual(["B"]);
		});
	});

	describe("when handler fails", () => {
		it("retries", async () => {
			const originalHandler = appB.handle;
			appB.handle = vi.fn(() => Promise.reject("oops"));

			appA.emit("A");
			await appB.eventEmitter.waitFor("failed");
			expect(appB.handle).toHaveBeenCalled();
			expect(appB.received).toHaveLength(0);

			appB.handle = originalHandler;
			await appB.eventEmitter.waitFor(appA.send);
			expect(appB.received).toContainEqual({ event: appA.send, args: "A" });
		});

		describe("when exceeds maxDeliveries", () => {
			it("is not delivered a again", async () => {
				appB.options.reclaim.maxDeliveries = 1;
				appB.handle = vi.fn(() => Promise.reject("oops"));

				appA.emit("A");
				await appB.eventEmitter.waitFor("dead:foo");
				expect(appB.handle).toHaveBeenCalledTimes(1);
			});
		});
	});
});
