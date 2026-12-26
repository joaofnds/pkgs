import { StoredEntry } from "@joaofnds/flume/adapter";
import { JetStreamManager } from "@nats-io/jetstream";

import { maybeMissing } from "./jetstream-answers";
import { TOPOLOGY_STREAM } from "./nats-names";
import { maybeLastOnSubject } from "./stream-lookups";

export async function readStoredEntry(
	manager: JetStreamManager,
	subject: string,
): Promise<StoredEntry> {
	const stored = await maybeMissing(() =>
		maybeLastOnSubject(manager, { stream: TOPOLOGY_STREAM, subject }),
	);
	if (stored === undefined) return { kind: "absent" };

	return { kind: "present", bytes: stored.data };
}
