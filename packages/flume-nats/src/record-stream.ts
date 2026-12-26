import { Bytes, TopologyLostError } from "@joaofnds/flume";
import {
	EntryAt,
	EntryReplacement,
	StoredEntry,
	TopologyEntryAddress,
} from "@joaofnds/flume/adapter";
import { DiscardPolicy, StreamInfo } from "@nats-io/jetstream";

import { AnsweredRequests } from "./answered-requests";
import { JetStreamSession } from "./jetstream-session";
import {
	subscriptionEntrySubject,
	topicEntrySubject,
	TOPOLOGY_STREAM,
} from "./nats-names";
import { readStoredEntry } from "./read-stored-entry";
import { isLostWrite } from "./request-failures";
import { serverTimeMs } from "./server-time";
import { SharedStreams } from "./shared-streams";
import { maybeLastOnSubject } from "./stream-lookups";

export class RecordStream {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly requests: AnsweredRequests,
		private readonly shared: SharedStreams,
	) {}

	maybeInfo(): Promise<StreamInfo | undefined> {
		return this.requests.maybeMissing(() =>
			this.session().manager.streams.info(TOPOLOGY_STREAM),
		);
	}

	async serverTime(): Promise<number> {
		const info = await this.maybeInfo();
		if (info === undefined) throw new TopologyLostError({ lost: ["messages"] });

		return serverTimeMs(info);
	}

	async read(address: TopologyEntryAddress): Promise<StoredEntry> {
		const session = this.session();
		return this.requests.send(() =>
			readStoredEntry(session.manager, entrySubject(address)),
		);
	}

	async create(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		let info = await this.maybeInfo();
		if (info === undefined) info = await this.createStream();

		const entry = entryAt(serverTimeMs(info));
		if (await this.write(address, entry, { over: 0 })) return entry;

		const earlier = await this.read(address);
		if (earlier.kind === "absent") {
			throw new TopologyLostError({ lost: ["messages"] });
		}

		return earlier.bytes;
	}

	async replace(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		const session = this.session();
		const stored = await this.requests.maybeMissing(() =>
			maybeLastOnSubject(session.manager, {
				stream: TOPOLOGY_STREAM,
				subject: entrySubject(address),
			}),
		);
		if (stored === undefined || Buffer.compare(stored.data, current) !== 0) {
			return false;
		}

		return this.write(address, next, { over: stored.seq });
	}

	private createStream(): Promise<StreamInfo> {
		const session = this.session();
		return this.requests.ensureExists({
			create: () =>
				session.manager.streams.add({
					...this.shared.created,
					name: TOPOLOGY_STREAM,
					subjects: [`${TOPOLOGY_STREAM}.>`],
					max_msgs_per_subject: 1,
					discard: DiscardPolicy.New,
				}),
			read: () => session.manager.streams.info(TOPOLOGY_STREAM),
			lost: ["messages"],
		});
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
