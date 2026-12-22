import { StoredEntry, TopologyReadRefusedError } from "@joaofnds/flume";
import { JetStreamManager } from "@nats-io/jetstream";
import { untilAnswered } from "./jetstream-answers";
import { TOPOLOGY_STREAM } from "./nats-names";
import { deniedPermission } from "./publish-failure";

export async function readStoredEntry(
	manager: JetStreamManager,
	subject: string,
): Promise<StoredEntry> {
	const stored = await untilAnswered(() =>
		manager.streams.getMessage(TOPOLOGY_STREAM, { last_by_subj: subject }),
	).catch((cause: unknown) => {
		if (deniedPermission(cause))
			throw new TopologyReadRefusedError("permission", cause);
		throw cause;
	});
	if (stored === null) return { kind: "absent" };

	return { kind: "present", bytes: stored.data };
}
