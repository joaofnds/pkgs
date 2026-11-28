import {
	BroadcastGrant,
	ManifestSubscription,
	TopologyManifest,
} from "@joaofnds/flume";
import { ReclaimOptions } from "../../src/options";
import { RedisAddresses } from "../../src/redis-addresses";
import { RedisAdminClient } from "../../src/redis-admin-session";
import { RedisBroadcastAuthority } from "../../src/redis-broadcast-authority";
import { RedisTopologyReceipt } from "../../src/redis-registration";

export async function runtimeUser(
	client: RedisAdminClient,
	manifest: TopologyManifest,
	registration: RedisTopologyReceipt,
	reclaim?: Partial<ReclaimOptions>,
	member?: ManifestSubscription,
	predecessor: string | null = null,
) {
	const username = crypto.randomUUID(),
		password = crypto.randomUUID();
	const addresses = new RedisAddresses(manifest.generation);
	const grants: BroadcastGrant[] = member
		? [
				{
					authority: registration.authority,
					generation: manifest.generation,
					member: member.parking.key(),
					issuanceId: crypto.randomUUID(),
					principal: username,
				},
			]
		: [];
	const streams = manifest.topics.flatMap(({ topic, subscriptions }) => [
		addresses.stream(topic),
		...subscriptions.map((member) => addresses.stream(member.parking)),
	]);

	await client.sendCommand([
		"ACL",
		"SETUSER",
		username,
		"reset",
		"on",
		`>${password}`,
		addresses.aclPattern,
		"+get",
		"+time",
		"+watch",
		"+unwatch",
		"+multi",
		"+exec",

		...parkingAuthoritySelectors(manifest, addresses, member),
		"+type",
		"+xinfo|groups",
		"+xinfo|stream",
		"+xreadgroup",
		"+xautoclaim",
		"+xclaim",
		"+xpending",
		"+xack",
		"+xrange",
		"+xlen",
		"+ping",
		"+client|setname",
		"+client|setinfo",
		"+acl|whoami",
		`(+xadd ${streams.map((key) => `~${key}`).join(" ")})`,
		...grants.map(
			(grant) => `(+setnx ~${addresses.claimKey(grant.issuanceId)})`,
		),
	]);
	const close = async () => {
		await client.sendCommand(["ACL", "DELUSER", username]);
	};
	try {
		for (const grant of grants)
			await new RedisBroadcastAuthority(
				client,
				manifest,
				registration,
				reclaim,
			).install(grant, predecessor);
		return { username, password, grants, close };
	} catch (error) {
		await close();
		throw error;
	}
}

function parkingAuthoritySelectors(
	manifest: TopologyManifest,
	addresses: RedisAddresses,
	owner?: ManifestSubscription,
) {
	const keys = manifest.topics.flatMap((part) =>
		part.subscriptions
			.filter((member) => !owner || member.parking.equals(owner.parking))
			.map((member) => `~${addresses.parkingState(member.parking)}`),
	);
	return keys.length
		? [
				`(+hget +hmget +hset +hdel +hsetnx ${keys.join(" ")})`,
				`(+get +set +del ${keys.map((k) => `${k}:attempt ${k}:slot:*`).join(" ")})`,
			]
		: [];
}
