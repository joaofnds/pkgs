import { beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	DuplicateSubscriptionError,
	Envelope,
	Flume,
	InvalidFlumeConfigurationError,
	JsonCodec,
	JsonRecord,
	RetryPolicy,
	Subscription,
	Topic,
	TopologyManifest,
	TopologyMismatchError,
} from "../index";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	let broker: FakeBroker;
	let flume: Flume;

	beforeEach(() => {
		broker = new FakeBroker();
		flume = new Flume({
			namespace: "billing",
			broker,
			codec: new JsonCodec(),
			clock: new FakeClock(),
			probe: new FakeProbe(),
			retryTime: { now: () => 0, random: () => 0.5 },
		});
	});

	it("exposes its namespace", () => {
		expect(flume.namespace).toBe("billing");
	});

	it("emits a durable framed event", async () => {
		await flume.emit("user.created", new JsonRecord([["userId", "1"]]));

		expect(broker.published).toHaveLength(1);
		const envelope = Envelope.parse(broker.published[0].body);
		expect(new JsonCodec().decode(envelope.payload)).toEqual({ userId: "1" });
	});

	it("rejects two subscriptions with the same topic and name", () => {
		flume.on("user.created", "send-welcome", new RecordingHandler());

		expect(() =>
			flume.on("user.created", "send-welcome", new RecordingHandler()),
		).toThrow(DuplicateSubscriptionError);
	});

	it.each([
		"*",
		">",
		"orders:dead:billing",
		"flume:redriven:orders",
		"orders.redrive.request",
	])("refuses reserved or wildcard publish destinations", async (topic) => {
		await expect(flume.emit(topic, "payload")).rejects.toThrow(
			InvalidFlumeConfigurationError,
		);
		expect(broker.published).toHaveLength(0);
	});

	it("refuses a function where a handler object is required", () => {
		const handle = async () => {};
		const callable = Object.assign(handle, { handle });

		expect(() => flume.on("user.created", "send-welcome", callable)).toThrow(
			InvalidFlumeConfigurationError,
		);
	});

	it.each(["retry", "delivery"])("rejects explicit null for %s", (key) => {
		expect(() =>
			flume.on("jobs", "work", new RecordingHandler(), { [key]: null }),
		).toThrow(InvalidFlumeConfigurationError);
	});

	it("rejects unsupported registration options through both public overloads", () => {
		const member = new TopologyManifest({
			generation: "blue",
			topics: [{ name: "jobs", subscriptions: [{ name: "work" }] }],
		}).topics[0].subscriptions[0];
		const handler = new RecordingHandler();
		expect(() =>
			flume.on(member, handler, { execution: { slots: 1 } } as never),
		).toThrow(InvalidFlumeConfigurationError);
		expect(() =>
			flume.on("jobs", "work", handler, { execuiton: { slots: 1 } } as never),
		).toThrow(InvalidFlumeConfigurationError);
	});

	it("allows the same name on different topics", () => {
		flume.on("user.created", "send-welcome", new RecordingHandler());

		expect(() =>
			flume.on("user.deleted", "send-welcome", new RecordingHandler()),
		).not.toThrow();
	});

	it("uses the declared retry hook on a failing delivery and rejects a different hook revision", async () => {
		const manifest = new TopologyManifest({
			generation: "g",
			topics: [
				{
					name: "orders",
					subscriptions: [
						{
							name: "ledger",
							namespace: "billing",
							retryDelay: { initialMs: 100, maximumMs: 300 },
							hookRevision: "v2",
							execution: { workload: "service-event" },
						},
					],
				},
			],
		});
		const member = manifest.topics[0].subscriptions[0];
		const handler = {
			async handle() {
				throw new Error("transient");
			},
		};
		const hook = { hookRevision: "v2", backoff: () => 20 };
		expect(() =>
			flume.on(member, handler, { ...hook, hookRevision: "v1" }),
		).toThrow(TopologyMismatchError);
		expect(() => flume.on(member, handler)).toThrow(
			InvalidFlumeConfigurationError,
		);
		flume.on(member, handler, hook);
		await flume.start();
		await flume.emit("orders", "payload");
		const sub = new Subscription({
			...member,
			...hook,
			handler,
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		});
		const delivery = await broker.redeliver(sub, {
			id: "entry",
			body: broker.published[0].body,
			count: 2,
		});
		expect(delivery.retryDelayMs).toBe(15);
		await flume.stop();
	});
	it("keeps the namespace separate from the subscription name", async () => {
		const handler = new RecordingHandler();
		flume.on("user.created", "send-welcome", handler);
		await flume.start();
		const namespaced = new Subscription({
			topic: new Topic("user.created"),
			namespace: "billing",
			name: "send-welcome",
			handler,
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
		});

		await flume.emit("user.created", new JsonRecord([["id", 1]]));
		await broker.deliverFresh(namespaced, {
			id: "1",
			body: broker.published[0].body,
		});

		expect(handler.payloads()).toEqual([{ id: 1 }]);
	});

	it("passes the shared declaration and handler through the normal prepare and activation boundary", async () => {
		const manifest = new TopologyManifest({
			generation: "g",
			topics: [
				{
					name: "orders",
					subscriptions: [
						{
							namespace: "billing",
							name: "ledger",
							delivery: "broadcast",
							instanceId: "east",
							startFrom: "beginning",
							maxAttempts: 3,
						},
					],
				},
			],
		});
		const member = manifest.topics[0].subscriptions[0];
		class DeclaredBroker extends FakeBroker {
			override async prepare(...args: Parameters<FakeBroker["prepare"]>) {
				expect(manifest.requireSubscription(args[0], "east")).toBe(member);
				return super.prepare(...args);
			}
		}
		const declaredBroker = new DeclaredBroker("east");
		const app = new Flume({
			namespace: "billing",
			broker: declaredBroker,
			codec: new JsonCodec(),
			clock: new FakeClock(),
			probe: new FakeProbe(),
		});
		const handler = new RecordingHandler();
		app.on(member, handler);
		await app.start();
		try {
			await app.emit("orders", new JsonRecord([["id", 3]]));
			const sub = new Subscription({
				...member,
				handler,
				retry: new RetryPolicy({ maxAttempts: 3 }),
			});
			await declaredBroker.deliverFresh(sub, {
				id: "entry",
				body: declaredBroker.published[0].body,
			});
			expect(handler.payloads()).toEqual([{ id: 3 }]);
		} finally {
			await app.stop();
		}
	});

	it.each([
		{ generation: "green", sibling: "neighbors" },
		{ generation: "blue", sibling: "changed" },
	])(
		"refuses a resolved handler from a different canonical declaration before activation",
		async ({ generation, sibling }) => {
			const declaration = (generation: string, sibling: string) =>
				new TopologyManifest({
					generation,
					topics: [
						{ name: "orders", subscriptions: [{ name: "process" }] },
						{ name: sibling, subscriptions: [] },
					],
				});
			const old = declaration("blue", "neighbors");
			const active = declaration(generation, sibling);
			class ActiveBroker extends FakeBroker {
				override async prepare(...args: Parameters<FakeBroker["prepare"]>) {
					active.requireSubscription(args[0]);
					return super.prepare(...args);
				}
			}
			const app = new Flume({
				namespace: "billing",
				broker: new ActiveBroker(),
				clock: new FakeClock(),
				codec: new JsonCodec(),
				probe: new FakeProbe(),
			});
			app.on(
				old.partition(new Topic("orders")).subscriptions[0],
				new RecordingHandler(),
			);

			await expect(app.start()).rejects.toThrow(TopologyMismatchError);
		},
	);

	it("binds equivalent independently constructed declarations and keeps both broadcast positions distinct", async () => {
		const orders = new Topic("orders");
		const input = {
			generation: "g",
			topics: [
				{
					name: orders.name,
					subscriptions: ["east", "west"].map((instanceId) => ({
						namespace: "billing",
						name: "work",
						delivery: "broadcast" as const,
						instanceId,
						maxAttempts: 1,
					})),
				},
			],
		};
		const declared = new TopologyManifest(input),
			active = new TopologyManifest(input);
		class ActiveBroker extends FakeBroker {
			override async prepare(...args: Parameters<FakeBroker["prepare"]>) {
				active.requireSubscription(args[0]);
				return super.prepare(...args);
			}
		}
		const live = new ActiveBroker();
		const app = new Flume({
			namespace: "billing",
			broker: live,
			clock: new FakeClock(),
			codec: new JsonCodec(),
			probe: new FakeProbe(),
		});
		const bindings = ["east", "west"].map((instanceId) => {
			const member = declared.member(orders, {
				namespace: "billing",
				name: "work",
				delivery: "broadcast",
				instanceId,
			});
			const handler = new RecordingHandler();
			const health = app.on(member, handler);
			return {
				member,
				health,
				handler,
				sub: new Subscription({
					...member,
					handler,
					retry: new RetryPolicy({ maxAttempts: 1 }),
				}),
			};
		});

		await app.start();
		try {
			await app.emit("orders", "one");
			for (const { member, health, sub } of bindings) {
				const exhausted = await live.redeliver(sub, {
					id: "2",
					body: live.published[0].body,
					count: 2,
				});
				expect(health.identity.instanceId).toBe(member.instanceId);
				expect(exhausted.acked).toBe(true);
				expect(live.publishedTo(member.parking)).toHaveLength(1);
			}
		} finally {
			await app.stop();
		}
	});

	it("keeps the numeric retry limit when a caller mutates or overrides its policy", async () => {
		class NeverExhausted extends RetryPolicy {
			override exhaustedBy() {
				return false;
			}
		}
		const retry = new NeverExhausted({ maxAttempts: 1 });
		const handler = new RecordingHandler();
		flume.on("orders", "charge", handler, { retry });
		const sub = new Subscription({
			topic: new Topic("orders"),
			namespace: "billing",
			name: "charge",
			handler,
			retry,
			delivery: DeliveryMode.Competing,
		});
		Object.assign(retry, { maxAttempts: 9 });

		await flume.start();
		try {
			await flume.emit("orders", "one");
			const msg = await broker.redeliver(sub, {
				id: "2",
				body: broker.published[0].body,
				count: 2,
			});
			expect(msg.acked).toBe(true);
			expect(handler.events).toHaveLength(0);
			expect(broker.publishedTo(sub.parkingTopic())).toHaveLength(1);
		} finally {
			await flume.stop();
		}
	});

	it("refuses a declaration for another named service", () => {
		const manifest = new TopologyManifest({
			generation: "g",
			topics: [
				{
					name: "orders",
					subscriptions: [{ name: "work", namespace: "other" }],
				},
			],
		});
		expect(() =>
			flume.on(manifest.topics[0].subscriptions[0], new RecordingHandler()),
		).toThrow(TopologyMismatchError);
	});

	it("starts and stops without error", async () => {
		flume.on("user.created", "send-welcome", new RecordingHandler());

		await expect(flume.start()).resolves.toBeUndefined();
		await expect(flume.stop()).resolves.toBeUndefined();
	});
});
