import assert from "node:assert/strict";
import { BroadcastGrant, ManifestSubscription } from "@joaofnds/flume";
import type { BroadcastCredentialFence } from "@joaofnds/flume/operator";
import { RedisAddresses } from "@joaofnds/flume-redis";

interface Admin {
	sendCommand(command: string[]): Promise<unknown>;
}

export async function singleBenchmarkPrimary(
	client: Admin,
	replicas: 0 | 1 = 0,
): Promise<string> {
	const info = String(
		await client.sendCommand(["INFO", "server", "replication", "cluster"]),
	);
	assert.match(info, /^redis_mode:standalone\r?$/m);
	assert.match(info, /^role:master\r?$/m);
	assert.ok(info.split(/\r?\n/).includes(`connected_slaves:${replicas}`));
	if (replicas) assert.match(info, /^slave0:.*state=online(?:,|$)/m);
	assert.match(info, /^cluster_enabled:0\r?$/m);
	const id = /^run_id:([a-f0-9]{40})\r?$/m.exec(info)?.[1];
	assert.ok(id, "missing benchmark Redis process identity");
	return id;
}

/** Only the disposable benchmark's original, unclaimed member is distributable here. */
export function initialBenchmarkGrant(
	client: Admin,
	runId: string,
	member: ManifestSubscription,
	addresses: RedisAddresses,
	enable: (grant: BroadcastGrant) => Promise<void>,
): BroadcastCredentialFence<BroadcastGrant> {
	const stream = addresses.stream(member.topic),
		group = addresses.group(member, member.instanceId ?? "");
	const inspect = async (next: BroadcastGrant, enabled: boolean) => {
		assert.equal(await singleBenchmarkPrimary(client), runId);
		assert.equal(
			String(await client.sendCommand(["ACL", "WHOAMI"])),
			"default",
		);
		const users = await client.sendCommand(["ACL", "USERS"]);
		assert.ok(Array.isArray(users));
		assert.deepEqual(
			users.map(String).sort(),
			["default", "bull", ...(enabled ? [next.principal] : [])].sort(),
		);
		const read = [
			"XREADGROUP",
			"GROUP",
			group,
			"observer",
			"COUNT",
			"1",
			"STREAMS",
			stream,
			">",
		];
		for (const command of [
			read,
			["XACK", stream, group, "0-1"],
			["XADD", stream, "*", "payload", "unused"],
		]) {
			const allowed = await client.sendCommand([
				"ACL",
				"DRYRUN",
				"bull",
				...command,
			]);
			assert.notEqual(
				String(allowed),
				"OK",
				"Bull must be excluded from the Flume generation",
			);
		}
		assert.deepEqual(
			await client.sendCommand(["XINFO", "CONSUMERS", stream, group]),
			[],
		);
		assert.equal(
			await client.sendCommand(["GET", addresses.activeGrantKey(group)]),
			null,
		);
		assert.equal(
			await client.sendCommand(["GET", addresses.claimKey(next.issuanceId)]),
			null,
		);
		return {
			endpoints: [runId],
			receipt: JSON.stringify([
				next.authority,
				next.generation,
				next.issuanceId,
				group,
				runId,
				enabled,
			]),
		};
	};
	return {
		async inventory({ previous, next }) {
			assert.equal(
				previous,
				null,
				"this benchmark only issues the initial incarnation",
			);
			return inspect(next, false);
		},
		async retire({ previous, next }, inventory) {
			assert.equal(previous, null);
			assert.deepEqual(inventory.endpoints, [runId]);
			await inspect(next, false);
			await enable(next);
		},
		async verify({ previous, next }, inventory) {
			assert.equal(previous, null);
			assert.deepEqual(inventory.endpoints, [runId]);
			return inspect(next, true);
		},
	};
}
