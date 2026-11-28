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
	const redrive = manifest.topics.flatMap(({ subscriptions }) =>
		subscriptions.map((member) => addresses.redriveKey(member.parking)),
	);

	await client.sendCommand([
		"ACL",
		"SETUSER",
		username,
		"reset",
		"on",
		`>${password}`,
		addresses.aclPattern,
		"+get",
		"+type",
		"+xinfo|groups",
		"+xreadgroup",
		"+xautoclaim",
		"+xpending",
		"+xack",
		"+xrange",
		"+xlen",
		"+ping",
		"+client|setname",
		"+client|setinfo",
		"+acl|whoami",
		`(+xadd ${streams.map((key) => `~${key}`).join(" ")})`,
		...(redrive.length
			? [`(+sismember +sadd ${redrive.map((key) => `~${key}`).join(" ")})`]
			: []),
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
