import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	Flume,
	FlumeNotStartedError,
	FlumeStoppedError,
	PublishRefusedError,
} from "../index";
import { anError } from "../test-support/an-error";
import { Deployment } from "../test-support/deployment";
import { HeldHandler } from "../test-support/held-handler";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";

const target = { topic: "orders", subscription: "charge" };

const CALLS: [string, (flume: Flume) => Promise<unknown>][] = [
	["emit", (flume) => flume.emit("orders", "one")],
	["emitEncoded", (flume) => flume.emitEncoded("orders", new Uint8Array([1]))],
	["parked", (flume) => flume.parked(target, { limit: 1 })],
	["redrive", (flume) => flume.redrive(target, { limit: 1 })],
];

describe(Flume, () => {
	let server: FakeServer;
	let broker: FakeBroker;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		deployment = new Deployment(server, new FakeClock());
		flume = deployment.instance();
		broker = server.broker(flume.instanceId);
		flume.topic("orders");
	});

	afterEach(() => deployment.stop());

	describe.each(CALLS)("%s", (_, call) => {
		describe("before start() is called", () => {
			it("rejects with FlumeNotStartedError", async () => {
				expect(await rejectionOf(call(flume))).toEqual(
					anError(FlumeNotStartedError),
				);
			});

			it("rejects with FlumeNotStartedError after a deploy step too", async () => {
				await flume.declare();

				expect(await rejectionOf(call(flume))).toEqual(
					anError(FlumeNotStartedError),
				);
			});
		});

		describe("after start() failed", () => {
			it("rejects with FlumeStoppedError", async () => {
				broker.failTopologyCallsWith(new Error("control connection reset"));
				await rejectionOf(flume.start());

				expect(await rejectionOf(call(flume))).toEqual(
					anError(FlumeStoppedError),
				);
			});
		});

		describe("after stop()", () => {
			it("rejects with FlumeStoppedError", async () => {
				await flume.start();
				await flume.stop();

				expect(await rejectionOf(call(flume))).toEqual(
					anError(FlumeStoppedError),
				);
			});
		});
	});

	describe("emit", () => {
		it("is refused as disconnected while start() connects", async () => {
			broker.holdConnects();
			void rejectionOf(flume.start());

			expect(await rejectionOf(flume.emit("orders", "one"))).toEqual(
				anError(PublishRefusedError, { reason: "disconnected" }),
			);
		});

		it("publishes from a handler that finishes while stop() waits for it", async () => {
			const handler = new HeldHandler();
			flume.on(target, handler);
			await flume.start();
			await flume.emit("orders", "one");
			await handler.entered;

			const stopping = flume.stop();
			await flume.emit("orders", "two");
			handler.release();
			await stopping;

			expect(broker.publishedTo("orders")).toHaveLength(2);
		});
	});
});
