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
	Topic,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { NatsBroker } from "../src/nats-broker";
import { brokerUrl } from "./broker-url";
import { rejectionOf } from "./rejection-of";
import { declaredCharge } from "./support/declared-charge";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { OpenedFlumes } from "./support/opened-flumes";
import { ordersParked } from "./support/orders-parked";
import { ordersRedriven } from "./support/orders-redriven";
import { parkedOrders } from "./support/parked-orders";
import { SubscriptionStreams } from "./support/subscription-streams";
import { uniqueTestTopic } from "./support/unique-test-topic";
import { untilClosed } from "./support/until-closed";

const systemClock = new SystemClock();

describe(NatsBroker, () => {
	const flumes = new OpenedFlumes();
	let inspector: JetStreamInspector;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
	});

	afterAll(() => inspector.close());

	afterEach(() => flumes.stop());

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

		let proxy: FaultProxy;
		let topic: Topic;
		let flume: Flume;
		let held: Promise<void>;

		beforeEach(async () => {
			const test = uniqueTestTopic();

			topic = test.topic;
			proxy = await FaultProxy.start(brokerUrl());
			held = proxy.stallOn(test.token);
			flume = flumes.open({ broker: { servers: [proxy.url] } });
			flume.topic(topic.name);
			flume.on(
				{ topic: topic.name, subscription: "charge" },
				new RecordingHandler(),
			);
		});

		afterEach(() => proxy.close());

		it.each(calls)(
			"ends a $name at the deadline set for the call and closes every connection it opened",
			async ({ name, call }) => {
				const ending = rejectionOf(call(flume, topic, { deadlineMs: 1_000 }));
				await held;

				expect(await ending).toEqual(
					expect.objectContaining({
						constructor: DeadlineExceededError,
						operation: name,
						deadlineMs: 1_000,
					}),
				);

				await untilClosed(proxy);
			},
		);

		it.each(calls)(
			"ends a $name with the caller's reason when the caller aborts mid-call, and closes every connection it opened",
			async ({ call }) => {
				const caller = new AbortController();
				const reason = new Error("deploy cancelled");
				const ending = rejectionOf(
					call(flume, topic, { signal: caller.signal }),
				);
				await held;

				caller.abort(reason);

				expect(await ending).toBe(reason);

				await untilClosed(proxy);
			},
		);

		it("ends a start at its deadline and closes every connection it opened", async () => {
			const starting = rejectionOf(flume.start({ deadlineMs: 1_000 }));
			await held;

			expect(await starting).toEqual(
				expect.objectContaining({
					constructor: DeadlineExceededError,
					operation: "start",
				}),
			);

			await untilClosed(proxy);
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

		let proxy: FaultProxy;
		let topic: Topic;
		let operator: Flume;
		let held: Promise<void>;

		beforeEach(async () => {
			const test = uniqueTestTopic();

			topic = test.topic;
			await declaredCharge(topic);
			proxy = await FaultProxy.start(brokerUrl());
			operator = flumes.open({ broker: { servers: [proxy.url] } });
			await operator.start();
			held = proxy.stallOn(`flume.p.${test.token}.billing.charge`);
		});

		afterEach(() => proxy.close());

		it.each(calls)(
			"ends a $name at the deadline set for the call",
			async ({ name, call }) => {
				const ending = rejectionOf(
					call(operator, topic, { limit: 10, deadlineMs: 1_000 }),
				);
				await held;

				expect(await ending).toEqual(
					expect.objectContaining({
						constructor: DeadlineExceededError,
						operation: name,
						deadlineMs: 1_000,
					}),
				);
			},
		);

		it.each(calls)(
			"ends a $name with the caller's reason when the caller aborts mid-call",
			async ({ call }) => {
				const caller = new AbortController();
				const reason = new Error("redrive cancelled");
				const ending = rejectionOf(
					call(operator, topic, { limit: 10, signal: caller.signal }),
				);
				await held;

				caller.abort(reason);

				expect(await ending).toBe(reason);
			},
		);
	});

	describe("redrive", () => {
		it("leaves each message of a redrive cut after its first batch parked, redriven or both, and a rerun redrives the rest once each", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { topic, token } = uniqueTestTopic();
			await parkedOrders(topic, ["order-1", "order-2", "order-3"]);
			const charge = new SubscriptionStreams(inspector, {
				topic: token,
				subscription: "billing.charge",
			});
			const observer = flumes.open();
			const operator = flumes.open({ broker: { servers: [proxy.url] } });
			await Promise.all([observer.start(), operator.start()]);
			await operator.redrive(
				{ topic: topic.name, subscription: "charge" },
				{ limit: 1 },
			);
			const held = proxy.stallOn(`MSG.DELETE.flume__${token}__park`);

			const cut = await rejectionOf(
				operator.redrive(
					{ topic: topic.name, subscription: "charge" },
					{ limit: 2, deadlineMs: 1_000 },
				),
			);
			await held;
			const afterCut = {
				parked: await ordersParked(observer, topic),
				redriven: await ordersRedriven(charge),
			};
			proxy.refuseNew();
			proxy.sever();
			proxy.resume();
			await pollUntil(
				"the operator reads disconnected",
				() => !operator.status().connected,
				5_000,
				systemClock,
			);
			proxy.acceptNew();
			await pollUntil(
				"the operator reconnects",
				() => operator.status().connected,
				10_000,
				systemClock,
			);
			await operator.redrive(
				{ topic: topic.name, subscription: "charge" },
				{ limit: 2 },
			);

			expect({
				cut,
				afterCut,
				afterRerun: {
					parked: await ordersParked(observer, topic),
					redriven: await ordersRedriven(charge),
				},
			}).toEqual({
				cut: expect.objectContaining({ constructor: DeadlineExceededError }),
				afterCut: {
					parked: ["order-2", "order-3"],
					redriven: ["order-1", "order-2"],
				},
				afterRerun: {
					parked: [],
					redriven: ["order-1", "order-2", "order-3"],
				},
			});
		});
	});
});
