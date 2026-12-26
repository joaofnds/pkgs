import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";

import { StreamsConnectorModule } from "../src";
import { FakeApp } from "./fake-app";
import { StreamDriver } from "./stream-driver";

describe(StreamsConnectorModule, () => {
	let appA: FakeApp;
	let appB: FakeApp;

	beforeEach(async () => {
		const name = randomUUID();
		appA = new FakeApp({
			name: `${name}-a`,
			send: `${name}-foo`,
			receive: `${name}-bar`,
		});
		appB = new FakeApp({
			name: `${name}-b`,
			send: `${name}-bar`,
			receive: `${name}-foo`,
		});
		await Promise.all([appA.start(), appB.start()]);
	});

	afterEach(async () => {
		await Promise.all([appA.stopNow(), appB.stopNow()]);
	});

	it("emits the events of one app in the other", async () => {
		const arrival = appB.eventEmitter.waitFor(appA.send);

		await appA.emit("A");
		await arrival;

		expect(appB.attempted).toEqual(["A"]);
	});

	describe("when an app only sends events", () => {
		let app: FakeApp;

		beforeEach(() => {
			app = FakeApp.withOwnStreams();
			app.options.receiveEvents = [];
		});

		afterEach(() => app.stopNow());

		it("logs no error", async () => {
			await app.start();
			await app.emit("A");
			await app.stop();

			expect(app.logger.errors).toEqual([]);
		});
	});

	describe("when events were sent before an app first started", () => {
		let app: FakeApp;
		let stream: StreamDriver;

		beforeEach(async () => {
			app = FakeApp.withOwnStreams();
			stream = new StreamDriver({
				stream: app.receive,
				...app.options.stream,
			});
			await stream.connect();
			await stream.add({ payload: "A" });
		});

		afterEach(async () => {
			await Promise.all([app.stopNow(), stream.disconnect()]);
		});

		it("receives only later ones", async () => {
			await app.start();
			const arrival = app.eventEmitter.waitFor(app.receive);

			await stream.add({ payload: "B" });

			expect(await arrival).toEqual(["B"]);
		});
	});

	describe("when a handler fails", () => {
		beforeEach(async () => {
			appB.failHandlers();
			const arrival = appB.eventEmitter.waitFor(appA.send);
			await appA.emit("A");
			await arrival;
		});

		it("retries the event", async () => {
			appB.mendHandlers();

			await appB.reclaim();

			expect(appB.received).toEqual(["A"]);
		});

		describe("and the event has reached maxDeliveries", () => {
			it("does not retry it", async () => {
				appB.options.reclaim.maxDeliveries = 1;

				await appB.reclaim();

				expect(appB.attempted).toEqual(["A"]);
			});
		});

		describe("and the app is busy", () => {
			it("does not retry it", async () => {
				appB.options.reclaim.throughputThreshold = 1 / 60;
				await appB.timers.advance(1000);

				await appB.reclaim();

				expect(appB.attempted).toEqual(["A"]);
			});
		});
	});
});
