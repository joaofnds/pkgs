import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	InvalidFlumeConfigurationError,
	ManifestSubscriptionInput,
	RetryPolicy,
	Subscription,
	Topic,
	TopologyManifest,
	TopologyMismatchError,
} from "../index";

describe("TopologyManifest", () => {
	it("resolves a handler-free member and maps both routes to its live partition", () => {
		const manifest = new TopologyManifest({
			generation: "blue",
			topics: [{ name: "jobs", subscriptions: [{ name: "process" }] }],
		});
		const partition = manifest.partition(new Topic("jobs"));
		const [member] = partition.subscriptions;
		expect([
			member.name,
			member.delivery,
			member.startFrom,
			member.maxAttempts,
		]).toEqual(["process", DeliveryMode.Competing, "new", 5]);
		expect(member.topic).toBe(partition.topic);
		expect(manifest.partition(member.parking)).toBe(partition);
	});

	it("binds the parking budget to its member and rejects incompatible replicas", () => {
		const resolve = (parkingRetry: ManifestSubscriptionInput["parkingRetry"]) =>
			new TopologyManifest({
				generation: "blue",
				topics: [
					{ name: "orders", subscriptions: [{ name: "jobs", parkingRetry }] },
				],
			});
		const baseline = resolve(undefined);
		const tuned = resolve({ maxAttempts: 3 });
		const member = tuned.topics[0].subscriptions[0];
		expect(member.parkingRetry).toMatchObject({
			source: { maxAttempts: "override", initialMs: "default" },
			initialMs: 5000,
			maximumMs: 30000,
			maxAttempts: 3,
			episodeTimeoutMs: 240000,
			attemptTimeoutMs: 5000,
			maxPending: 64,
		});
		expect(tuned.revision).not.toBe(baseline.revision);
		const sub = new Subscription({
			...member,
			manifestRevision: undefined,
			parkingRetry: {},
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		});
		expect(() => tuned.requireSubscription(sub)).toThrow(
			"subscription.parkingRetry.maxAttempts",
		);
		expect(() => resolve({ maxAttempts: 9 })).toThrow(
			"parkingRetry.maxAttempts",
		);
		expect(() => resolve({ attemptTimeoutMs: 99 })).toThrow(
			"parkingRetry.attemptTimeoutMs",
		);
	});
	it("reports defaults and one-field overrides per workload through resolved manifest and runtime subscription", () => {
		const manifest = new TopologyManifest({
			generation: "green",
			topics: [
				{
					name: "jobs",
					subscriptions: [
						{ name: "work" },
						{
							name: "notify",
							execution: { workload: "service-event", slots: 2 },
							retryDelay: { initialMs: 2000 },
						},
						{ name: "cache", delivery: "broadcast", instanceId: "west" },
					],
				},
			],
		});
		const topic = new Topic("jobs");
		const member = (name: string) => manifest.member(topic, { name });
		expect(member("work").execution).toMatchObject({
			workload: "job",
			slots: 4,
			handlerDeadlineMs: 10000,
			leaseMs: 30000,
			source: { leaseMs: "default", slots: "default" },
		});
		expect(
			manifest.member(topic, {
				name: "cache",
				delivery: "broadcast",
				instanceId: "west",
			}).execution,
		).toMatchObject({
			workload: "service-event",
			handlerDeadlineMs: 3000,
			slots: 4,
		});
		const service = member("notify");
		const sub = new Subscription({
			...service,
			retry: new RetryPolicy({ maxAttempts: service.maxAttempts }),
			handler: { async handle() {} },
		});
		expect(sub.execution).toMatchObject({
			workload: "service-event",
			handlerDeadlineMs: 3000,
			slots: 2,
			source: { slots: "override", handlerDeadlineMs: "default" },
		});
		expect(sub.retryDelay).toMatchObject({
			initialMs: 2000,
			maximumMs: 100000,
			source: { initialMs: "override", maximumMs: "default" },
		});
		expect(sub.hasRetryDelayOverride).toBe(true);
	});
	it("recomputes inherited workload defaults when a resolved configuration is reused for broadcast", () => {
		const m = new TopologyManifest({
			generation: "blue",
			topics: [
				{
					name: "jobs",
					subscriptions: [{ name: "work", execution: { slots: 2 } }],
				},
			],
		});
		const member = m.topics[0].subscriptions[0];
		const sub = new Subscription({
			...member,
			delivery: DeliveryMode.Broadcast,
			instanceId: "east",
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 5 }),
		});
		expect(sub.execution).toMatchObject({
			workload: "service-event",
			handlerDeadlineMs: 3000,
			slots: 2,
			source: { workload: "default", slots: "override" },
		});
	});

	it("enrolls a subscription at the twenty-delivery budget ceiling", () => {
		const m = new TopologyManifest({
			generation: "blue",
			topics: [
				{ name: "jobs", subscriptions: [{ name: "work", maxAttempts: 20 }] },
			],
		});
		const member = m.topics[0].subscriptions[0];
		const sub = new Subscription({
			...member,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 20 }),
		});
		expect(m.requireSubscription(sub).maxAttempts).toBe(20);
	});

	it("rejects a declaration whose handler cannot finish inside any permitted settlement window", () => {
		expect(
			() =>
				new TopologyManifest({
					generation: "blue",
					topics: [
						{
							name: "jobs",
							subscriptions: [
								{
									name: "work",
									execution: { handlerDeadlineMs: 120000, leaseMs: 15000 },
								},
							],
						},
					],
				}),
		).toThrow(InvalidFlumeConfigurationError);
	});

	it("binds explicit transport overrides even when they equal the current defaults", () => {
		const build = (options: ManifestSubscriptionInput) =>
			new TopologyManifest({
				generation: "blue",
				topics: [{ name: "jobs", subscriptions: [options] }],
			});
		const inherited = build({ name: "work" });
		for (const override of [
			{ execution: { leaseMs: 30000 } },
			{ execution: { slots: 4 } },
			{ retryDelay: { initialMs: 1000 } },
		]) {
			const member = build({ name: "work", ...override });
			expect(member.revision).not.toBe(inherited.revision);
			const sub = new Subscription({
				topic: new Topic("jobs"),
				name: "work",
				delivery: DeliveryMode.Competing,
				retry: new RetryPolicy({ maxAttempts: 5 }),
				handler: { async handle() {} },
				...override,
			});
			expect(() => inherited.requireSubscription(sub)).toThrow(
				TopologyMismatchError,
			);
		}
	});

	it("does not let another partition or another broadcast member route to this parking destination", () => {
		const manifest = new TopologyManifest({
			generation: "g",
			topics: [
				{
					name: "orders.all",
					subscriptions: [
						{ name: "cache", delivery: "broadcast", instanceId: "a:b" },
						{ name: "cache", delivery: "broadcast", instanceId: "a" },
						{ name: "cache", delivery: "competing" },
					],
				},
				{ name: "orders.1", subscriptions: [] },
			],
		});
		const part = manifest.partition(new Topic("orders.all"));
		expect(manifest.partition(new Topic("orders.1"))).not.toBe(part);
		expect(new Set(part.subscriptions.map((m) => m.parking.key())).size).toBe(
			3,
		);
		for (const member of part.subscriptions)
			expect(manifest.partition(member.parking)).toBe(part);
		expect(() =>
			manifest.partition(
				new Topic("orders.all", {
					subscription: "cache",
					delivery: DeliveryMode.Broadcast,
					instanceId: "missing",
				}),
			),
		).toThrow(TopologyMismatchError);
	});

	it("freezes a snapshot, resolving omitted fields and sorting identities for canonical comparison", () => {
		const rows: ManifestSubscriptionInput[] = [
			{ name: "z", hookRevision: "v1" },
			{ name: "á" },
		];
		const topics = [
			{ name: "one", subscriptions: rows },
			{ name: "two", subscriptions: [] },
		];
		const first = new TopologyManifest({ generation: "g", topics });
		rows.reverse();
		topics.reverse();
		const second = new TopologyManifest({
			generation: "g",
			topics: topics.map((t) => ({
				...t,
				subscriptions: t.subscriptions.map((m) => ({
					...m,
					delivery: "competing",
					startFrom: "new",
					maxAttempts: 5,
				})),
			})),
		});
		expect(first.revision).toBe(second.revision);
		rows[1] = { name: "z", hookRevision: "v2" };
		expect(new TopologyManifest({ generation: "g", topics }).revision).not.toBe(
			first.revision,
		);
		expect(
			new TopologyManifest({ generation: "next", topics }).revision,
		).not.toBe(second.revision);
		const part = first.partition(new Topic("one"));
		expect(part.subscriptions.map((m) => m.hookRevision)).toContain("v1");
		for (const frozen of [
			first,
			first.topics,
			part,
			part.subscriptions,
			...part.subscriptions,
		])
			expect(Object.isFrozen(frozen)).toBe(true);
	});

	it.each([
		{ topics: [] },
		{
			topics: Array.from({ length: 65 }, (_, i) => ({
				name: String(i),
				subscriptions: [],
			})),
		},
		{
			topics: [
				{
					name: "a",
					subscriptions: Array.from({ length: 257 }, (_, i) => ({
						name: String(i),
					})),
				},
			],
		},
		{
			topics: [
				{ name: "a", subscriptions: [] },
				{ name: "a", subscriptions: [] },
			],
		},
		{
			topics: [
				{
					name: "a",
					subscriptions: [{ name: "s" }, { name: "s", maxAttempts: 2 }],
				},
			],
		},
		{
			topics: [
				{ name: "a", subscriptions: [{ name: "s", delivery: "broadcast" }] },
			],
		},
		{
			topics: [
				{ name: "a", subscriptions: [{ name: "s", instanceId: "unbound" }] },
			],
		},
		{
			topics: [{ name: "a", subscriptions: [{ name: "s", maxAttempts: 21 }] }],
		},
		{
			topics: [
				{ name: "a", subscriptions: [{ name: "s", hookRevision: null }] },
			],
		},
		{
			topics: [
				{ name: "a", subscriptions: [{ name: "s", startFrom: "tail" }] },
			],
		},
		{
			topics: [
				{ name: "a", subscriptions: [{ name: "s", handler: () => {} }] },
			],
		},
		{ topics: [{ name: "a", subscriptions: [] }], token: "private" },
	])("refuses invalid, duplicate or oversized declarations", (input) => {
		expect(
			() =>
				new TopologyManifest({
					generation: "g",
					...input,
				} as ConstructorParameters<typeof TopologyManifest>[0]),
		).toThrow(InvalidFlumeConfigurationError);
	});

	it.each(["orders.*", ">", "orders:dead:billing", "flume:redriven:orders"])(
		"refuses an unpublishable live route %s",
		(name) => {
			expect(
				() =>
					new TopologyManifest({
						generation: "g",
						topics: [{ name, subscriptions: [] }],
					}),
			).toThrow(InvalidFlumeConfigurationError);
		},
	);

	it.each(["length", "0"])(
		"reports an unreadable declaration list %s at its typed path",
		(field) => {
			const topics = new Proxy([{ name: "orders", subscriptions: [] }], {
				get(target, key, receiver) {
					if (key === field) throw new Error("array access failed");
					return Reflect.get(target, key, receiver);
				},
			});
			let error: unknown;
			try {
				new TopologyManifest({ generation: "g", topics });
			} catch (cause) {
				error = cause;
			}
			expect(error).toBeInstanceOf(InvalidFlumeConfigurationError);
			expect(error).toMatchObject({
				field: field === "length" ? "manifest.topics" : "manifest.topics[0]",
			});
		},
	);

	it("rejects oversized option bags before reading their configuration values", () => {
		let reads = 0;
		const input = {
			get generation() {
				reads++;
				return "g";
			},
			topics: [],
			spare: 0,
			excess: 1,
		};
		expect(() => new TopologyManifest(input)).toThrow(
			InvalidFlumeConfigurationError,
		);
		expect(reads).toBe(0);
	});

	it("finds the named member after another sibling sorts first", () => {
		const topic = new Topic("orders");
		const subscriptions = ["z", "a"].map((name) => ({
			name,
			namespace: "billing",
		}));
		const manifest = new TopologyManifest({
			generation: "g",
			topics: [{ name: topic.name, subscriptions }],
		});
		const row = manifest.member(topic, { name: "z", namespace: "billing" });
		expect(row.name).toBe("z");
		expect(row.manifestRevision).toBe(manifest.revision);
		expect(() =>
			manifest.member(topic, { name: "z", namespace: "other" }),
		).toThrow(TopologyMismatchError);
	});

	it("bounds the total membership across independently provisioned topics", () => {
		const members = Array.from({ length: 128 }, (_, i) => ({ name: `s${i}` }));
		const topics = [
			{ name: "jobs", subscriptions: members },
			{ name: "events", subscriptions: members },
		];
		expect(
			new TopologyManifest({ generation: "g", topics }).topics,
		).toHaveLength(2);
		expect(
			() =>
				new TopologyManifest({
					generation: "g",
					topics: [
						...topics,
						{ name: "one-more", subscriptions: [{ name: "s" }] },
					],
				}),
		).toThrow(InvalidFlumeConfigurationError);
	});

	it("matches the declared start, attempts, hook and stable member before attach", () => {
		const topic = new Topic("events");
		const manifest = new TopologyManifest({
			generation: "g",
			topics: [
				{
					name: topic.name,
					subscriptions: [
						{
							name: "work",
							namespace: "billing",
							delivery: "broadcast",
							instanceId: "east",
							hookRevision: "v3",
						},
					],
				},
			],
		});
		const build = (
			overrides: Partial<ConstructorParameters<typeof Subscription>[0]> = {},
		) =>
			new Subscription({
				topic,
				name: "work",
				namespace: "billing",
				delivery: DeliveryMode.Broadcast,
				hookRevision: "v3",
				backoff: () => undefined,
				retry: new RetryPolicy({ maxAttempts: 5 }),
				handler: { async handle() {} },
				...overrides,
			});
		expect(manifest.requireSubscription(build(), "east")).toBe(
			manifest.topics[0].subscriptions[0],
		);
		for (const [field, sub, id] of [
			["subscription", build({ name: "other" }), "east"],
			["subscription.instanceId", build({ instanceId: "east" }), "west"],
			["subscription.instanceId", build(), undefined],
			["subscription.startFrom", build({ startFrom: "beginning" }), "east"],
			[
				"subscription.maxAttempts",
				build({ retry: new RetryPolicy({ maxAttempts: 4 }) }),
				"east",
			],
			["subscription.hookRevision", build({ hookRevision: "other" }), "east"],
			[
				"subscription.execution.slots",
				build({ execution: { slots: 2 } }),
				"east",
			],
			[
				"subscription.retryDelay.multiplier",
				build({ retryDelay: { multiplier: 3 } }),
				"east",
			],
		] as const) {
			let thrown: unknown;
			try {
				manifest.requireSubscription(sub, id);
			} catch (e) {
				thrown = e;
			}
			expect(thrown).toBeInstanceOf(TopologyMismatchError);
			expect(thrown).toMatchObject({ field, reason: "manifest-mismatch" });
		}
	});
});
