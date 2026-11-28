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
