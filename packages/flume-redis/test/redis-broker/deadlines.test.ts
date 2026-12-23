import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import {
	DeadlineExceededError,
	Flume,
	ParkedOptions,
	RetireOptions,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import {
	cutOff,
	FaultProxy,
	pollUntil,
	reconnected,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { RedisBroker } from "../../src/redis-broker";
import { parkingStreamKey } from "../../src/redis-keys";
import { brokerUrl } from "../broker-url";
import { BillingInstances } from "../support/billing-instances";
import { chargeOf } from "../support/charge-of";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { ParkedOrders } from "../support/parked-orders";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	const instances = new BillingInstances();
	let clock: FakeClock;

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	beforeEach(() => {
		clock = new FakeClock();
	});

	afterEach(async () => {
		await instances.stop();
		await brokers.close();
	});

	afterAll(() => server.disconnect());

	describe("when the server accepts and never answers", () => {
		it("ends a start at its deadline and closes every connection it opened", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.holdNew();
			const flume = instances.open({ url: proxy.url }, { clock });

			const starting = rejectionOf(flume.start({ deadlineMs: 1_000 }));
			await pollUntil(
				"the broker dials",
				() => proxy.connectionsHeld > 0,
				5_000,
				systemClock,
			);

			clock.advance(1_000);

			expect(await starting).toEqual(
				expect.objectContaining({
					constructor: DeadlineExceededError,
					operation: "start",
				}),
			);

			await pollUntil(
				"every dialled connection closes",
				() => proxy.connectionsHeld === 0,
				5_000,
				systemClock,
			);
		});
	});

	describe("when the server holds its replies to a declaration call", () => {
		const calls = [
			{
				name: "declare",
				call: (flume: Flume, _topic: Topic, options: RetireOptions) =>
					flume.declare(options),
			},
			{
				name: "retire",
				call: (flume: Flume, topic: Topic, options: RetireOptions) =>
					flume.retire(
						[{ topic: topic.name, subscription: "charge" }],
						options,
					),
			},
		];

		it.each(calls)(
			"ends a $name at the deadline set for the call and closes every connection it opened",
			async ({ name, call }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const topic = uniqueTopic();
				const flume = instances.charging(
					topic.name,
					{ url: proxy.url },
					{ clock },
				);
				const held = proxy.stallOn(topic.name);

				const ending = rejectionOf(call(flume, topic, { deadlineMs: 1_000 }));
				await held;

				clock.advance(1_000);

				expect(await ending).toEqual(
					expect.objectContaining({
						constructor: DeadlineExceededError,
						operation: name,
						deadlineMs: 1_000,
					}),
				);

				await pollUntil(
					"every connection it opened closes",
					() => proxy.activeConnections === 0,
					5_000,
					systemClock,
				);
			},
		);

		it("ends a start at its deadline and closes every connection it opened", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const flume = instances.charging(
				topic.name,
				{ url: proxy.url },
				{ clock },
			);
			const held = proxy.stallOn(topic.name);

			const starting = rejectionOf(flume.start({ deadlineMs: 1_000 }));
			await held;

			clock.advance(1_000);

			expect(await starting).toEqual(
				expect.objectContaining({
					constructor: DeadlineExceededError,
					operation: "start",
				}),
			);

			await pollUntil(
				"every connection it opened closes",
				() => proxy.activeConnections === 0,
				5_000,
				systemClock,
			);
		});

		describe("when the caller aborts mid-call", () => {
			it.each(calls)(
				"ends a $name with the caller's reason, and closes every connection it opened",
				async ({ call }) => {
					using proxy = await FaultProxy.start(brokerUrl());
					const topic = uniqueTopic();
					const flume = instances.charging(
						topic.name,
						{ url: proxy.url },
						{ clock },
					);
					const held = proxy.stallOn(topic.name);
					const caller = new AbortController();
					const reason = new Error("deploy cancelled");
					const ending = rejectionOf(
						call(flume, topic, { signal: caller.signal }),
					);
					await held;

					caller.abort(reason);

					expect(await ending).toBe(reason);

					await pollUntil(
						"every connection it opened closes",
						() => proxy.activeConnections === 0,
						5_000,
						systemClock,
					);
				},
			);
		});
	});

	describe("when the server holds its replies to a parking call", () => {
		const calls = [
			{
				name: "parked",
				call: (flume: Flume, topic: Topic, options: ParkedOptions) =>
					flume.parked({ topic: topic.name, subscription: "charge" }, options),
			},
			{
				name: "redrive",
				call: (flume: Flume, topic: Topic, options: ParkedOptions) =>
					flume.redrive({ topic: topic.name, subscription: "charge" }, options),
			},
		];

		it.each(calls)(
			"ends a $name at the deadline set for the call",
			async ({ name, call }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const topic = uniqueTopic();
				await instances.declare(topic.name, ["charge"]);
				const operator = await instances.operator(
					{ url: proxy.url },
					{ clock },
				);
				const held = proxy.stallOn(parkingStreamKey(chargeOf(topic)));

				const ending = rejectionOf(
					call(operator, topic, {
						limit: 10,
						deadlineMs: 1_000,
					}),
				);
				await held;

				clock.advance(1_000);

				expect(await ending).toEqual(
					expect.objectContaining({
						constructor: DeadlineExceededError,
						operation: name,
						deadlineMs: 1_000,
					}),
				);
			},
		);

		it("leaves each message of a redrive cut after its first batch parked or redriven, and a rerun redrives the rest once each", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const orders = new ParkedOrders(instances, server.streams);
			await orders.park(topic, ["order-1", "order-2", "order-3"]);
			const observer = await instances.operator();
			const operator = await instances.operator({ url: proxy.url }, { clock });
			await operator.redrive(
				{ topic: topic.name, subscription: "charge" },
				{ limit: 1 },
			);
			const held = proxy.stallOn("EXEC");

			const redriving = rejectionOf(
				operator.redrive(
					{ topic: topic.name, subscription: "charge" },
					{ limit: 2, deadlineMs: 1_000 },
				),
			);
			await held;

			clock.advance(1_000);
			const cut = await redriving;
			const afterCut = {
				parked: await orders.parked(observer, topic),
				redriven: await orders.redriven(topic),
			};
			await cutOff(proxy, () => operator.status().connected, systemClock);
			proxy.resume();
			await reconnected(proxy, () => operator.status().connected, systemClock);
			await operator.redrive(
				{ topic: topic.name, subscription: "charge" },
				{ limit: 2 },
			);

			expect({
				cut,
				afterCut,
				afterRerun: {
					parked: await orders.parked(observer, topic),
					redriven: await orders.redriven(topic),
				},
			}).toEqual({
				cut: expect.objectContaining({ constructor: DeadlineExceededError }),
				afterCut: { parked: ["order-2", "order-3"], redriven: ["order-1"] },
				afterRerun: {
					parked: [],
					redriven: ["order-1", "order-2", "order-3"],
				},
			});
		});

		describe("when the caller aborts mid-call", () => {
			it.each(calls)(
				"ends a $name with the caller's reason",
				async ({ call }) => {
					using proxy = await FaultProxy.start(brokerUrl());
					const topic = uniqueTopic();
					await instances.declare(topic.name, ["charge"]);
					const operator = await instances.operator(
						{ url: proxy.url },
						{ clock },
					);
					const held = proxy.stallOn(parkingStreamKey(chargeOf(topic)));
					const caller = new AbortController();
					const reason = new Error("redrive cancelled");
					const ending = rejectionOf(
						call(operator, topic, {
							limit: 10,
							signal: caller.signal,
						}),
					);
					await held;

					caller.abort(reason);

					expect(await ending).toBe(reason);
				},
			);
		});
	});
});
