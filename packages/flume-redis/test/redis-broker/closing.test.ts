import { afterEach, describe, expect, it } from "bun:test";
import {
	BrokerClosedError,
	CloseIncompleteError,
	EventId,
	SystemClock,
} from "@joaofnds/flume";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { RedisBroker } from "../../src/redis-broker";
import { rejectionOf } from "../../src/test-support/rejection-of";
import { brokerUrl } from "../broker-url";
import { flumeInstance } from "../support/flume-instance";
import { holdPublishReplies } from "../support/hold-publish-replies";
import { OpenedBrokers } from "../support/opened-brokers";

const systemClock = new SystemClock();

describe(RedisBroker, () => {
	const brokers = new OpenedBrokers();

	afterEach(() => brokers.close());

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
				1_000,
				systemClock,
			);

			await broker.close(new AbortController().signal);

			expect([await connecting, broker.connected]).toEqual([
				expect.objectContaining({ constructor: BrokerClosedError }),
				false,
			]);

			await pollUntil(
				"every dialled connection closes",
				() => proxy.connectionsHeld === 0,
				1_000,
				systemClock,
			);
		});
	});

	describe("when a connection drops while a close waits for its replies", () => {
		it("closes without waiting for its signal", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const publishSent = holdPublishReplies(proxy);
			const { topic, broker } = await brokers.declare({ url: proxy.url });
			const publishing = broker
				.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				)
				.then(
					() => "published",
					() => "rejected",
				);
			await publishSent;
			const closing = broker.close(new AbortController().signal);
			await pollUntil(
				"only the publishing connection is still closing",
				() => proxy.activeConnections === 1,
				1_000,
				systemClock,
			);

			proxy.sever();

			expect([await closing, await publishing]).toEqual([
				undefined,
				"rejected",
			]);
		});
	});

	describe("when a close outlasts its signal", () => {
		it("ends the connection still closing and rejects naming it", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const publishSent = holdPublishReplies(proxy);
			const instance = flumeInstance();
			const { topic, broker } = await brokers.declare({
				instance,
				url: proxy.url,
			});
			const publishing = broker
				.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				)
				.then(
					() => "published",
					() => "rejected",
				);
			await publishSent;
			const deadline = new AbortController();
			const reason = new Error("the stop deadline passed");

			const closing = broker.close(deadline.signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			await pollUntil(
				"only the publishing connection is still closing",
				() => proxy.activeConnections === 1,
				1_000,
				systemClock,
			);
			deadline.abort(reason);
			const closed = await closing;
			await pollUntil(
				"every connection closes",
				() => proxy.activeConnections === 0,
				1_000,
				systemClock,
			);

			expect([closed, await publishing]).toEqual([
				expect.objectContaining({
					constructor: CloseIncompleteError,
					outstanding: [`flume:${instance.id}:publish`],
					cause: reason,
				}),
				"rejected",
			]);
		});
	});
});
