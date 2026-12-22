import {
	Bytes,
	Clock,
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
import {
	JetStreamManager,
	MsgRequest,
	NextMsgRequest,
	StoredMsg,
} from "@nats-io/jetstream";
import { deleteParked } from "./delete-parked";
import { isMissing, untilAnswered } from "./jetstream-answers";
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
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly clock: Clock,
	) {}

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
			const stored = await nextStored(manager, { stream, subject, seq: next });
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
			topic: await untilAnswered(
				() => readStoredEntry(manager, topicEntrySubject(subscription.topic)),
				this.clock,
			),
			subscription: await untilAnswered(
				() => readStoredEntry(manager, subscriptionEntrySubject(subscription)),
				this.clock,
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
			await deleteParked(manager.streams, parking.stream, sequence);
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

async function nextStored(
	manager: JetStreamManager,
	{
		stream,
		subject,
		seq,
	}: {
		readonly stream: string;
		readonly subject: string;
		readonly seq: number;
	},
): Promise<StoredMsg | null> {
	const query: NextMsgRequest = { seq, next_by_subj: subject };
	try {
		return await manager.streams.getMessage(stream, query as MsgRequest);
	} catch (cause) {
		if (deniedPermission(cause))
			throw new TopologyReadRefusedError("permission", cause);
		if (isMissing(cause)) return null;

		throw cause;
	}
}
