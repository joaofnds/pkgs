import {
	Bytes,
	ParkedEntry,
	ParkingPage,
	ParkingStore,
	RedriveOutcome,
	RedriveRules,
	SubscriptionAddress,
	TopologyLostError,
	TopologyReadRefusedError,
	unlistedPosition,
} from "@joaofnds/flume";
import { JetStreamManager, StoredMsg } from "@nats-io/jetstream";
import { RequestError } from "@nats-io/transport-node";
import {
	parkingStreamName,
	parkingSubject,
	redriveMessageId,
	redriveStreamName,
	redriveSubject,
	StreamOrigin,
	subscriptionEntrySubject,
	topicEntrySubject,
} from "./nats-names";
import { JetStreamSession } from "./nats-topology-store";
import {
	deniedPermission,
	foundNoStream,
	streamIsMissing,
} from "./publish-failure";
import { readStoredEntry } from "./read-stored-entry";

const SEQUENCE = /^[1-9][0-9]*$/;

export class NatsParkingStore implements ParkingStore {
	constructor(private readonly session: () => JetStreamSession) {}

	async list(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<readonly ParkedEntry[]> {
		const { manager, state } = this.session();
		if (!state.connected) throw new TopologyReadRefusedError("disconnected");
		const stream = parkingStreamName(subscription.topic);
		const subject = parkingSubject(subscription);
		let next = page.after === undefined ? 1 : sequenceAfter(page.after);

		const entries: ParkedEntry[] = [];
		while (entries.length < page.limit) {
			signal.throwIfAborted();
			const stored = await nextStored(manager, stream, subject, next);
			if (stored === null) break;

			entries.push({
				kind: "frame",
				position: String(stored.seq),
				frame: stored.data,
			});
			next = stored.seq + 1;
		}
		return entries;
	}

	async redrive(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		rules: RedriveRules,
		signal: AbortSignal,
	): Promise<RedriveOutcome> {
		const { manager, state } = this.session();
		if (!state.connected) throw new TopologyReadRefusedError("disconnected");
		if (page.after !== undefined) sequenceAfter(page.after);

		rules.admit({
			topic: await readStoredEntry(
				manager,
				topicEntrySubject(subscription.topic),
			),
			subscription: await readStoredEntry(
				manager,
				subscriptionEntrySubject(subscription),
			),
		});
		const entries = await this.list(subscription, page, signal);
		const last = entries.at(-1)?.position;
		if (last === undefined) return { moved: 0, skipped: [] };

		const parking = await this.parkingOrigin(subscription);
		let moved = 0;
		const skipped: ParkedEntry[] = [];
		for (const entry of entries) {
			signal.throwIfAborted();
			const choice = rules.choose(entry);
			if (choice.kind === "skip") {
				skipped.push(entry);
				continue;
			}

			const sequence = Number(entry.position);
			if (
				await this.send(subscription, choice.envelope, { ...parking, sequence })
			)
				moved++;
			await deleteParked(manager, parking.stream, sequence);
		}
		return { moved, skipped, last };
	}

	private async parkingOrigin(
		subscription: SubscriptionAddress,
	): Promise<StreamOrigin> {
		const stream = parkingStreamName(subscription.topic);
		const { created } = await this.session().manager.streams.info(stream);

		return { stream, createdMs: Date.parse(created) };
	}

	/** Resolves whether this publish stored the envelope, rather than finding it stored under its message ID. */
	private async send(
		subscription: SubscriptionAddress,
		envelope: Bytes,
		source: StreamOrigin & { readonly sequence: number },
	): Promise<boolean> {
		const { client, manager } = this.session();
		const stream = redriveStreamName(subscription.topic);
		try {
			const ack = await client.publish(redriveSubject(subscription), envelope, {
				msgID: redriveMessageId(source),
				expect: { streamName: stream },
			});
			return !ack.duplicate;
		} catch (cause) {
			if (
				foundNoStream(cause) &&
				(await streamIsMissing(manager.streams, stream))
			)
				throw new TopologyLostError(cause);

			throw cause;
		}
	}
}

function sequenceAfter(position: string): number {
	const sequence = Number(position);
	if (!SEQUENCE.test(position) || !Number.isSafeInteger(sequence + 1))
		throw unlistedPosition();

	return sequence + 1;
}

async function deleteParked(
	manager: JetStreamManager,
	stream: string,
	sequence: number,
): Promise<void> {
	try {
		await manager.streams.deleteMessage(stream, sequence, false);
	} catch (cause) {
		const left = await manager.streams.getMessage(stream, { seq: sequence });
		if (left !== null) throw cause;
	}
}

async function nextStored(
	manager: JetStreamManager,
	stream: string,
	subject: string,
	seq: number,
): Promise<StoredMsg | null> {
	try {
		return await manager.direct.getMessage(stream, {
			seq,
			next_by_subj: subject,
		});
	} catch (cause) {
		if (deniedPermission(cause))
			throw new TopologyReadRefusedError("permission", cause);
		if (
			cause instanceof RequestError &&
			cause.isNoResponders() &&
			(await streamIsMissing(manager.streams, stream))
		)
			return null;

		throw cause;
	}
}
