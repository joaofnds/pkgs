import {
	Bytes,
	FlumeInstance,
	ParkedEntry,
	ParkingPage,
	ParkingStore,
	RedriveOutcome,
	RedriveRules,
	SubscriptionAddress,
	TopologyLostError,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
	unlistedPosition,
} from "@joaofnds/flume";
import {
	JetStreamManager,
	MsgRequest,
	NextMsgRequest,
	StoredMsg,
} from "@nats-io/jetstream";
import { deleteParked } from "./delete-parked";
import { isMissing, untilAnswered, wentUnanswered } from "./jetstream-answers";
import {
	parkingStreamName,
	parkingSubject,
	redriveMessageId,
	redriveStreamName,
	redriveSubject,
	StoredPosition,
	subscriptionEntrySubject,
	topicEntrySubject,
} from "./nats-names";
import { JetStreamSession } from "./nats-topology-store";
import {
	deniedPermission,
	duplicateInProcess,
	foundNoStream,
	streamIsMissing,
} from "./publish-failure";
import { readStoredEntry } from "./read-stored-entry";
import { repeatedWhileInProcess } from "./repeated-while-in-process";

const SEQUENCE = /^[1-9][0-9]*$/;

export class NatsParkingStore implements ParkingStore {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	async list(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<readonly ParkedEntry[]> {
		return (await this.stored(subscription, page, signal)).map(parkedEntry);
	}

	private async stored(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<readonly StoredMsg[]> {
		const { manager, state } = this.session();
		if (!state.connected) throw new TopologyReadRefusedError("disconnected");

		const stream = parkingStreamName(subscription.topic);
		const subject = parkingSubject(subscription);
		let next = page.after === undefined ? 1 : sequenceAfter(page.after);

		const messages: StoredMsg[] = [];

		while (messages.length < page.limit) {
			const stored = await this.answered(
				() => nextStored(manager, { stream, subject, seq: next }),
				signal,
			);
			if (stored === null) break;

			messages.push(stored);
			next = stored.seq + 1;
		}

		return messages;
	}

	private answered<T>(
		request: () => Promise<T>,
		signal: AbortSignal,
	): Promise<T> {
		const { clock, random } = this.instance;
		return untilAnswered(request, { clock, random, signal });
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

		const entryAt = (subject: string) =>
			this.answered(() => readStoredEntry(manager, subject), signal);

		rules.admit({
			topic: await entryAt(topicEntrySubject(subscription.topic)),
			subscription: await entryAt(subscriptionEntrySubject(subscription)),
		});
		const messages = await this.stored(subscription, page, signal);
		const stream = parkingStreamName(subscription.topic);
		let moved = 0;
		const skipped: ParkedEntry[] = [];

		for (const message of messages) {
			signal.throwIfAborted();

			const entry = parkedEntry(message);
			const choice = rules.choose(entry);
			if (choice.kind === "skip") {
				skipped.push(entry);
				continue;
			}

			const stored = await this.move(subscription, choice.envelope, {
				stream,
				sequence: message.seq,
				storedAtMs: message.time.getTime(),
			});
			if (stored) moved++;
		}
		const last = messages.at(-1);

		return { moved, skipped, last: last && String(last.seq) };
	}

	/** Resolves whether this move stored the envelope, rather than finding it stored by an earlier one. */
	private async move(
		subscription: SubscriptionAddress,
		envelope: Bytes,
		source: StoredPosition,
	): Promise<boolean> {
		const { streams } = this.session().manager;
		try {
			const stored = await this.send(subscription, envelope, source);

			await deleteParked(streams, source.stream, source.sequence);

			return stored;
		} catch (cause) {
			if (wentUnanswered(cause) || duplicateInProcess(cause))
				throw new TopologyWriteRefusedError("unavailable", cause);

			throw cause;
		}
	}

	/** Resolves whether this publish stored the envelope, rather than finding it stored under its message ID. */
	private async send(
		subscription: SubscriptionAddress,
		envelope: Bytes,
		source: StoredPosition,
	): Promise<boolean> {
		const { client, manager } = this.session();
		const stream = redriveStreamName(subscription.topic);

		try {
			const ack = await repeatedWhileInProcess(
				(timeout) =>
					client.publish(redriveSubject(subscription), envelope, {
						msgID: redriveMessageId(source),
						expect: { streamName: stream },
						timeout,
					}),
				this.instance,
			);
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

function parkedEntry({
	seq,
	data,
}: Pick<StoredMsg, "seq" | "data">): ParkedEntry {
	return { kind: "frame", position: String(seq), frame: data };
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
