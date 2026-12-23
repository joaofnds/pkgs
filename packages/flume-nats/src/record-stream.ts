import {
	Bytes,
	EntryAt,
	EntryReplacement,
	StoredEntry,
	TopologyEntryAddress,
	TopologyLostError,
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
import { serverTimeMs } from "./server-time";
import { lastOnSubject } from "./stream-lookups";

export class RecordStream {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly requests: AnsweredRequests,
		private readonly replicas: number,
	) {}

	info(): Promise<StreamInfo | undefined> {
		return this.requests.unlessMissing(() =>
			this.session().manager.streams.info(TOPOLOGY_STREAM),
		);
	}

	async serverTime(): Promise<number> {
		const info = await this.info();
		if (info === undefined) throw new TopologyLostError({ lost: ["messages"] });

		return serverTimeMs(info);
	}

	async read(address: TopologyEntryAddress): Promise<StoredEntry> {
		const { manager, state } = this.session();
		if (!state.connected) throw new TopologyReadRefusedError("disconnected");

		return this.requests.send(() =>
			readStoredEntry(manager, entrySubject(address)),
		);
	}

	async create(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		const info = (await this.info()) ?? (await this.created());
		const entry = entryAt(serverTimeMs(info));
		if (await this.write(address, entry, { over: 0 })) return entry;

		const earlier = await this.read(address);
		if (earlier.kind === "absent")
			throw new TopologyLostError({ lost: ["messages"] });

		return earlier.bytes;
	}

	async replace(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		const { manager } = this.session();
		const stored = await this.requests.unlessMissing(() =>
			lastOnSubject(manager, {
				stream: TOPOLOGY_STREAM,
				subject: entrySubject(address),
			}),
		);
		if (stored === undefined || Buffer.compare(stored.data, current) !== 0)
			return false;

		return this.write(address, next, { over: stored.seq });
	}

	private async created(): Promise<StreamInfo> {
		const { streams } = this.session().manager;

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
