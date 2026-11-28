import {
	BroadcastGrant,
	TopologyManifest,
	TopologyMismatchError,
} from "@joaofnds/flume";
import {
	BroadcastCredentialFence,
	BroadcastGrantOperator,
	DeploymentJournal,
} from "@joaofnds/flume/operator";
import { ReclaimOptions } from "./options";
import { RedisAdminClient } from "./redis-admin-session";
import { RedisBroadcastAuthority } from "./redis-broadcast-authority";
import { RedisTopologyReceipt, sameReceipt } from "./redis-registration";

export function redisBroadcastGrantOperator(
	journal: DeploymentJournal,
	client: RedisAdminClient,
	manifest: TopologyManifest,
	registration: RedisTopologyReceipt,
	credentials: BroadcastCredentialFence<BroadcastGrant>,
	reclaim?: Partial<ReclaimOptions>,
) {
	const saved = journal.receipt("redis.routes", manifest.generation);
	const routes: RedisTopologyReceipt | undefined = saved && JSON.parse(saved);
	if (
		!routes ||
		!sameReceipt(routes, registration) ||
		routes.authority !== journal.status().authority
	)
		throw new TopologyMismatchError(
			"redis.broadcast.authority",
			"routes registered by this deployment operator",
		);
	const authority = new RedisBroadcastAuthority(
		client,
		manifest,
		routes,
		reclaim,
	);

	return new BroadcastGrantOperator(
		journal,
		manifest,
		{
			install: async (member, grant, previous) => {
				const key = JSON.stringify([manifest.generation, member.parking.key()]);
				if (journal.receipt("redis.enroll", key) === undefined)
					throw new TopologyMismatchError(
						"redis.broadcast.member",
						"a member enrolled by this deployment operator",
					);
				await authority.install(grant, previous?.issuanceId ?? null);
				return grant;
			},
			verify: (_member, grant) => authority.verify(grant),
		},
		credentials,
	);
}
