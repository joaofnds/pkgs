import {
	Bytes,
	EntryReplacement,
	StoredEntry,
	TopologyEntryAddress,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import { DiscardPolicy, StreamInfo } from "@nats-io/jetstream";
import { AnsweredRequests } from "./answered-requests";
import { isLostWrite } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import {
	subscriptionEntrySubject,
	TOPOLOGY_STREAM,
	topicEntrySubject,
} from "./nats-names";
import { readStoredEntry } from "./read-stored-entry";
import { lastOnSubject } from "./stream-lookups";

/** The stream that holds the record entry of each topic and subscription, one message for each. */
export class RecordStream {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly requests: AnsweredRequests,
		private readonly replicas: number,
	) {}

	/** Creates the stream when it does not exist. */
	async info(): Promise<StreamInfo> {
		const { streams } = this.session().manager;
		const existing = await this.requests.unlessMissing(() =>
			streams.info(TOPOLOGY_STREAM),
		);
		if (existing !== undefined) return existing;

		await this.requests.ensure(() =>
			streams.add({
				name: TOPOLOGY_STREAM,
				subjects: [`${TOPOLOGY_STREAM}.>`],
				max_msgs_per_subject: 1,
				discard: DiscardPolicy.New,
				num_replicas: this.replicas,
			}),
		);

		return this.requests.send(() => streams.info(TOPOLOGY_STREAM));
	}

	async read(address: TopologyEntryAddress): Promise<StoredEntry> {
		const { manager, state } = this.session();
		if (!state.connected) throw new TopologyReadRefusedError("disconnected");

		return this.requests.send(() =>
			readStoredEntry(manager, entrySubject(address)),
		);
	}

	async create(address: TopologyEntryAddress, entry: Bytes): Promise<void> {
		await this.write(address, entry, { over: 0 });
	}

	async replace(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		const { manager } = this.session();
		const stored = await this.requests.send(() =>
			lastOnSubject(manager, {
				stream: TOPOLOGY_STREAM,
				subject: entrySubject(address),
			}),
		);
		if (stored === undefined || Buffer.compare(stored.data, current) !== 0)
			return false;

		return this.write(address, next, { over: stored.seq });
	}

	/** Resolves whether the entry was written, rather than another writer's kept, which it is unless `over` is still the subject's last sequence. */
	private async write(
		address: TopologyEntryAddress,
		entry: Bytes,
		{ over }: { readonly over: number },
	): Promise<boolean> {
		try {
			await this.requests.send(() =>
				this.session().client.publish(entrySubject(address), entry, {
					expect: { lastSubjectSequence: over },
				}),
			);

			return true;
		} catch (cause) {
			if (isLostWrite(cause)) return false;

			throw cause;
		}
	}
}

function entrySubject(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return topicEntrySubject(address.topic);

	return subscriptionEntrySubject(address.subscription);
}
