import { expect, test } from "bun:test";
import { TopologyManifest } from "@joaofnds/flume";
import { resolveReclaim } from "./options";
import { RedisRegistration } from "./redis-registration";
import { runtimeAccess } from "./redis-runtime-acl";

const manifest = new TopologyManifest({
	generation: "test",
	topics: [
		{
			name: "orders",
			subscriptions: [
				{
					name: "billing",
					startFrom: "beginning",
					parkingRetry: { maxPending: 2 },
				},
				{ name: "audit", startFrom: "new", parkingRetry: { maxPending: 1 } },
			],
		},
	],
});
const registration = new RedisRegistration(
	manifest,
	"authority",
	resolveReclaim(),
);
const addresses = registration.addresses;
const { topic } = manifest.topics[0];
const billing = manifest.member(topic, { name: "billing" });
const audit = manifest.member(topic, { name: "audit" });
const state = addresses.parkingState(billing.parking);
const sink = addresses.stream(billing.parking);
const selectors = addresses.parkingSelectors([billing]);

function inspect(
	parkingSelectors: readonly string[],
	writable: readonly string[],
) {
	const selectors = [
		...parkingSelectors,
		`(+xadd ${writable.map((k) => `~${k}`).join(" ")})`,
	];
	return runtimeAccess(
		{
			async sendCommand() {
				return [
					"flags",
					["on"],
					"passwords",
					["test-digest"],
					"keys",
					addresses.aclPattern,
					"commands",
					"-@all +get",
					"selectors",
					selectors.map((selector) => {
						const parts = selector.slice(1, -1).split(" ");
						return [
							"commands",
							["-@all", ...parts.filter((p) => p.startsWith("+"))].join(" "),
							"keys",
							parts.filter((p) => p.startsWith("~")).join(" "),
						];
					}),
				];
			},
		},
		"worker",
		registration,
		null,
		[sink],
	);
}

test("generates parking selectors for exactly the registered member and its finite capacity", () => {
	expect(addresses.parkingSelectors([])).toEqual([]);
	expect(selectors).toEqual([
		`(+hdel +hget +hmget +hset ~${state} ~${state}:record:0 ~${state}:record:1)`,
		`(+del +get +set +setrange ~${state}:attempt ~${state}:slot:recovery ~${state}:slot:0 ~${state}:slot:1 ~${state}:stripe:0 ~${state}:stripe:1)`,
	]);
});

test.each([
	{ admission: "open", writable: [addresses.stream(topic), sink] },
	{ admission: "paused", writable: [sink] },
])(
	"pressure preserves the worker's exact selectors with live admission $admission",
	async ({ writable }) => {
		const result = await inspect(selectors, writable);

		expect(result.preserved).toEqual(selectors);
		expect(result.writes).toEqual(new Set(writable));
	},
);

test.each([
	{
		grant: "an unregistered record slot",
		selector: selectors[0].replace(":record:1", ":record:2"),
	},
	{
		grant: "a wildcard stripe",
		selector: selectors[1].replace(":stripe:1", ":stripe:*"),
	},
	{
		grant: "an unregistered fence slot",
		selector: selectors[1].replace(":slot:1", ":slot:2"),
	},
	{
		grant: "a fence key in the hash family",
		selector: selectors[0].replace(":record:1", ":slot:1"),
	},
	{
		grant: "a record key in the string family",
		selector: selectors[1].replace(":stripe:1", ":record:1"),
	},
	{
		grant: "an operator proof key",
		selector: selectors[1].replace(":slot:recovery", ":proof:0"),
	},
	{
		grant: "a string command in the hash family",
		selector: selectors[0].replace("+hget", "+del"),
	},
])("refuses a parking selector granting $grant", async ({ selector }) => {
	await expect(inspect([selector], [sink])).rejects.toMatchObject({
		reason: "refused",
	});
});

test("refuses parking selectors for a member the worker does not serve", async () => {
	const foreign = addresses.parkingSelectors([audit]);

	await expect(
		inspect(foreign, [sink, addresses.stream(audit.parking)]),
	).rejects.toMatchObject({ reason: "refused" });
});
