import {
	BroadcastCredentialFence,
	BroadcastGrantOperator,
	DeploymentJournal,
} from "@joaofnds/flume/operator";
import { JetStreamManager } from "@nats-io/jetstream";
import {
	NatsBroadcastGrant,
	provisionNatsClaim,
	verifyNatsClaim,
} from "./nats-broadcast-grant";
import { NatsTopology } from "./nats-topology";
import { requireMatch } from "./nats-topology-profile";

export function natsBroadcastGrantOperator(
	journal: DeploymentJournal,
	manager: JetStreamManager,
	topology: NatsTopology,
	credentials: BroadcastCredentialFence<NatsBroadcastGrant>,
) {
	requireMatch(
		journal.status().authority === topology.authority,
		"claim.authority",
	);
	return new BroadcastGrantOperator<NatsBroadcastGrant>(
		journal,
		topology.manifest,
		{
			install: (member, next, previous) =>
				provisionNatsClaim(manager, topology, member, next, previous),
			verify: async (member, registered) => {
				await verifyNatsClaim(manager, topology, member, registered);
			},
		},
		credentials,
	);
}
