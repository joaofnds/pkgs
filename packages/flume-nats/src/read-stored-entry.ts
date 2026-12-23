import { StoredEntry, TopologyReadRefusedError } from "@joaofnds/flume";
import { JetStreamManager } from "@nats-io/jetstream";
import { unlessMissing } from "./jetstream-answers";
import { TOPOLOGY_STREAM } from "./nats-names";
import { deniedPermission } from "./publish-failure";
import { lastOnSubject } from "./stream-lookups";

export async function readStoredEntry(
	manager: JetStreamManager,
	subject: string,
): Promise<StoredEntry> {
	try {
		const stored = await unlessMissing(() =>
			lastOnSubject(manager, { stream: TOPOLOGY_STREAM, subject }),
		);
		if (stored === undefined) return { kind: "absent" };

		return { kind: "present", bytes: stored.data };
	} catch (cause) {
		if (deniedPermission(cause))
			throw new TopologyReadRefusedError("permission", cause);

		throw cause;
	}
}
