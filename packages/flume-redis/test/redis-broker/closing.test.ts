import { afterEach, describe, expect, it } from "bun:test";

import {
	BrokerClosedError,
	CloseIncompleteError,
	EventId,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import {
	FaultProxy,
	pollUntil,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import {
	consumerTerms,
	createFlumeInstance,
} from "@joaofnds/flume/adapter/testing";
import { FakeClock } from "@joaofnds/flume/testing";
import { DisconnectsClientError, SocketClosedUnexpectedlyError } from "redis";

import { RedisBroker } from "../../src/redis-broker";
import { brokerUrl } from "../broker-url";
import { holdPublishReplies } from "../support/hold-publish-replies";
import { OpenedBrokers } from "../support/opened-brokers";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	const brokers = new OpenedBrokers({ clock: systemClock, random });

	afterEach(() => brokers.close());

	it("closes the reading connection of a subscription still running", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		const { broker, sub } = await brokers.declare({ url: proxy.url });
		await brokers.consume(broker, sub, async () => {});

		await broker.close(new AbortController().signal);
		await pollUntil(
			"every connection closes",
			() => proxy.activeConnections === 0,
			5_000,
			systemClock,
		);

		expect(proxy.activeConnections).toBe(0);
	});

	it("reads the server's memory no more", async () => {
		const clock = new FakeClock();
		const broker = await brokers.connect({
			instance: createFlumeInstance({ clock, random }),
		});

		await broker.close(new AbortController().signal);

		expect(clock.pendingTimers).toBe(0);
	});

	describe("when it never connected", () => {
		it("closes, though its signal has aborted", async () => {
			const broker = brokers.build();

			expect(await broker.close(AbortSignal.abort())).toBeUndefined();
		});
	});

	describe("when it closes while a subscription's reading connection is still dialling", () => {
		it("rejects the preparation and leaves no connection open", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { broker, sub } = await brokers.declare({ url: proxy.url });
			proxy.holdNew();
			const preparing = rejectionOf(
				broker.prepare(
					sub,
					consumerTerms(sub),
					async () => {},
					new AbortController().signal,
				),
			);
			await pollUntil(
				"the reading connection dials",
				() => proxy.connectionsHeld > 0,
				5_000,
				systemClock,
			);

			await broker.close(new AbortController().signal);

			await pollUntil(
				"every connection closes, the dialled one included",
				() => proxy.activeConnections + proxy.connectionsHeld === 0,
				5_000,
				systemClock,
			);

			expect(await preparing).toBeInstanceOf(BrokerClosedError);
		});
	});

	describe("when it closes while a connect is still dialling", () => {
		it("rejects the connect and leaves no connection open", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.holdNew();
			const broker = brokers.build({ url: proxy.url });
			const connecting = rejectionOf(
				broker.connect(new AbortController().signal),
			);
			await pollUntil(
				"the broker dials",
				() => proxy.connectionsHeld > 0,
				5_000,
				systemClock,
			);

			await broker.close(new AbortController().signal);

			await pollUntil(
				"every dialled connection closes",
				() => proxy.connectionsHeld === 0,
				5_000,
				systemClock,
			);

			expect([await connecting, broker.connected]).toEqual([
				expect.objectContaining({ constructor: BrokerClosedError }),
				false,
			]);
		});
	});

	describe("when it closes while a connect waits for the server to say what it is", () => {
		it("rejects the connect as closed", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const asked = proxy.holdRepliesAfter("\r\nserver\r\n");
			const broker = brokers.build({ url: proxy.url });
			const connecting = rejectionOf(
				broker.connect(new AbortController().signal),
			);
			await asked;

			const closing = broker.close(new AbortController().signal);
			proxy.resume();
			await closing;

			expect(await connecting).toBeInstanceOf(BrokerClosedError);
		});
	});

	describe("when a connection drops while a close waits for its replies", () => {
		it("closes without waiting for its signal", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const publishSent = holdPublishReplies(proxy);
			const { topic, broker } = await brokers.declare({ url: proxy.url });
			const publishing = rejectionOf(
				broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				),
			);
			await publishSent;
			const closing = broker.close(new AbortController().signal);
			await pollUntil(
				"only the publishing connection is still closing",
				() => proxy.activeConnections === 1,
				5_000,
				systemClock,
			);

			proxy.sever();

			expect(await closing).toBeUndefined();
			expect(await publishing).toBeInstanceOf(SocketClosedUnexpectedlyError);
		});
	});

	describe("when a close outlasts its signal", () => {
		it("ends the connection still closing and rejects naming it", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const publishSent = holdPublishReplies(proxy);
			const instance = createFlumeInstance({ clock: systemClock, random });
			const { topic, broker } = await brokers.declare({
				instance,
				url: proxy.url,
			});
			const publishing = rejectionOf(
				broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				),
			);
			await publishSent;
			const deadline = new AbortController();
			const reason = new Error("the stop deadline passed");

			const closing = rejectionOf(broker.close(deadline.signal));
			await pollUntil(
				"only the publishing connection is still closing",
				() => proxy.activeConnections === 1,
				5_000,
				systemClock,
			);
			deadline.abort(reason);
			const closed = await closing;
			await pollUntil(
				"every connection closes",
				() => proxy.activeConnections === 0,
				5_000,
				systemClock,
			);

			expect([closed, await publishing]).toEqual([
				expect.objectContaining({
					constructor: CloseIncompleteError,
					outstanding: [`flume:${instance.id}:publish`],
					cause: reason,
				}),
				expect.any(DisconnectsClientError),
			]);
		});
	});
});
