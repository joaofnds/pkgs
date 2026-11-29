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

function inspect(parkingSelectors: string[], writable: string[]) {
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
		`(+hdel +hget +hmget +hset +hsetnx ~${state} ~${state}:record:0 ~${state}:record:1)`,
		`(+del +get +set ~${state}:attempt ~${state}:slot:recovery ~${state}:slot:0 ~${state}:slot:1 ~${state}:stripe:0 ~${state}:stripe:1)`,
	]);
});

test("pressure preserves the worker's exact selectors with live admission open or paused", async () => {
	for (const writable of [[addresses.stream(topic), sink], [sink]]) {
		const result = await inspect(selectors, writable);
		expect(result.preserved).toEqual(selectors);
		expect(result.writes).toEqual(new Set(writable));
	}
});

test("refuses parking selectors outside the registered key and command family", async () => {
	for (const selector of [
		selectors[0].replace(":record:1", ":record:2"),
		selectors[1].replace(":stripe:1", ":stripe:*"),
		selectors[1].replace(":slot:1", ":slot:2"),
		selectors[0].replace(":record:1", ":slot:1"),
		selectors[1].replace(":stripe:1", ":record:1"),
		selectors[1].replace(":slot:recovery", ":proof:0"),
		selectors[0].replace("+hget", "+del"),
	])
		await expect(inspect([selector], [sink])).rejects.toMatchObject({
			reason: "refused",
		});
	await expect(
		inspect(addresses.parkingSelectors([audit]), [
			sink,
			addresses.stream(audit.parking),
		]),
	).rejects.toMatchObject({ reason: "refused" });
});
